/** Agent 核心循环：todo 驱动 / 流式 / 重试切线 / 压缩 / 停止 / JSON 降级 */
import { BrowserWindow, powerSaveBlocker } from "electron";
import fs from "fs";
import path from "path";
import type { Config } from "./store";
import { effectiveWorkdir } from "./store";
import type { ModelLibrary } from "./modelslib";
import type { ArtifactRecord, AskStep, Attachment, AttachmentInput, ChatMsg, ContentPart, TaskItem, ToolCall, UiEvent, Usage } from "./types";
import { chatStream, StreamToolFilter } from "./llm";
import type { CloudAccount } from "./cloud";
import { executeTool, splitMeta, TOOL_SCHEMAS, isToolDisabled, toolsTextPrompt, toolsView, compactToolSchemas, coreToolSchemas, type ToolHost } from "./tools";
import { profileFor, type ModelProfile } from "./modelprofiles";
import { BgTaskManager, bgNotifyText, type BgTaskInfo } from "./bgtasks";
import { estimateTokens, resolveLimit, fmtK, guessContext, type LimitInfo } from "./context";
import { prepareAttachments, attachmentText, imageParts } from "./attachments";
import * as mem from "./memory";
import { createDraftSession, deleteSession, enforceCacheLimit, listSessions, loadSession, renameSession, saveSession, type SessionData, type SessionMeta } from "./sessions";
import { artifactRecord, diffWorkspaceSnapshots, previewArtifactFile, snapshotWorkspace } from "./artifacts";

export interface AgentCtx {
  emit: (ev: any) => void;
  getWin: () => BrowserWindow | null;
  getConfig: () => Config;
  library: ModelLibrary;
  cloud: CloudAccount;
  baseDir: string;
}

/** 单个工具的最长等待时间：超时中止等待并把错误交还模型（长任务应走 background） */
const TOOL_TIMEOUT_MS = 10 * 60_000;

/** 多模态 content → 纯文本（历史回放、压缩、当日记忆都用得到） */
function contentToText(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((p: any) => (p && p.type === "text" ? String(p.text || "") : "[图片]")).join(" ");
  }
  return "";
}

/** 手写 JSON 的常见小毛病：中文引号、行内注释、尾逗号、单引号包 JSON */
export function repairLooseJson(raw: string): string {
  let s = String(raw || "").replace(/^\uFEFF/, "").trim();
  s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  s = s.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  s = s.replace(/,\s*([}\]])/g, "$1");
  if (!/"/.test(s)) s = s.replace(/'/g, '"');
  return s;
}

function parseJsonLoose(raw: string): any {
  try { return JSON.parse(raw); } catch { /* 走容错 */ }
  try { return JSON.parse(repairLooseJson(raw)); } catch { return undefined; }
}

/**
 * 解析模型写进正文的 JSON 工具调用片段，支持三种常见形态：
 * 1. {"工具名":{...参数}} 映射（@@TOOL / <tool_call> 主用）
 * 2. {"name":"xxx","arguments":{...}} 单调用对象
 * 3. 上述任一的数组
 * 解析失败的片段静默跳过（模型偶发写残，交给重试/纠错）。
 */
function parseJsonToolPayload(raw: string, seq: { n: number }): ToolCall[] {
  let obj: any;
  try { obj = parseJsonLoose(raw); } catch { return []; }
  if (obj === undefined) return [];
  const mk = (name: string, args: any): ToolCall => {
    let a = args;
    // 模型常把参数写成字符串（"args":"{\"path\":\"a\"}"）：先尝试还原成对象
    if (typeof a === "string") {
      try { a = JSON.parse(a); } catch { /* 保留原样，交给统一参数校验报错 */ }
    }
    return {
      id: "txt_" + Date.now() + "_" + (seq.n++),
      name: String(name),
      args: JSON.stringify(a ?? {}),
    };
  };
  if (Array.isArray(obj)) {
    return obj.flatMap((x: any) => parseJsonToolPayload(JSON.stringify(x), seq));
  }
  if (obj && typeof obj === "object") {
    // 模型最常用的三种键名：name/arguments、tool/args、function:{name,arguments}
    const fn = obj.function && typeof obj.function === "object" ? obj.function : null;
    const name = fn?.name ?? obj.name ?? obj.tool ?? obj.tool_name ?? obj.toolName;
    const rawArgs = fn?.arguments ?? obj.arguments ?? obj.args ?? obj.parameters ?? obj.input;
    if (typeof name === "string" && name.trim() && (rawArgs !== undefined || obj.arguments !== undefined ||
        obj.args !== undefined || obj.parameters !== undefined || obj.input !== undefined || fn)) {
      return [mk(name.trim(), rawArgs)];
    }
    return Object.entries(obj)
      .filter(([, v]) => v !== null && typeof v === "object")
      .map(([n, v]) => mk(n, v));
  }
  return [];
}

/** 从整段正文里抽出 <tool_call>…</tool_call> 块并解析为工具调用（兼容 tool-call / toolcall 写法） */
export function parseToolCallBlocks(content: string): ToolCall[] {
  const seq = { n: 0 };
  const out: ToolCall[] = [];
  const re = /<tool[_-]?call[^>]*>\s*([\s\S]*?)\s*<\/\s*tool[_-]?call\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) out.push(...parseJsonToolPayload(m[1], seq));
  return out;
}

/** 所有工具名，用于识别「行首 工具名{...}」这种裸调用写法 */
const TOOL_NAME_ALT = TOOL_SCHEMAS.map((t: any) => t.function.name).join("|");

/** 纠正提示用：按工具 schema 生成最小可执行示例，模型照抄即可改对 */
export function sampleToolArgs(name: string): any {
  const s: any = TOOL_SCHEMAS.find((t: any) => t.function.name === name);
  if (!s) return {};
  const props: any = s.function.parameters?.properties || {};
  const required: string[] = Array.isArray(s.function.parameters?.required) ? s.function.parameters.required : [];
  const keys = required.concat(Object.keys(props).filter((k) => required.indexOf(k) < 0)).slice(0, 3);
  const out: any = {};
  for (const k of keys) {
    const p: any = props[k] || {};
    if (Array.isArray(p.enum) && p.enum.length) out[k] = p.enum[0];
    else if (p.type === "number" || p.type === "integer") out[k] = 1;
    else if (p.type === "boolean") out[k] = false;
    else if (p.type === "array") out[k] = ["示例"];
    else if (p.type === "object") out[k] = {};
    else if (k === "path") out[k] = "文件路径";
    else out[k] = "内容";
  }
  return out;
}
const TOOL_NAME_SET = new Set(TOOL_SCHEMAS.map((t: any) => t.function.name));

/* ---------------- 占位参数守卫 ----------------
 * 纠错提示里给的是「格式示例」，占位值就是「路径 / 内容 / 示例」。
 * 弱模型会连占位值一起照抄并真的发过来 —— 一旦执行就会在工作目录里写出一个叫「路径」的垃圾文件、
 * 或者用假内容覆盖真实文件，进而把整段对话带偏（历史上就是这样把会话带崩的）。
 * 所以：有副作用的工具，关键字符串参数全是占位值时，一律拒绝执行并明确要求换成真实值。
 */
const PLACEHOLDER_VALUES = /^(路径|文件路径|内容|示例|样例|示例内容|待填写|待填|填写|字符串|值|xxx+|\.{3,}|…+|your[_-][\s\S]*|<[^>]*>)$/i;

function isPlaceholderValue(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s) return true;
  return PLACEHOLDER_VALUES.test(s);
}

/** 有副作用的调用里，所有字符串参数都是占位值 → 判定为「照抄格式示例」 */
export function looksLikePlaceholderCall(name: string, args: any): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const guarded = new Set([
    "write", "edit", "apply_patch", "pwsh", "read", "read_image",
    "office_edit", "ppt_create", "ppt_add_slide", "doc_create", "xlsx_create",
  ]);
  if (!guarded.has(name)) return false;
  const strs = Object.values(args).filter((v) => typeof v === "string") as string[];
  if (!strs.length) return false;
  return strs.every((v) => isPlaceholderValue(v));
}


/**
 * 模型自己承认「看不到工具」的说法：这是「上游把 tools 丢了」最可靠的证据之一。
 * 只在夹着 tools 原生调用的那一拍判定，命中后本线路改走文本协议，正常收尾回答不会命中。
 */
export const NO_TOOLS_RE = /(没有|无|不支持|无法(?:使用|调用|访问|直接))[^。！？\n]{0,24}(工具|函数|function|tool)|tools?[^.\n]{0,20}(?:not available|are disabled|unavailable)|(?:cannot|can't|unable to)[^.\n]{0,20}(?:use|call|access)[^.\n]{0,12}tools?|no (?:access to )?tools/i;

/**
 * Grok 系模型在拿不到原生 tools 时，会把调用意图写成一句英文「invoke tool X」。
 * 这是平台侧丢 tools 留下的残渣：既不能当正文留给用户，也要算「调用失败」触发自愈。
 */
const INVOKE_TOOL_RE = /\binvoke[d]?\s+(?:the\s+)?(?:tool|function)s?\s+([A-Za-z_][A-Za-z0-9_]*)/i;

/**
 * 「这条线路自己死了」的报错：Step 双线路里某条上游被服务端标成 DEGRADED 会回
 * 400「function cannot be invoked」。它长得像「不支持 function calling」，但其实是线路停用，
 * 换线路就能救回来，绝不能因此把线路记成「不认原生工具调用」。
 */
export function isRouteDeadMsg(msg: string): boolean {
  return /DEGRADED|function cannot be invoked|route\s+(?:is\s+)?(?:unavailable|disabled)|线路(?:不可用|已停用)/i.test(String(msg || ""));
}

/**
 * 上游额度/限流：MiniMax 的「Token Plan 用量上限」会以 429 被服务端包成 502 回来，
 * 界面上只会显示「云端模型暂时不可用（502）」，用户完全不知道发生了什么。
 * 这类错误重试同一条线路毫无意义（要等额度恢复），必须冷却 + 换线路 + 说清原因。
 */
export function isUpstreamQuotaMsg(msg: string): boolean {
  // 只认「硬性额度耗尽」的说法；普通的 429 限流仍按可重试处理（等一会儿就好）
  return /用量上限|Token Plan|额度(?:已)?(?:用尽|用完|不足)|quota (?:exceeded|exhausted)|余额不足|超出配额/i.test(String(msg || ""));
}

/** 正文里流出的工具标记统一清掉（历史/上屏都不能带原始协议） */
export function stripToolMarkers(content: string, jsonMode: boolean): string {
  let s = content
    // 部分模型自带控制符（Qwen 实测会吐 <|message_model|>glob<|content_invoke_tool_json|>…<|end_message|>），
    // 这些是上游协议碎片，绝不能出现在回答里
    .replace(/<\|[^|<>]{1,40}\|>/g, "")
    .replace(/<tool[_-]?call[^>]*>[\s\S]*?<\/\s*tool[_-]?call\s*>/gi, "")
    .replace(/<\/?\s*tool[_-]?call[^>]*>/gi, "");
  // 另一类模型自带的伪 XML 协议：<toolName>x</toolName> / <toolArguments>{...}</toolArguments> / <toolData>
  s = s
    // 上游把开标签吃掉后剩下的残片，如 "Data>ppt_add_slide</toolName>"（必须在标签规则之前处理）
    .replace(/(^|\n|[。！？.!?；;])\s*[A-Za-z_]{0,12}Data>\s*[A-Za-z_][A-Za-z0-9_]*\s*(?:<\/\s*tool_?\s*name\s*>)?/gi, "$1")
    .replace(/<\/?tool_?(?:name|arguments?|args|data|input|callname|metadata|result)\b[^>]*>/gi, "")
    // 只剩一个孤零零的工具名（协议碎片），清掉
    .replace(new RegExp("(^|\\n)[ \\t]*(?:" + TOOL_NAME_ALT + ")[ \\t]*(?=\\n|$)", "g"), "$1")
    // 句末孤零零的工具名（清掉控制符后常剩下这样一句「我来帮你查找。glob」）
    .replace(new RegExp("([\\n。！？.!?；;])[ \\t]*(?:" + TOOL_NAME_ALT + ")[ \\t]*(?=\\n|$)", "g"), "$1");
  if (jsonMode) {
    s = s.replace(/@@TOOL\{[\s\S]*?\}@@/g, "").replace(/@@TOOL[\s\S]*$/, "");
    // 模型漏掉 @@ 的裸 TOOL{...} / TOOL{...}@@：按花括号配对整段清掉（截断的连尾巴一起清）
    s = stripBareToolBlocks(s);
  }
  // 模型偶尔只吐一个 {todo_write} 之类的裸工具名，属于协议噪声，不该留在正文里
  s = s.replace(new RegExp("\\{\\s*(?:" + TOOL_NAME_ALT + ")\\s*\\}", "g"), "");
  // Grok 系「invoke tool X」整行残留：拿不到 tools 时它把调用写成一句英文，不能当回答展示
  s = s.replace(/(^|\n)[ \t]*(?:please\s+)?invoke[d]?\s+(?:the\s+)?(?:tool|function)s?\s+[A-Za-z_][A-Za-z0-9_]*[.。]?[ \t]*(?=\n|$)/gi, "$1");
  // 调用被抽出后只剩空 json 代码块（模型习惯把调用包在 ```json 里）：整段清掉，别留在回答里
  s = s
    .replace(/```json[ \t]*\r?\n?[ \t]*\[\s*\][ \t]*\r?\n?```/gi, "")
    .replace(/```json[ \t]*\r?\n?[ \t]*```/gi, "")
    // 模型把调用写在代码块里但又没解析成功（工具名写错/参数坏了）：整块剥掉，错误交给纠错流程，不把原始 JSON 留在回答里
    .replace(/```json[\s\S]*?```/gi, (blk) => {
      const m = /"(?:tool|name|tool_?name)"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(blk);
      return m && TOOL_NAME_SET.has(m[1]) ? "" : blk;
    });
  return s.trim();
}

/** 清掉正文里裸 TOOL{...} / 工具名{...}（可带结尾 @@）形式的协议残片；花括号配对，嵌套 JSON 不会截错 */
export function stripBareToolBlocks(src: string): string {
  let out = "";
  let i = 0;
  // 工具名后面紧跟 { 就是调用（行首或句中都要清，模型经常把调用直接接在句号后面）
  const re = new RegExp("(^|[^A-Za-z0-9_])(?:TOOL|" + TOOL_NAME_ALT + ")[ \\t]*(?=\\{)", "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const brace = src.indexOf("{", m.index);
    const blk = scanJsonObject(src, brace);
    out += src.slice(i, m.index) + (m[1] || "");
    if (!blk) { i = src.length; break; } // 截断的残片：后面不可能再有正常正文
    let end = blk.end;
    if (src.slice(end, end + 2) === "@@") end += 2;
    // 整块独占一行时，顺手吃掉块尾换行，避免删完后留下空行
    if (m[1] === "\n") {
      if (src.slice(end, end + 2) === "\r\n") end += 2;
      else if (src[end] === "\n") end += 1;
    }
    i = end;
    re.lastIndex = i;
  }
  out += src.slice(i);
  return out;
}

/** 调用被抽走后留下的空壳（```json [ , , ] ``` / 裸 [ , ] 行）：整段清掉，正文里不留渣 */
export function cleanCallShells(src: string): string {
  return String(src || "")
    .replace(/```[^\n`]*\r?\n([\s\S]*?)```/g, (blk: string, body: string) =>
      /[A-Za-z0-9\u4e00-\u9fa5]/.test(body) ? blk : "")
    .replace(/```[ \t]*[\[\]{},，\s]*```/g, "")
    .replace(/^[ \t]*[\[\]{},，]+[ \t]*$/gm, "");
}

/**
 * 识别正文里「裸 JSON 工具调用」：{"tool":"xxx","args":{...}} / {"name":"xxx","arguments":{...}}
 * （也支持数组、字符串化参数、OpenAI 的 function 包裹）。模型不认 @@TOOL / <tool_call> 时，
 * 会把调用直接当正文写出来；不识别就会：1) 原始 JSON 泄漏到回答里；2) 工具没执行，任务莫名停在这里。
 * 命中时返回解析出的调用与去掉这些 JSON 后的正文。
 */
export function extractBareToolCalls(content: string, seq: { n: number }): { calls: ToolCall[]; cleaned: string; found: boolean } {
  const src = String(content || "");
  const names = new Set(TOOL_SCHEMAS.map((t: any) => t.function.name));
  const calls: ToolCall[] = [];
  let cleaned = "";
  let i = 0;
  let found = false;
  const looksLikeCall = (s: string): boolean => /["“”]?(?:name|tool|tool_?name|toolName|function)["“”]?\s*:/.test(s);
  while (i < src.length) {
    const at = src.indexOf("{", i);
    if (at < 0) { cleaned += src.slice(i); break; }
    if (!looksLikeCall(src.slice(at, at + 60))) { cleaned += src.slice(i, at + 1); i = at + 1; continue; }
    const blk = scanJsonObject(src, at);
    if (!blk) {
      // 截断的裸 JSON：从这里到结尾都不是正文，丢掉并标记为协议异常
      found = true;
      cleaned += src.slice(i, at);
      i = src.length;
      break;
    }
    let parsed: ToolCall[] = [];
    try { parsed = parseJsonToolPayload(blk.text, seq).filter((c) => names.has(c.name)); } catch { parsed = []; }
    if (!parsed.length) { cleaned += src.slice(i, at + 1); i = at + 1; continue; }
    found = true;
    calls.push(...parsed);
    cleaned += src.slice(i, at);
    i = blk.end;
  }
  const second = extractPrefixedCalls(cleaned, seq, calls);
  return { calls, cleaned: second.cleaned, found: found || second.found };
}

/** 第二种裸写法：行首「工具名{参数对象}」，如 todo_write{"tasks":[...]}（部分模型省掉了 TOOL 前缀） */
function extractPrefixedCalls(content: string, seq: { n: number }, calls: ToolCall[]): { cleaned: string; found: boolean } {
  const src = String(content || "");
  const re = new RegExp("(^|\\n)[ \\t]*(" + TOOL_NAME_ALT + ")[ \\t]*(?=\\{)", "g");
  let out = "";
  let i = 0;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const brace = src.indexOf("{", m.index);
    const blk = scanJsonObject(src, brace);
    out += src.slice(i, m.index);
    if (!blk) { found = true; i = src.length; break; } // 截断：后面不再是正文
    let ok = false;
    try {
      const args = parseJsonLoose(blk.text);
      if (args && typeof args === "object" && !Array.isArray(args)) {
        calls.push({ id: "txt_" + Date.now() + "_" + (seq.n++), name: m[2], args: JSON.stringify(args) });
        ok = true; found = true;
      }
    } catch { /* 非法 JSON：原样保留，交给纠错提示 */ }
    if (!ok) out += src.slice(m.index, blk.end);
    i = blk.end;
    re.lastIndex = blk.end;
  }
  out += src.slice(i);
  return { cleaned: out.replace(/\n{3,}/g, "\n\n").trim(), found };
}

/**
 * 第三类协议：模型自带的伪 XML —— <toolName>xxx</toolName> + <toolArguments>{...}</toolArguments>
 * （Step 系模型常见）。参数齐全就执行；只有工具名没有参数时只清掉残片并纠正，绝不把标签留在正文里。
 */
export function extractXmlToolCalls(content: string, seq: { n: number }): { calls: ToolCall[]; found: boolean } {
  const src = String(content || "");
  const known = new Set(TOOL_SCHEMAS.map((t: any) => t.function.name));
  const calls: ToolCall[] = [];
  let found = false;
  const nameRe = /<tool_?name>\s*([A-Za-z_][A-Za-z0-9_]*)\s*<\/tool_?name>/gi;
  const argsRe = /<(?:tool_?arguments?|tool_?args|arguments|tool_?data|input)>\s*([\s\S]*?)\s*<\/(?:tool_?arguments?|tool_?args|arguments|tool_?data|input)>/i;
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(src))) {
    const name = m[1];
    if (!known.has(name)) continue;
    found = true;
    const rest = src.slice(m.index + m[0].length);
    let parsed: any = null;
    const am = argsRe.exec(rest);
    if (am) {
      try { parsed = JSON.parse(am[1]); } catch { parsed = parseJsonLoose(am[1]) ?? null; }
    }
    if (!parsed) {
      const at = rest.indexOf("{");
      if (at >= 0 && at < 200) {
        const blk = scanJsonObject(rest, at);
        if (blk) { try { parsed = JSON.parse(blk.text); } catch { parsed = parseJsonLoose(blk.text) ?? null; } }
      }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      calls.push({ id: "xml_" + Date.now() + "_" + (seq.n++), name, args: JSON.stringify(parsed) });
    }
  }
  // 残片（上游把开标签吃掉后的 "Data>ppt_add_slide</toolName>"）也算协议失败
  if (!found && /(^|\n)[ \t]*[A-Za-z_]{0,12}Data>\s*[A-Za-z_][A-Za-z0-9_]*\s*<\/tool_?name>/i.test(src)) found = true;
  return { calls, found };
}

/** 判断助手这句是不是“只描述下一步、没有真正动手”的口吻（用于防提前结束） */
function looksLikePlan(text: string): boolean {
  // 先去掉 markdown 修饰，否则 "**首先创建 PPT：**" 这类收尾会漏判
  const s = String(text || "")
    .replace(/[*_`~#>]+/g, "")
    .replace(/["'“”‘’「」『』]/g, "")
    .trim();
  if (!s) return false;
  // 以冒号收尾 = 明显还有下文，却停在了这里（优先判断：即使前面混有「已完成」也不能放过）
  if (/[：:]\s*$/.test(s)) return true;
  // 只在结尾附近看收尾标志，避免「前半部分已完成，接下来…」被误判成已收尾
  const tailText = s.slice(-80);
  if (/(已完成|已经完成|全部完成|完成了|以下是|结果如下|总结如下|done|completed|finished|all set)/i.test(tailText)) return false;
  if (s.length > 400) return false;
  const tail = s.slice(-200);
  const zh = /(我来|让我|我先|我现在|我马上|我这就|接下来|下一步|首先|然后|继续读取|继续处理|继续完成|开始读取|开始处理|开始制作|开始生成|开始编写|开始写|现在开始|现在创建|着手|即将|正在读取|准备创建|准备生成)/;
  const en = /\b(I'll|I will|I am going to|I'm going to|Let me|Next,? I|Now I|Continuing)\b/i;
  return zh.test(tail) || en.test(tail);
}

/** 用户这句话是不是在派活（而不是单纯问问题）：决定「没用工具就收尾」是否要拦 */
function looksLikeTask(text: string): boolean {
  const s = String(text || "");
  return /(做|制作|生成|创建|写|改|修|整理|分析|跑|执行|安装|下载|翻译|总结|检查|继续|开始|实现|开发|部署|优化|清理|合并|拆分|导出|转换|处理|帮我|给我|看看|弄|搞|完善|补全|重做|再试|修复|定位|排查|建|画|排版|导出)/.test(s);
}

/** 参数稳定字符串化：判断「同工具同参数」重复调用，与 key 顺序无关 */
function stableKey(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(stableKey).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stableKey(v[k])).join(",") + "}";
}

/** 检测退化输出：同一段话反复出现（≥4 次）视为死循环征兆 */
function dominantRepeat(text: string): { piece: string; count: number } | null {
  const s = String(text || "");
  if (s.length < 120) return null;
  const segs = s.split(/[。！？!?\n]+/).map((x) => x.trim()).filter((x) => x.length >= 12);
  const map = new Map<string, number>();
  for (const seg of segs) map.set(seg, (map.get(seg) || 0) + 1);
  let best = { piece: "", count: 0 };
  for (const [piece, count] of map) if (count > best.count) best = { piece, count };
  return best.count >= 4 ? best : null;
}

const SYS_TEMPLATE = `你是竹影清风AI工作台（ZYWindAIAgent），运行在用户 Windows 桌面上的自主 Agent。

# 规则
1. 接到任务先 todo_write 建清单（每项简短），执行中逐项 in_progress / completed。
2. 干活用 read / write / edit / apply_patch 改文件，找文件用 glob、搜内容用 grep，跑命令用 pwsh；外部资料用 web_search / web_fetch；图片用 read_image。
3. 技能目录在下方「技能库」里已列出：任务与某个技能匹配时，直接 skill(action="load",name=...) 读完整正文再动手（不要猜名字，也不要全量加载）；可复用流程用 skill(action="save")。
4. 关键选择、偏好或缺信息时用 ask_user_question 问清，不要替用户假设。
5. 全部完成或确认无法继续时给出最终总结，停止调用工具；严禁只说“我接下来会读取/处理……”却不调用工具——说了就立刻在同一步调用对应工具。
6. [历史对话摘要] 只是背景资料：不要复述、不要"用户想要…"式转述，直接按用户当前要求做事。
7. 单次工具调用的参数不要过长（输出过长会被截断）：做 PPT 先用 ppt_create 建 3-5 页框架，再用 ppt_add_slide 一次只追加 1-2 页；长文档分段写入；一次只做一小步。

# 工作目录
{workdir}

# 访问限制
{access}

# 任务清单
{tasks}

# 长期记忆（最近几条；完整内容见下）
{long_mem}

# 今日记忆
{daily_mem}

# 技能库（按需检索）
{skills}

# 用户附加约定
{extra}
`;

const JSON_PROTOCOL = `
# 工具调用格式（当前模型不支持原生 Function Calling）
{tools}
要调用工具时，输出一个 \`\`\`json 代码块，里面是调用数组（可一次多个，按顺序执行）：
\`\`\`json
[{"tool":"工具名","args":{"参数":"值"}}]
\`\`\`
规则：
1. tool 必须是上面清单里的工具名；args 必须是 JSON 对象，不能写成字符串，也不能省略。
2. 每次调用都要把参数写完整；参数太长就拆成多次调用（PPT 一次 1-2 页，长文档分段写）。
3. 代码块里只放调用数组，不要注释、不要省略号；代码块外不要写 JSON，也不要使用 <tool_call>、@@TOOL、TOOL{} 等其它写法。
4. 工具结果会以「[工具 xxx 返回]」消息返回，拿到结果后再继续下一步。
5. 最终答复直接写正文，不要输出 json 代码块。
`;

/** 提问/确认等待上限：超时后自动返回“未回答/拒绝”，避免任务永久挂起 */
const ASK_TIMEOUT_MS = 5 * 60 * 1000;

/** 容错解析正文里的工具调用：接受 @@TOOL{...}@@，也接受模型漏掉 @@ 的裸 TOOL{...}。
 *  按花括号深度扫描并跳过字符串/转义，避免 content 里的 {变量}、\"\"\" 提前截断。 */
function extractJsonToolBlocks(text: string): { name: string; args: string }[] {
  const src = String(text || "");
  const out: { name: string; args: string }[] = [];
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf("TOOL", i);
    if (at < 0) break;
    i = at + 4;
    let j = at + 4;
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] !== "{") continue;
    const block = scanJsonObject(src, j);
    if (!block) continue;
    i = block.end;
    try {
      const obj = JSON.parse(block.text);
      for (const [name, args] of Object.entries(obj)) {
        if (name) out.push({ name, args: JSON.stringify(args) });
      }
    } catch { /* 非法片段跳过 */ }
  }
  return out;
}

/** 从 start 处的 { 开始扫描一个完整 JSON 对象，返回原文与结束位置 */
function scanJsonObject(src: string, start: number): { text: string; end: number } | null {
  let depth = 0, inStr = false, esc = false;
  for (let k = start; k < src.length; k++) {
    const ch = src[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { text: src.slice(start, k + 1), end: k + 1 };
    }
  }
  return null;
}

export class Agent implements ToolHost {
  running = false;
  stopFlag = false;
  /** 本轮“只说不做”的催促次数：模型只描述计划不调工具时最多催 2 次 */
  private nudgeCount = 0;
  /** 输出被 max_tokens 截断后的续写次数：续写不重开回合，避免对话被截断成半句 */
  private continueCount = 0;
  /** 本轮已尝试的工具调用数：为 0 且用户是在派活时，不允许「只说不做」收尾 */
  private toolCountThisTurn = 0;
  /** 本轮用户是否在派活（纯问答允许不调工具直接回答） */
  private turnNeedsAction = false;
  /** 本轮「动过待办清单」：动过且还有 todo，才把「待办未完成」当作必须继续 */
  private todoTouched = false;
  /** 工具调用协议失败的催纠次数：与「只说不做」预算分开，避免被别的提醒耗尽后直接收尾 */
  private protoNudge = 0;
  /** 同一工具 + 同一错误重复次数：连续失败不再原样重试，改成明确换做法 */
  private toolErrCount = new Map<string, number>();
  /** 工具调用参数被截断/不完整后的整步重试次数（输出被掐断时最常发生在「正要动手」那一刻） */
  private cutRetry = 0;
  /** 上一步（无工具）的正文指纹与重复次数：识别「原地重复同一句」并熔断 */
  private lastStepText = "";
  private dupStep = 0;
  /** 慢模型提示：一个回合只提示一次，避免每次重试都往对话里塞一行同样的字 */
  private slowNoticed = false;
  /** 本回合「参数是示例占位值」的次数：用来把「照抄示例」的退化路径尽早掐断 */
  private placeholderHits = 0;
  /** 强制继续指令：下一步会拼进 system 提示，比普通提醒更能压住「只说不做」 */
  private forceHint = "";
  /** 同工具同参数且返回完全相同结果的计数：用于识别「真的在原地打转」的死循环 */
  private repeatResultCount = new Map<string, number>();
  /** 本轮已判定为死循环：收尾为未完成，不再继续烧 token */
  private loopStalled = false;
  /** 缓存清理节流时间：避免每次落盘都扫描全部会话文件 */
  private lastPruneAt = 0;
  modeFC: "native" | "json" = "native";
  private sessionData: SessionData;
  private aborter: AbortController | null = null;
  private turnUsage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  /** 任务计时暂停：弹提问/确认等用户回答期间不计入每轮耗时（与客户端计时口径一致） */
  private turnPausedMs = 0;
  private turnPauseAt = 0;
  private pauseTurnClock(): void { if (this.running && !this.turnPauseAt) this.turnPauseAt = Date.now(); }
  private resumeTurnClock(): void {
    if (this.turnPauseAt) { this.turnPausedMs += Date.now() - this.turnPauseAt; this.turnPauseAt = 0; }
  }
  private limitInfo: LimitInfo = { max: 128000, source: "fallback", label: "初始化中" };
  private limitKey = "";
  private compacting = false;
  private activeTurnIndex = -1;
  /** 真实/估算 校准系数：上次 API 返回的 prompt_tokens ÷ 届时估算值；0 表示未校准 */
  private calib = 0;
  /** 线路冷却到期时间：空转超时 / 5xx 的线路暂时排到最后，避免每一步都先在死线路上白等一分钟 */
  private routeCooldown = new Map<string, number>();
  private routeKey(r: any): string {
    return String(r?.model?.id || "") + "#" + String(r?.routeIdx ?? 0);
  }
  /** 运行中收到的新消息：挂起，当前任务结束后按顺序自动发送 */
  private queue: { text: string; attachments?: AttachmentInput[] }[] = [];
  /** 运行中收到并选择“插话”的内容：在下一步开始前并入历史，不打断当前任务 */
  private pendingInterject: string[] = [];
  private drainScheduled = false;
  /** 维护态（记忆提炼等）：对齐 harness 的 runMaintenance，维护期间不启动新回合 */
  private maintenance = false;
  /** 工具通过 addContext 注入的上下文：下一步开始前并入历史（对齐 harness 的 additionalContexts） */
  private pendingContexts: string[] = [];
  /** 上一次请求时的工具集签名：用于在工具增删时通知模型 */
  private lastToolSig = "";
  /** 当前回合内的 step 序号（仅用于事件流/审计） */
  private stepIndex = 0;
  /** 内存草稿：尚未真正发送消息，不写入会话列表 */
  draft = false;
  /** 正在等待用户回答/确认的请求（同一时间只有一个） */
  private pendingAnswer: { id: string; resolve: (v: any) => void; timer: NodeJS.Timeout } | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  /** 当前这轮流式已产出的正文/思考，用于停止或异常时补写历史 */
  private streamText = "";
  private streamReason = "";
  /** 运行期间的电源保持句柄：防止系统挂起/节流打断任务（最小化时尤其关键） */
  private psb = 0;
  /** 运行期间冻结工作目录：多 Agent 并存时，其他会话切换目录不影响在跑任务 */
  private wdOverride: string | null = null;

  constructor(private ctx: AgentCtx, startId?: string | null, asDraft = false) {
    const loaded = startId ? loadSession(this.ctx.baseDir, String(startId)) : null;
    if (loaded) {
      this.sessionData = loaded;
      // 会话绑定工作目录：构造即同步（与 switchSession 同口径）
      const wd = String((loaded.meta as any).workdir || "").trim();
      if (wd && this.ctx.getConfig().workdir !== wd) {
        this.ctx.getConfig().workdir = wd;
        this.ctx.emit({ type: "workdir_changed", workdir: wd });
      }
    } else if (asDraft || startId === null) {
      this.sessionData = createDraftSession("新对话", effectiveWorkdir(ctx.getConfig()));
      this.draft = true;
    } else {
      const all = listSessions(this.ctx.baseDir);
      const first = all[0] ? loadSession(this.ctx.baseDir, all[0].id) : null;
      if (first) {
        this.sessionData = first;
      } else {
        this.sessionData = createDraftSession("新对话", effectiveWorkdir(ctx.getConfig()));
        this.draft = true;
      }
    }
    // 恢复上次未发送的挂起消息（不触发发送，等下一次任务结束后再按序发出）
    this.queue = (this.sessionData.queue || []).map((q) => ({
      text: String(q.text || ""),
      ...(q.attachments?.length ? { attachments: q.attachments } : {}),
    }));
    if (ctx.getConfig().disableFC) this.modeFC = "json";
    // 恢复会话前先修复尾部残缺的工具调用（崩溃/强退遗留）
    this.repairHistory();
    // 后台任务：状态变化 → 通知渲染层；任务结束 → 自动注入系统通知让 AI 继续下一步
    this.bg.onChange = (t) => {
      this.emit({ type: "bg_task", task: { ...t } });
      if (t.status !== "running") this.continueAfterBgTask(t);
    };
    this.ensureLimitIdle();
  }

  /** 后台任务管理器（长命令不阻塞回合） */
  bg = new BgTaskManager();

  bgStart(command: string, stdin?: string) {
    return this.bg.start(command, this.workdir, stdin);
  }
  bgList() { return this.bg.list(); }
  bgOutput(id: string) { return this.bg.output(id); }
  bgKill(id: string) { return this.bg.kill(id); }

  /**
   * 后台任务结束 → 自动开新一轮，把退出码与输出末尾喂给模型继续。
   * 运行中则进挂起队列（排到当前回合后），不并发抢跑。
   */
  private continueAfterBgTask(t: BgTaskInfo): void {
    const text = bgNotifyText(t);
    if (this.running || this.stopFlag || this.maintenance) {
      this.enqueue(text);
    } else {
      this.run(text).catch((e: any) => this.emit({ type: "run_error", msg: e?.message || String(e) }));
    }
  }

  get history(): ChatMsg[] { return this.sessionData.history; }
  get tasks(): TaskItem[] { return this.sessionData.tasks; }
  get sessionId(): string { return this.sessionData.meta.id; }
  // 目录优先取「本会话绑定的目录」：后台会话续跑时不会被当前界面的另一个会话目录带偏
  get workdir(): string {
    return this.wdOverride
      || String((this.sessionData.meta as any).workdir || "").trim()
      || effectiveWorkdir(this.ctx.getConfig());
  }

  /** 用户改工作目录时调用：把当前会话绑定到新目录（后台会话的目录不受影响） */
  bindWorkdir(p: string): void {
    const wd = String(p || "").trim();
    if (!wd) return;
    if (String((this.sessionData.meta as any).workdir || "") === wd) return;
    (this.sessionData.meta as any).workdir = wd;
    this.persistSoon();
    this.emitSession();
  }
  /**
   * 把「当前实际使用目录」钉在这个会话上（不改变全局默认目录）。
   * 用途：用户在首页给「新任务」选了别的目录时，老会话不会被带走 ——
   * 之前正是因为它没有落库的 workdir 而一直跟着全局默认值走，才会出现「新建任务换目录，老会话目录也变了」。
   */
  pinWorkdir(): void {
    const wd = String(this.workdir || "").trim();
    if (!wd) return;
    if (String((this.sessionData.meta as any).workdir || "") === wd) return;
    (this.sessionData.meta as any).workdir = wd;
    this.persistSoon();
  }
  get baseDir(): string { return this.ctx.baseDir; }
  get artifacts(): ArtifactRecord[] { return this.sessionData.artifacts || []; }

  /** 仅允许预览工作目录内或本会话已登记的产物，避免渲染层读取任意磁盘文件。 */
  async previewArtifact(file: string): Promise<any> {
    const abs = path.resolve(String(file || ""));
    const rel = path.relative(path.resolve(this.workdir), abs);
    const insideWorkdir = !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    const tracked = this.artifacts.some((x) => path.resolve(x.path) === abs);
    if (!insideWorkdir && !tracked) {
      return { ok: false, error: "该文件不在当前工作目录，也不是本会话登记的产物" };
    }
    return await previewArtifactFile(abs);
  }

  emit = (ev: any): void => {
    const out: any = { ...ev, sessionId: this.sessionId };
    if (ev?.type === "artifact" && this.activeTurnIndex >= 0) {
      const record = artifactRecord(ev, this.activeTurnIndex);
      const list = this.sessionData.artifacts || [];
      const idx = list.findIndex((x) => x.turnIndex === record.turnIndex && x.path === record.path);
      if (idx >= 0) {
        record.createdAt = list[idx].createdAt || record.createdAt;
        if (record.added === undefined) record.added = list[idx].added;
        if (record.removed === undefined) record.removed = list[idx].removed;
        if (!record.mode) record.mode = list[idx].mode;
      }
      if (idx >= 0) list[idx] = record;
      else list.push(record);
      this.sessionData.artifacts = list;
      this.persist();
      out.artifact = record;
      out.turnIndex = record.turnIndex;
    }
    this.ctx.emit(out);
  };
  getConfig = (): Config => this.ctx.getConfig();

  /** 当前对话的独立模型覆盖全局配置 */
  private effectiveConfig(): Config {
    const cfg = this.ctx.getConfig();
    return this.sessionData.model
      ? { ...cfg, currentModel: this.sessionData.model }
      : cfg;
  }

  /** 当前线路是否为云端模型（走账户积分通道） */
  private currentIsCloud(): boolean {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    return !!cur?.model.cloud;
  }

  /**
   * 线路能力表：记录「模型#线路」不支持原生 function calling 的事实（命中后落盘）。
   * 以前是「只要是云端就恒走文本协议」，等于把所有云端模型都按最差能力对待；
   * 现在默认全部走原生调用，只有真的被上游拒绝/无视过的线路才回落到文本协议，且不再重复踩坑。
   */
  private fcJsonRoutes: Record<string, number> | null = null;
  private fcCapsPath(): string { return path.join(this.baseDir, "fc-caps.json"); }
  private loadFcCaps(): Record<string, number> {
    if (this.fcJsonRoutes) return this.fcJsonRoutes;
    try {
      const raw = JSON.parse(fs.readFileSync(this.fcCapsPath(), "utf8"));
      this.fcJsonRoutes = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      this.fcJsonRoutes = {};
    }
    return this.fcJsonRoutes as Record<string, number>;
  }
  /** 记下「这条线路不会原生调用工具」：本进程与后续启动都直接走文本协议，不再每轮踩一次 */
  private markRouteJson(why: string): void {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    const key = cur ? this.routeKey({ model: cur.model, routeIdx: cur.routeIdx }) : "";
    try { this.ctx.emit({ type: "status", key: "fcDowngrade", vars: { why: String(why || "").slice(0, 60) } }); } catch { /* 界面未就绪 */ }
    // 判定只针对这一条线路：写线路表就够了，不要整会话切成文本协议，
    // 否则用户换到一条本来支持原生调用的模型，还会被上一次的降级拖着走。
    if (!key) { this.modeFC = "json"; return; }
    const caps = this.loadFcCaps();
    caps[key] = Date.now();
    try { fs.writeFileSync(this.fcCapsPath(), JSON.stringify(caps, null, 1), "utf8"); } catch { /* 落盘失败不影响本次降级 */ }
  }
  private routeNeedsJson(): boolean {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    if (!cur) return false;
    // 静态判定：有些模型族在这条通道上从来拿不到 tools（实测 Gemini 会直接说“我没有工具”），
    // 它们从第一步就走文本协议，省掉一次白跑的往返和一句“我没有工具”的废话。
    if (!this.currentProfile().nativeTools) return true;
    return !!this.loadFcCaps()[this.routeKey({ model: cur.model, routeIdx: cur.routeIdx })];
  }
  /** 当前线路的模型适配档位（上下文档位 / 工具 schema 形态 / 图片能力 / 推理参数 / 输入字符上限） */
  private currentProfile(): ModelProfile {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    if (!cur) return profileFor({});
    return profileFor({
      cloudId: cur.model.cloudId,
      modelId: cur.model.id,
      name: cur.model.name,
      routeModel: cur.route?.model,
      routeMaxInChars: cur.route?.maxInputChars ?? null,
    });
  }
  /** 用户在设置里手动关掉「强制 JSON 协议」：清空自动降级留下的线路标记，改回原生调用 */
  clearFcMarks(): void {
    this.fcJsonRoutes = {};
    try { fs.rmSync(this.fcCapsPath(), { force: true }); } catch { /* 忽略 */ }
  }
  /** 是否走文本 JSON 协议：显式开关 / 本会话已降级 / 这条线路被判定不支持原生调用（云端与本地同一套判定） */
  private get jsonMode(): boolean {
    if (this.modeFC === "json") return true;
    if (this.ctx.getConfig().disableFC) return true;
    return this.routeNeedsJson();
  }

  /** 云端退出或模型下架后，重置失效的会话模型，避免继续指向不存在的模型 */
  ensureValidModel(): void {
    const m = this.sessionData.model;
    if (!m || this.ctx.library.getModel(m.id)) return;
    this.sessionData.model = null;
    this.limitKey = "";
    this.ensureLimitIdle();
    this.emitSession();
  }

  /** 模型 + 线路的显示名 */
  private routeLabel(id: string, route: number): string {
    const m = this.ctx.library.models.find((x: any) => x.id === id) as any;
    if (!m) return id;
    // 云端模型本地 routes 与服务端一一对应，按选中下标取；显示统一命名，不出现线路1 / 线路2
    const r = m.routes?.[Math.min(route, (m.routes?.length || 1) - 1)];
    if (m.cloud) return `${m.name} · ${r?.fast ? "高速线路" : "普通线路"}`;
    return r ? `${m.name} · ${r.label}` : m.name;
  }
  setModel(id: string, route: number): void {
    const prev = this.sessionData.model;
    this.sessionData.model = { id: String(id), route: Number(route) || 0 };
    this.calib = 0;
    this.persist();
    this.limitKey = "";
    this.ensureLimitIdle();
    this.ctx.emit({ type: "session_model", sessionId: this.sessionId, model: this.sessionData.model });
    // 会话中途切换模型：通知 UI 插分割线（更改在下一轮对话生效）
    if (prev && this.history.length > 0) {
      const from = this.routeLabel(prev.id, prev.route);
      const to = this.routeLabel(String(id), Number(route) || 0);
      if (from !== to) {
        this.emit({ type: "model_changed", from, to });
        this.addEvent({ kind: "model", from, to, turnIndex: this.nextTurnIndex() });
      }
    }
  }
  setTasks(tasks: TaskItem[]): void {
    this.sessionData.tasks = tasks;
    this.todoTouched = true;
    this.persist();
    this.emit({ type: "task_update", tasks: tasks });
  }

  // ---------- 提问 / 危险确认（在输入框位置弹出面板等待用户） ----------
  private waitAnswer(id: string, ms: number): Promise<any> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAnswer?.id !== id) return;
        this.pendingAnswer = null;
        resolve({ timeout: true });
      }, ms);
      this.pendingAnswer = { id, resolve, timer };
    });
  }
  private resolveAnswer(id: string, payload: any): boolean {
    const p = this.pendingAnswer;
    if (!p || p.id !== id) return false;
    this.pendingAnswer = null;
    clearTimeout(p.timer);
    p.resolve(payload);
    return true;
  }
  replyAsk(id: string, payload: any): boolean {
    return this.resolveAnswer(id, payload || {});
  }
  replyConfirm(id: string, ok: boolean): boolean {
    return this.resolveAnswer(id, { ok: !!ok });
  }
  private newStep(kind: "ask" | "confirm", title: string, question: string, options: string[], multiple = false): AskStep {
    const step: AskStep = {
      id: (kind === "ask" ? "a_" : "c_") + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
      kind, title, question, options, multiple,
      status: "pending",
      turnIndex: this.activeTurnIndex >= 0 ? this.activeTurnIndex : this.nextTurnIndex(),
      createdAt: Date.now(),
    };
    this.sessionData.steps = [...(this.sessionData.steps || []), step];
    this.persistSoon();
    return step;
  }
  private updateStep(step: AskStep): void {
    const list = this.sessionData.steps || [];
    const idx = list.findIndex((x) => x.id === step.id);
    if (idx >= 0) list[idx] = step;
    else list.push(step);
    this.sessionData.steps = list;
    this.persistSoon();
    this.emit({ type: "step_update", step });
  }
  private nextTurnIndex(): number {
    const max = this.history.reduce((m, x) => Math.max(m, x.turnIndex === undefined ? -1 : x.turnIndex), -1);
    return max + 1;
  }
  private addEvent(ev: Omit<UiEvent, "id" | "createdAt">): void {
    const record: UiEvent = {
      ...ev,
      id: "e_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
      createdAt: Date.now(),
    };
    this.sessionData.events = [...(this.sessionData.events || []), record].slice(-800);
    this.persistSoon();
    this.emit({ type: "ui_event", event: record });
  }

  async askConfirm(title: string, detail: string): Promise<boolean> {
    const step = this.newStep("confirm", title, detail, []);
    this.emit({ type: "confirm_request", id: step.id, title, detail, turnIndex: step.turnIndex });
    this.pauseTurnClock();
    const ans = await this.waitAnswer(step.id, ASK_TIMEOUT_MS);
    this.resumeTurnClock();
    const timeout = !!ans?.timeout;
    const ok = !timeout && !!ans?.ok;
    step.status = timeout ? "timeout" : ok ? "allowed" : "denied";
    step.answer = timeout ? "超时未确认，已拒绝" : ok ? "已允许" : "已拒绝";
    this.updateStep(step);
    return ok;
  }

  async askUser(question: string, options: string[], multiple: boolean): Promise<{ text: string; timeout: boolean }> {
    const step = this.newStep("ask", "向用户提问", question, options, multiple);
    this.emit({ type: "ask_request", id: step.id, question, options, multiple, turnIndex: step.turnIndex });
    this.pauseTurnClock();
    const ans = await this.waitAnswer(step.id, ASK_TIMEOUT_MS);
    this.resumeTurnClock();
    if (ans?.timeout) {
      step.status = "timeout";
      step.answer = "超时未回答";
      this.updateStep(step);
      return { text: "用户超时未回答。请根据已有信息自行判断，或换一种方式继续。", timeout: true };
    }
    const selected: number[] = Array.isArray(ans?.selected) ? ans.selected.filter((i: any) => Number.isInteger(i) && i >= 0 && i < options.length) : [];
    const custom = String(ans?.custom || "").trim();
    const parts: string[] = [];
    if (selected.length) parts.push("选择：" + selected.map((i) => `${String.fromCharCode(65 + i)}. ${options[i]}`).join("；"));
    if (custom) parts.push("补充回答：" + custom);
    step.status = "answered";
    step.answer = parts.join("；") || "（未填写）";
    this.updateStep(step);
    return {
      text: parts.length ? "用户回答：\n" + parts.join("\n") : "用户未选择任何选项，也未填写自定义回答。",
      timeout: false,
    };
  }

  // ---------- 多会话 ----------
  private persist(): void {
    if (this.draft) return;
    saveSession(this.baseDir, this.sessionData);
    this.pruneCache();
  }
  /** 400ms 防抖写盘：流式过程中频繁落盘时合并成一次 */
  private persistSoon(): void {
    if (this.draft || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist();
    }, 400);
  }
  /** 停止/退出时落盘的半截输出：过滤协议噪声；整段回声工具结果的不落盘，避免重启后被当成回答 */
  private partialForUi(): string {
    const raw = stripToolMarkers(this.streamText, this.jsonMode).trim();
    if (!raw) return "";
    const s = this.stripToolEcho(raw);
    if (!s.trim()) return "";
    return s.slice(0, 8000);
  }
  /**
   * 模型有时会把工具返回整段抄进正文（文本/JSON 协议尤其常见）。
   * 这不是回答，必须剪掉：否则会流式上屏、写进历史、落盘，重启后看起来像「工具结果混进了回答」。
   * 识别特征：行首出现 [工具名 返回] / [工具 工具名 返回] 且后面跟着一大段正文。
   */
  private stripToolEcho(content: string): string {
    const src = String(content || "");
    if (!src || src.indexOf("返回]") < 0) return src;
    const names = new Set(TOOL_SCHEMAS.map((t: any) => t.function.name));
    const re = /(^|\n)[ \t]*\[(?:工具[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]+返回(?:的图片)?\][ \t]*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      if (!names.has(m[2])) continue;
      const after = src.slice(m.index + m[0].length).trim();
      if (after.length < 60) continue;
      return src.slice(0, m.index).trim();
    }
    return src;
  }
  /**
   * 模型自己伪造的「系统消息」不是正文。
   * 走文本协议时模型会照着提示词的语气写「[系统消息] 工具调用未执行，请严格使用 JSON…」，
   * 这种句子一旦进历史，重启后会被当成 AI 的回答显示，用户看到的就是「对话被一段莫名其妙的话截断」。
   */
  private dropFakeSystemLines(content: string): string {
    const src = String(content || "");
    if (src.indexOf("[系统") < 0 && src.indexOf("[系统消息") < 0) return src;
    const kept = src
      .split(/\r?\n/)
      .filter((ln) => !/^[\s>*_`#-]*\[\s*系统(消息|提示|提示词)?\s*\]/.test(ln))
      .join("\n");
    return kept.trim();
  }

  /**
   * 重试/切线前清空本轮已上屏的半截正文与思考，并通知界面丢弃这一段。
   * 对齐 harness：失败的 attempt 只作为临时流，不并入正式 message，避免重试文本接在残句后面。
   */
  private resetStreamForRetry(): void {
    if (!this.streamText && !this.streamReason) return;
    this.streamText = "";
    this.streamReason = "";
    this.emit({ type: "answer_reset" });
  }
  /**
   * 合成一条失败/未执行的工具结果。
   * 对齐 deepseek-harness 的 ToolCallRecovery：单个工具抛异常、参数残缺、输出截断或用户中止时，
   * 也必须补上对应的 tool 结果，保证 tool_call ↔ tool 结果永远成对，回合不会因此中断或留下脏历史。
   */
  private appendToolError(tc: ToolCall, text: string, label: string): void {
    this.emit({
      type: "tool_result", name: tc.name, ok: false,
      preview: label + " · " + text,
      meta: { kind: "error", error: text },
    });
    const uiTurn = { turnIndex: this.activeTurnIndex };
    if (this.jsonMode) {
      this.history.push({
        role: "user", content: this.jsonResultText(tc.name, tc.args, text),
        ...uiTurn, toolResult: true, toolName: tc.name, toolArgs: tc.args,
      });
    } else {
      this.history.push({ role: "tool", content: text, tool_call_id: tc.id, ...uiTurn });
    }
    this.persistSoon();
  }
  /**
   * JSON 协议模式的工具结果：普通 user 消息里带上「这次调用用的参数」。
   * 模型看不到自己的调用记录时，容易以为没执行而反复重调；带上参数后调用与结果始终成对可见。
   */
  private jsonResultText(name: string, args: string, text: string): string {
    let a = String(args || "").trim();
    if (a.length > 600) a = a.slice(0, 600) + "…";
    const head = a && a !== "{}" ? `参数：${a}\n` : "";
    return `[工具 ${name} 返回]\n${head}${String(text).slice(0, 12000)}`;
  }
  /** 退出/切换前强制落盘 */
  flushPersist(): void {
    // 退出时正在流式输出：把已产出的半截内容先写入历史，避免重启后丢失
    if (this.running && this.streamText.trim()) {
      const partial = this.partialForUi();
      if (partial) {
        this.history.push({
          role: "assistant", content: partial, interrupted: true,
          turnIndex: this.activeTurnIndex >= 0 ? this.activeTurnIndex : this.nextTurnIndex(),
          ...(this.streamReason ? { reasoning: this.streamReason } : {}),
        });
      }
      this.streamText = "";
      this.streamReason = "";
    }
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; }
    this.persist();
  }
  /**
   * 单次工具执行：带上取消信号与超时看门狗。
   * 对齐 harness：取消要能传进工具（pwsh 会被真正 kill），长任务不能无限挂着。
   */
  private async execToolWithTimeout(name: string, args: any): Promise<string> {
    const ctrl = new AbortController();
    const turnSignal = this.aborter?.signal;
    const onAbort = () => { try { ctrl.abort(); } catch { /* 忽略 */ } };
    if (turnSignal) {
      if (turnSignal.aborted) ctrl.abort();
      else turnSignal.addEventListener("abort", onAbort, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { ctrl.abort(); } catch { /* 忽略 */ }
    }, TOOL_TIMEOUT_MS);
    try {
      const p = executeTool(this, name, args, ctrl.signal);
      p.catch(() => { /* 超时/停止后原任务可能仍在收尾，吞掉异常避免未处理拒绝 */ });
      const interrupt = new Promise<string>((_, reject) => {
        ctrl.signal.addEventListener("abort", () => {
          reject(new Error(timedOut
            ? "工具执行超时（10 分钟），已中止等待；长任务请改用 background 模式"
            : "用户已停止任务"));
        }, { once: true });
      });
      return await Promise.race([p, interrupt]);
    } finally {
      clearTimeout(timer);
      turnSignal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 只读工具预取：同一批里的只读调用并发执行（最多 4 路），结果仍按模型给出的顺序回填。
   * 对齐 harness 的并行工具执行 + 有序结果（barrier）语义。
   */
  private prefetchReadonly(calls: ToolCall[], truncated: boolean): Map<number, Promise<string>> {
    const out = new Map<number, Promise<string>>();
    if (truncated || calls.length < 2) return out;
    const SAFE = new Set(["read", "glob", "grep", "web_fetch", "web_search", "read_image", "skill", "job_list", "job_output"]);
    // 「无副作用」判定：skill 只有 load/list 安全，save 会写盘；present 会登记交付物，都必须按顺序执行
    const safeCall = (tc: ToolCall): boolean =>
      SAFE.has(tc.name) && !(tc.name === "skill" && /"action"\s*:\s*"save"/.test(String(tc.args || "")));
    // 整批都是无副作用工具才并行：批里一旦有写文件/跑命令，先并行的读可能读到旧内容
    if (!calls.every(safeCall)) return out;
    const idx: number[] = [];
    calls.forEach((tc, i) => {
      if (!safeCall(tc)) return;
      try {
        const a = JSON.parse(tc.args || "{}");
        if (!a || typeof a !== "object" || Array.isArray(a)) return;
        idx.push(i);
      } catch { /* 参数非法交给主循环回报错误 */ }
    });
    if (idx.length < 2) return out;
    // 并发闸门：统一登记所有 promise（同步登记，避免主循环拿不到而重复执行），
    // 真正在跑的最多 4 个。
    const MAX = 4;
    let active = 0;
    const waiters: (() => void)[] = [];
    const acquire = (): Promise<void> => new Promise((resolve) => {
      if (active < MAX) { active++; resolve(); return; }
      waiters.push(() => { active++; resolve(); });
    });
    const release = (): void => {
      active--;
      const next = waiters.shift();
      if (next) next();
    };
    for (const i of idx) {
      const tc = calls[i];
      let args: any;
      try { args = JSON.parse(tc.args || "{}"); } catch { continue; }
      const p = (async (): Promise<string> => {
        await acquire();
        try {
          if (this.stopFlag) throw new Error("用户已停止任务");
          return await this.execToolWithTimeout(tc.name, args);
        } finally {
          release();
        }
      })();
      p.catch(() => { /* 结果由主循环统一处理 */ });
      out.set(i, p);
    }
    return out;
  }

  /** 工具上下文注入：对齐 harness 的 additionalContexts，下一步开始前并入输入 */
  addContext(text: string): void {
    const s = String(text || "").trim();
    if (s) this.pendingContexts.push(s);
  }

  /** 空闲时才自动压缩：避免和正在跑的回合 / 维护任务并发改历史 */
  private ensureLimitIdle(): void {
    if (this.running || this.maintenance || this.compacting) return;
    void this.ensureLimit();
  }

  /**
   * 会话尾部修复（对齐 harness session/repair）：
   * 崩溃/强退后 assistant 的 tool_calls 可能没有结果。加载会话时补一条「结果未知」的工具结果，
   * 位置紧跟对应调用，既保证协议配对，也让模型知道「有副作用的操作可能已执行」，避免无脑重跑。
   */
  private repairHistory(): void {
    // 先清掉模型抄进正文的工具原文，再修工具配对（旧会话也能显示干净）
    this.cleanHistoryEcho();
    const hist = this.history;
    const has = (id: string) => hist.some((m) => m.role === "tool" && String(m.tool_call_id || "") === id);
    let changed = false;
    for (let i = 0; i < hist.length; i++) {
      const m = hist[i];
      if (m.role !== "assistant" || !m.tool_calls?.length) continue;
      const missing = m.tool_calls.filter((tc) => !has(String(tc.id)));
      if (!missing.length) continue;
      const isJson = this.jsonMode;
      const add: ChatMsg[] = missing.map((tc) => {
        const text = `工具调用 ${tc.function?.name || "tool"} 在被中断或应用退出前没有记录到结果，结果未知。` +
          "若该操作可能有副作用（写文件、执行命令、改动文档），请先核实实际状态再决定是否重试；只读或幂等操作可以直接重试。";
        // JSON 协议模式下发出去的是 user 角色（模型不接受孤立 tool 消息），两种模式都要让模型真的看到这条
        return isJson
          ? {
              role: "user", content: text, turnIndex: m.turnIndex ?? 0,
              toolResult: true, toolName: tc.function?.name || "tool", toolArgs: tc.function?.arguments || "{}",
            }
          : { role: "tool", tool_call_id: tc.id, content: text, turnIndex: m.turnIndex ?? 0 };
      });
      hist.splice(i + 1, 0, ...add);
      i += add.length;
      changed = true;
    }
    if (changed) this.persistSoon();
  }

  /** 清理历史里已有的「工具原文回声」和「泄漏的工具协议 JSON」（旧版本落盘的脏数据，加载时顺手修掉） */
  private cleanHistoryEcho(): void {
    let changed = false;
    // 需要整条丢弃的脏消息：空的助手壳、模型自造的「系统消息」
    const drop: ChatMsg[] = [];
    for (const m of this.history) {
      // 模型把「[系统消息] …」写进正文/用户位：不是对话内容，加载时清掉
      if (m.role !== "assistant") {
        if (typeof m.content === "string" && /^\s*\[\s*系统(消息|提示)?\s*\]/.test(m.content)) drop.push(m);
        continue;
      }
      if (typeof m.content !== "string") {
        // content 为 null 且没有工具调用/思考：纯空壳，留着会让上游 400、回放只剩一段空白
        if (!m.tool_calls?.length && !m.reasoning) drop.push(m);
        continue;
      }
      let c = this.dropFakeSystemLines(this.stripToolEcho(m.content));
      // 旧版本没识别出来的裸 JSON 调用：从会话里清掉，不让用户重开时看到一屏 JSON
      if (/"arguments"\s*:|"args"\s*:/.test(c)) {
        const bare = extractBareToolCalls(c, { n: 0 });
        if (bare.found) c = bare.cleaned;
      }
      // 旧版本把裸 TOOL{...} / 工具名{...} / @@TOOL{...} / 伪 XML / json 代码块协议落进了正文
      if (/@@TOOL|\bTOOL\s*\{|<\/?tool_?[a-z]/i.test(c) || /```json/i.test(c) || new RegExp("(^|\\n)[ \\t]*(?:" + TOOL_NAME_ALT + ")[ \\t]*(?=\\{)").test(c)) {
        c = stripToolMarkers(c, true);
      }
      // 旧会话里调用被抽走后留下的空壳（``` [ , , ] ```）：清掉，别每次打开都看到一坨
      if (/```[^\n`]*\r?\n[ \t]*\[[ \t,\r\n]*\][ \t]*\r?\n?```/.test(c) || /^[ \t]*[\[\]{},，]+[ \t]*$/m.test(c)) {
        c = cleanCallShells(c);
      }
      if (c !== m.content) { m.content = c; changed = true; }
      if (!c.trim() && !m.tool_calls?.length && !m.reasoning) drop.push(m);
    }
    if (drop.length) {
      for (const m of drop) {
        const i = this.history.indexOf(m);
        if (i >= 0) this.history.splice(i, 1);
      }
      changed = true;
    }
    if (changed) this.persistSoon();
  }

  /** 一级压缩：把较早的工具结果剪短（保留头尾），结构不变，不会破坏 tool 配对 */
  private pruneToolResults(): void {
    const keepTail = 12, head = 300, tail = 200, min = 1200;
    let changed = false;
    const upto = Math.max(0, this.history.length - keepTail);
    for (let i = 0; i < upto; i++) {
      const m = this.history[i];
      const isToolText = m.role === "tool" || (m.role === "user" && m.toolResult);
      if (!isToolText || typeof m.content !== "string" || m.content.length <= min) continue;
      const cut = m.content.length - head - tail;
      if (cut <= 0) continue;
      m.content = m.content.slice(0, head) +
        `\n…[工具结果已剪枝：省略 ${cut} 字符；确需原文请重新调用工具]…\n` +
        m.content.slice(-tail);
      changed = true;
    }
    if (changed) { this.persistSoon(); this.emit({ type: "context_pruned" }); }
  }

  /** 二级压缩：旧图片外置为文字占位，避免每一步都重复计费 */
  private offloadOldImages(): void {
    const keepTail = 8;
    let changed = false;
    const upto = Math.max(0, this.history.length - keepTail);
    for (let i = 0; i < upto; i++) {
      const m = this.history[i];
      if (!Array.isArray(m.content)) continue;
      let hit = false;
      const parts = (m.content as any[]).map((p) => {
        if (p && p.type === "text") return p;
        hit = true;
        return { type: "text", text: "[图片已省略：为节省上下文，较早的图片不再随请求发送]" };
      });
      if (!hit) continue;
      m.content = parts as any;
      changed = true;
    }
    if (changed) { this.persistSoon(); this.emit({ type: "context_pruned" }); }
  }

  /** 工具集变化通知：对齐 harness，工具增删时直接告诉模型，而不是让它撞「工具不存在」 */
  private syncToolNotice(): void {
    const names = toolsView(this.effectiveConfig()).filter((t) => t.enabled).map((t) => String(t.name)).sort();
    const sig = names.join(",");
    if (!this.lastToolSig) { this.lastToolSig = sig; return; }
    if (sig === this.lastToolSig) return;
    const prev = new Set(this.lastToolSig.split(",").filter(Boolean));
    const next = new Set(names);
    const added = names.filter((n) => !prev.has(n));
    const removed = [...prev].filter((n) => !next.has(n));
    this.lastToolSig = sig;
    if (!added.length && !removed.length) return;
    this.history.push({
      role: "user", hidden: true, turnIndex: this.activeTurnIndex,
      content: "【系统提醒】可用工具已变更：" +
        [added.length ? "新增 " + added.join("、") : "", removed.length ? "移除 " + removed.join("、") : ""]
          .filter(Boolean).join("；") +
        "。请只使用当前可用工具继续。",
    });
    this.persistSoon();
  }

  /**
   * 回合收尾检查点（对齐 harness 的 turn-stopping）：
   * 返回 null 表示可以正常收尾；返回提醒文本表示应在同一回合内继续。
   */
  private stopCheckpoint(displayContent: string): string | null {
    const text = String(displayContent || "").trim();
    // 只看「正在做」或「本轮自己刚建的待办」：历史遗留下来没勾掉的 todo 不应该让后续问答每轮都被逼着干活
    const pendingTodo = this.tasks.some((t) => t && t.status === "doing")
      || (this.todoTouched && this.tasks.some((t) => t && t.status === "todo"));
    const tail80 = text.slice(-80);
    // 收尾标志只看结尾；带代码块 / 长正文视为实质回答，不逼着调工具（避免把答疑误判成「只说不做」）
    const completionish = /(已完成|已全部完成|全部完成|任务完成|完成了|无法继续|无法完成|做不到|需要你|请你|请确认|是否|要不要|需要我)/.test(tail80) ||
      /```/.test(text) || text.length > 600;
    // 明确在向用户提问 / 等用户决定：属于正常收尾，不催
    if (text && /[？?]\s*$/.test(text) && !pendingTodo) return null;
    if (!text) return "【系统提醒】你刚才没有返回任何内容。请继续执行任务，或直接给出最终结果。";
    if (!completionish && looksLikePlan(text)) {
      return "【系统强制指令】你刚才只说明了接下来要做什么，但没有调用任何工具。请立刻调用工具开始执行；" +
        "如果任务确实已经完成，请直接给出结果，不要复述计划。";
    }
    // 核心门禁（对齐 harness：回合不能在没有实际动作时结束）：用户在派活，而本轮一个工具都没调用
    if (this.turnNeedsAction && this.toolCountThisTurn === 0 && !completionish) {
      return "【系统强制指令】本轮你还没有执行任何工具，只输出了文字。用户是在让你干活：" +
        "请立刻调用合适的工具开始执行；如果确实无法执行，请明确说明原因。";
    }
    if (pendingTodo && text.length < 160 && !completionish) {
      return "【系统强制指令】待办里还有未完成项。请继续调用工具把它们做完；确实无法继续时再说明原因。";
    }
    return null;
  }

  /** 超过设置里的缓存上限时，清理最久远的会话（保留当前会话） */
  pruneCache(): void {
    const limit = Number(this.ctx.getConfig().cacheLimitMB) || 0;
    if (!limit) return;
    // 节流：persist 频繁触发时会反复扫描所有会话文件，60 秒内只做一次
    if (Date.now() - this.lastPruneAt < 60_000) return;
    this.lastPruneAt = Date.now();
    const removed = enforceCacheLimit(this.baseDir, limit, this.draft ? [] : [this.sessionId]);
    if (!removed.length) return;
    this.ctx.emit({ type: "cache_pruned", sessions: listSessions(this.baseDir), removed });
  }

  private historyView(list: ChatMsg[] = this.history): any[] {
    const hist: any[] = [];
    const askIds = new Set<string>();
    // 全量回放：不再截断条数与工具结果长度，保证重启后所有对话细节都能看到。
    // 关键：turnIndex / tool_call_id / toolResult 等界面字段必须完整透传，
    // 否则重启后回合归属丢失，工具返回会被当成用户消息拆成独立气泡。
    for (const m of list) {
      if (m.role === "user") {
        hist.push({
          role: "user",
          content: contentToText(m.content),
          ...(m.turnIndex === undefined ? {} : { turnIndex: m.turnIndex }),
          // 系统内部注入（催促/续写提醒）不显示成用户发言
          ...(m.hidden ? { hidden: true } : {}),
          ...(m.toolResult ? {
            toolResult: true,
            toolName: String(m.toolName || ""),
            toolArgs: String(m.toolArgs || "{}"),
          } : {}),
          ...(m.attachments?.length ? { attachments: m.attachments } : {}),
        });
      } else if (m.role === "assistant") {
        const calls = (m.tool_calls || []).filter((t) => {
          if (t.function.name === "ask_user_question") { askIds.add(t.id); return false; }
          return true;
        });
        const text = contentToText(m.content);
        if (!text && !calls.length && !m.reasoning) continue;
        hist.push({
          role: "assistant", content: text,
          ...(m.turnIndex === undefined ? {} : { turnIndex: m.turnIndex }),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(m.uiOnly ? { uiOnly: true } : {}),
          tool_calls: calls.map((t) => ({ id: String(t.id), name: t.function.name, args: t.function.arguments })),
        });
      } else if (m.role === "tool") {
        // ask_user 的回答已由提问步骤卡片展示，避免历史里重复出现
        if (m.tool_call_id && askIds.has(m.tool_call_id)) continue;
        hist.push({
          role: "tool",
          content: contentToText(m.content),
          ...(m.turnIndex === undefined ? {} : { turnIndex: m.turnIndex }),
          ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}),
        });
      }
    }
    return hist;
  }

  /** 压缩留档 + 当前历史：按时间顺序拼出完整可显示的对话 */
  private fullHistoryView(): any[] {
    return [...this.historyView(this.sessionData.archive || []), ...this.historyView()];
  }


  emitSession(): void {
    this.emit({
      type: "session_changed",
      sessionId: this.draft ? "" : this.sessionId,
      running: this.running, // 目标会话任务是否在跑（运行中切回时渲染层据此恢复计时与停止按钮）
      activeTurnIndex: this.activeTurnIndex, // 正在跑的回合号：运行中切回时渲染层接着这个回合收流式内容
      sessions: listSessions(this.baseDir),
      history: this.fullHistoryView(),
      tasks: this.tasks,
      artifacts: this.artifacts,
      steps: this.sessionData.steps || [],
      events: this.sessionData.events || [],
      usageByTurn: this.sessionData.usageByTurn || {},
      elapsedByTurn: this.sessionData.elapsedByTurn || {},
      queue: this.queue.map((q) => q.text),
      model: this.sessionData.model,
      currentRoute: (() => {
        const c = this.ctx.library.currentRoute(this.effectiveConfig());
        return c ? { id: c.model.id, route: c.routeIdx } : null;
      })(),
    });
  }

  listSessionsView(): SessionMeta[] { return listSessions(this.baseDir); }

  newSession(): void {
    // 切换前先冲刷 400ms 防抖写盘，否则上一会话最后几条消息可能永远丢在内存里
    this.flushPersist();
    this.sessionData = createDraftSession();
    this.draft = true;
    this.limitKey = "";
    this.restoreQueue();
    this.ensureLimitIdle();
    this.emit({ type: "session_cleared" });
    this.emitSession();
  }

  switchSession(id: string): boolean {
    if (this.running) return false;
    // 先把当前会话的防抖数据落盘，再换 sessionData，避免改动写到另一个会话文件里
    this.flushPersist();
    const data = loadSession(this.baseDir, String(id || ""));
    if (!data) return false;
    this.sessionData = data;
    this.draft = false;
    this.calib = 0;
    this.limitKey = "";
    // 会话绑定工作目录：切换会话自动切到该会话的目录（旧会话无记录则保持当前目录）
    const wd = String((data.meta as any).workdir || "").trim();
    if (wd) {
      const cfg = this.ctx.getConfig();
      if (cfg.workdir !== wd) {
        cfg.workdir = wd;
        this.ctx.emit({ type: "workdir_changed", workdir: wd });
      }
    }
    this.restoreQueue();
    this.repairHistory();
    this.ensureLimitIdle();
    this.emitSession();
    return true;
  }

  renameSession(id: string, title: string): void {
    renameSession(this.baseDir, String(id || ""), String(title || ""));
    this.emitSession();
  }

  deleteSession(id: string): boolean {
    const sid = String(id || "");
    if (this.running && sid === this.sessionId) return false;
    deleteSession(this.baseDir, sid);
    if (sid === this.sessionId) {
      // 连带终止这个会话的后台任务：否则任务完成通知会把已删除的会话又「复活」成一个新对话
      try {
        for (const t of this.bg.list()) if (t.status === "running") this.bg.kill(t.id);
      } catch { /* 忽略 */ }
      // 删掉当前会话后回到一张新草稿：不要自动接管别的会话——那个会话可能正被另一个 Agent
      // 跑着任务，两个实例同时写同一个会话文件会造成对话分裂
      this.sessionData = createDraftSession("新对话", effectiveWorkdir(this.ctx.getConfig()));
      this.draft = true;
      this.restoreQueue();
      this.repairHistory();
      // 换了会话：上下文校准与上限缓存都必须重置，否则用量百分比会沿用上一个模型的数值
      this.calib = 0;
      this.limitKey = "";
      this.ensureLimitIdle();
    }
    this.emitSession();
    return true;
  }

  stop(opts: { keepQueue?: boolean } = {}): void {
    // 没有任务在跑时点了停止：不要留下 stopFlag，否则之后后台任务完成通知会被挡在队列里
    if (!this.running) {
      this.stopFlag = false;
      return;
    }
    this.stopFlag = true;
    // 对齐 harness 的 keepInbox：选择保留时把未消费的插话退回挂起队列，而不是直接丢弃
    if (opts.keepQueue) {
      for (const m of this.pendingInterject.splice(0)) this.queue.push({ text: m });
    } else {
      this.pendingInterject = [];
      this.queue = [];
    }
    this.saveQueue();
    this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
    // 停止时解除正在等待的提问/确认，避免工具永久挂起
    if (this.pendingAnswer) {
      const p = this.pendingAnswer;
      this.pendingAnswer = null;
      clearTimeout(p.timer);
      p.resolve({ timeout: true, canceled: true });
    }
    try { this.aborter?.abort(); } catch { /* 忽略 */ }
  }

  /** 运行中收到普通消息：挂起，当前任务结束后自动发送 */
  enqueue(text: string, attachments?: AttachmentInput[]): { ok: boolean; queued: number } {
    this.queue.push({ text, attachments });
    this.saveQueue();
    this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
    return { ok: true, queued: this.queue.length };
  }

  /** 挂起队列落盘：重启或切换会话后仍在 */
  private saveQueue(): void {
    this.sessionData.queue = this.queue.map((q) => ({
      text: q.text,
      ...(q.attachments?.length ? { attachments: q.attachments } : {}),
    }));
    // 未消费的插话也要落盘：重启后仍能在下一步并入，不能只活在内存里
    this.sessionData.interjects = this.pendingInterject.slice();
    this.persistSoon();
  }

  /** 切换会话时恢复该会话自己的挂起队列 */
  private restoreQueue(): void {
    this.queue = (this.sessionData.queue || []).map((q) => ({
      text: String(q.text || ""),
      ...(q.attachments?.length ? { attachments: q.attachments } : {}),
    }));
    this.pendingInterject = (this.sessionData.interjects || []).map((s) => String(s || "")).filter(Boolean);
    this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
  }

  /** 运行中“插话”：不打断当前任务，模型在下一步开始前看到这条引导 */
  interject(text: string): boolean {
    if (!this.running) return false;
    this.pendingInterject.push(text);
    this.saveQueue();
    this.emit({ type: "interject", text });
    return true;
  }

  /** 从挂起队列移除一条（挂起 chip 上的删除/编辑/插话都会用到） */
  removeQueueItem(i: number): boolean {
    const idx = Math.floor(Number(i));
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.queue.length) return false;
    this.queue.splice(idx, 1);
    this.saveQueue();
    this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
    return true;
  }

  /** 挂起队列拖动排序：把 from 位置的条目移到 to 位置 */
  reorderQueue(from: number, to: number): boolean {
    const f = Math.floor(Number(from));
    const t = Math.floor(Number(to));
    if (!Number.isInteger(f) || !Number.isInteger(t)) return false;
    if (f < 0 || f >= this.queue.length || t < 0 || t >= this.queue.length || f === t) return false;
    const [item] = this.queue.splice(f, 1);
    this.queue.splice(t, 0, item);
    this.saveQueue();
    this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
    return true;
  }

  /** 当前任务结束后，自动取出挂起的下一条消息开始新一轮 */
  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      if (this.queue.length === 0) return;
      // 若期间已手动开始新一轮 / 正在维护（记忆提炼），稍后再尝试，保证挂起消息不丢且不并发
      if (this.running || this.maintenance) { setTimeout(() => this.scheduleDrain(), 500); return; }
      const next = this.queue.shift()!;
      this.saveQueue();
      this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
      this.run(next.text, next.attachments).catch((e: any) =>
        this.emit({ type: "run_error", msg: e?.message || String(e) }));
    });
  }

  // ---------- 系统提示 ----------
  private systemPrompt(): string {
    const skills = mem.listSkills(this.workdir);
    // 对齐 harness 的可用技能目录：每步把「名称 + 一句话说明」全量给模型，
    // 正文仍按需 skill(action="load") 加载（渐进加载，不把全文塞进上下文）。
    const skillsText = skills.length
      ? `共 ${skills.length} 个技能（以下是目录，正文按需加载）：\n`
        + skills.map((s: any) => `- ${s.name}${s.category ? ` [${s.category}]` : ""}：`
          + String(s.desc || "").replace(/\s+/g, " ").slice(0, 90)).join("\n")
        + "\n任务与某个技能匹配时，先 skill(action=\"load\", name=\"技能名\") 读完整步骤再动手；"
        + "做完发现可复用的流程，用 skill(action=\"save\", name=..., content=...) 存下来。"
      : "（暂无技能）";
    const lmLines = mem.readLong(this.workdir).split(/\r?\n/).filter((l) => l.trim());
    const longTail = lmLines.slice(-6).join("\n").slice(-800) || "（暂无）";
    const dailyLines = mem.readToday(this.workdir).split(/\r?\n/).filter((l) => l.trim()).length;
    const dailyText = dailyLines
      ? `今日已记录 ${dailyLines} 行（已按需摘要展示，查询更多可用 read 读取 ${mem.dailyPath(this.workdir)}）。`
      : "（暂无）";
    const access = this.ctx.getConfig().accessMode || "full";
    const accessText = access === "readonly"
      ? "只读模式：禁止写入文件与执行命令，只能读取文件、搜索与加载技能。"
      : access === "workspace"
        ? "仅工作区模式：工作目录内的读写直接放行；工作目录之外的读取/写入/修改/删除会先向用户逐次确认，用户点了「允许」才能继续——不要因为路径在目录外就放弃，直接调用工具，等用户放行即可。"
        : "完全访问：越界写入与危险命令会先向用户弹窗确认，越界读取直接放行。";
    return SYS_TEMPLATE
      .replace("{workdir}", this.workdir)
      .replace("{access}", accessText)
      .replace("{tasks}", this.tasks.length
        ? this.tasks.map((t) => `- [${t.status}] ${t.title}`).join("\n") : "（空）")
      .replace("{long_mem}", longTail)
      .replace("{daily_mem}", dailyText)
      .replace("{skills}", skillsText)
      .replace("{extra}", this.ctx.getConfig().extraSystem?.trim() || "（无）")
      + (this.jsonMode ? JSON_PROTOCOL.replace("{tools}", toolsTextPrompt(this.ctx.getConfig())) : "");
  }

  // ---------- 上下文上限与用量 ----------
  /** 解析当前模型上限（模型自带上限 → 供应商探测 → 兜底），结果变化推给 UI */
  async ensureLimit(): Promise<LimitInfo> {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    if (!cur) return this.limitInfo;
    const key = cur.model.id + "|" + cur.routeIdx + "|" + cur.route.model;
    if (key === this.limitKey) return this.limitInfo;
    this.limitKey = key;
    if (cur.model.cloud) {
      // 云端模型：上下文上限由服务端随模型列表下发；下发了就照用，
      // 没下发时先按模型适配档位（Kimi/Grok 256K、Gemini 1M 等），最后才用通用兜底，
      // 避免把 1M 的模型按 128K 提前压缩。
      const prof = this.currentProfile();
      const known = cur.model.contextLength || prof.ctx || 0;
      this.limitInfo = {
        max: known || guessContext(cur.model.cloudId || cur.model.name),
        source: "json",
        label: cur.model.contextLength ? "云端模型下发" : (prof.ctx ? "模型适配档位" : "云端未下发·本地兜底"),
      };
      this.emit({ type: "context_update", context: this.contextView() });
      return this.limitInfo;
    }
    this.limitInfo = await resolveLimit(cur.route, cur.model.contextLength);
    // 供应商探测失败（本地兜底）时，用模型适配档位覆盖：自定义线路常常不回报上下文
    if (this.limitInfo.source === "fallback") {
      const prof = this.currentProfile();
      if (prof.ctx) this.limitInfo = { max: prof.ctx, source: "json", label: "模型适配档位" };
    }
    this.emit({ type: "context_update", context: this.contextView() });
    return this.limitInfo;
  }

  /** 分项真实 token 统计：系统提示词 / 工具 / 对话消息 / 技能 / 记忆 */
  contextView(): any {
    const cfg = this.effectiveConfig();
    const skills = mem.listSkills(this.workdir);
    const sysBase = SYS_TEMPLATE
      .replace("{workdir}", this.workdir)
      .replace("{access}", this.ctx.getConfig().accessMode || "full")
      .replace("{tasks}", this.tasks.map((t) => t.status + " " + t.title).join("\n"))
      .replace("{long_mem}", "")
      .replace("{daily_mem}", "")
      .replace("{skills}", "")
      .replace("{extra}", cfg.extraSystem || "");
    // 工具 token 必须按「实际会发出去的那份」算：小上下文线路用的是精简/核心集，
    // 否则用量条会把 3.5K 的完整 schema 算进去，看着像马上要爆上下文。
    const prof = this.currentProfile();
    const toolsForView = (() => {
      let list = TOOL_SCHEMAS.filter((s) => !isToolDisabled(cfg, s.function.name));
      if (prof.tools === "core") list = coreToolSchemas(list);
      if (prof.tools !== "full") list = compactToolSchemas(list);
      return list;
    })();
    const toolText = this.jsonMode ? toolsTextPrompt(cfg) : JSON.stringify(toolsForView);
    const cats = Array.from(new Set(skills.map((s) => s.category)));
    const longMem = mem.readLong(this.workdir).split(/\r?\n/).filter((l) => l.trim()).slice(-6).join("\n").slice(-800);
    const dailyLines = mem.readToday(this.workdir).split(/\r?\n/).filter((l) => l.trim()).length;
    const dailyMem = dailyLines ? `今日已记录 ${dailyLines} 行` : "";
    const skillText = `共 ${skills.length} 个技能，覆盖分类：${cats.join(" / ")}`;
    // 图片以 base64 存在消息里，直接用 JSON.stringify 会把占用算成几十万 token；
    // 这里只按可见文本估算，每张图片按固定额度计。
    const historyText = this.history
      .filter((m) => !m.uiOnly)
      .map((m) => contentToText(m.content) + (m.tool_calls?.length ? JSON.stringify(m.tool_calls) : ""))
      .join("\n");
    const imageCount = this.history
      .filter((m) => !m.uiOnly)
      .reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p.type !== "text").length : 0), 0);
    const parts = [
      { key: "system", tokens: estimateTokens(sysBase) },
      { key: "tools", tokens: estimateTokens(toolText) },
      { key: "history", tokens: estimateTokens(historyText) + imageCount * 800 },
      { key: "skills", tokens: estimateTokens(skillText) },
      { key: "memory", tokens: estimateTokens(longMem + "\n" + dailyMem) },
    ];
    const rawUsed = parts.reduce((n, p) => n + p.tokens, 0);
    // 已被真实 prompt_tokens 校准过时，总量按校准系数放大；分项比例保持原估算占比
    const used = this.calib > 0 ? Math.round(rawUsed * this.calib) : rawUsed;
    const max = this.limitInfo.max || 128000;
    return {
      used, max, pct: Math.min(100, used / max * 100),
      usedText: fmtK(used), maxText: fmtK(max),
      estimated: this.calib <= 0,
      parts: parts.map((p) => ({ ...p, pct: used ? p.tokens / used * 100 : 0 })),
      limitSource: this.limitInfo.source, limitLabel: this.limitInfo.label,
      model: this.ctx.library.currentRoute(cfg)?.model.name || "",
      ratioToLimit: used / max,
    };
  }

  /** 手动一键压缩（无阈值判断） */
  async compactNow(): Promise<void> {
    await this.compress(true);
  }

  // ---------- 上下文压缩 ----------
  private async maybeCompact(): Promise<void> {
    if (this.compacting || this.history.length < 4) return;
    const sizeOf = (): number => this.history.reduce(
      (n, m) => n + contentToText(m.content).length + JSON.stringify(m.tool_calls || "").length, 0);
    // 只统计一次上下文：contextView 会读磁盘（技能目录/记忆文件），每步多次调用会拖慢流式响应
    const size = sizeOf();
    const cv = this.contextView();
    // 一级：剪枝旧工具结果（不调用模型，最便宜）
    if (cv.ratioToLimit >= 0.6 || size >= 40000) this.pruneToolResults();
    // 二级：旧图片外置成文字占位
    if (cv.ratioToLimit >= 0.75 || size >= 50000) this.offloadOldImages();
    // 三级：整段摘要压缩
    if (cv.ratioToLimit < 0.9 && size < 60000) return;
    await this.compress(false);
  }

  private async compress(manual: boolean): Promise<void> {
    // 半截回答不参与摘要，也不影响"最近消息"保留数量
    const keep = 16;
    const usableAll = this.history.filter((m) => !m.uiOnly);
    // 能真正丢掉的消息数：不够就别开工。以前这里先画「正在压缩上下文…」再发现没什么可压，
    // 结果界面上留下一条「上下文压缩完成」，而历史一个字都没变 —— 就是「提示已压缩但实际没压缩」。
    if (this.compacting || this.history.length < 4 || usableAll.length <= keep + 1) {
      // 自动路径完全静默：没画过「正在压缩」就不需要回报跳过，免得每步一次空事件
      if (manual) {
        this.emit({ type: "compact_skip", manual, reason: this.compacting ? "busy" : "short" });
        this.emit({ type: "status", key: "compactNoop" });
      }
      return;
    }
    // 回合执行中不能压缩：会截断正在配对的 tool_calls → tool 结果，界面会出现对话分裂
    if (manual && this.running) {
      this.emit({ type: "status", key: "compactBusy" });
      return;
    }
    this.compacting = true;
    this.calib = 0;
    // 通知前端：对话中插入“正在压缩上下文…”分割线
    this.emit({ type: "compact_start", manual });
    try {
    const usable = usableAll;
    const old = usable.slice(0, -keep);
    // 用户原始要求逐条留存，避免摘要转述后丢失约束
    const seen = new Set<string>();
    const requirements: string[] = [];
    for (const m of usable) {
      // 只收用户真正说的话：系统催促、工具返回、后台任务通知、插话都不是「用户要求」
      if (m.role !== "user" || m.hidden || m.toolResult) continue;
      const s = contentToText(m.content).trim();
      if (!s || s.startsWith("[历史对话摘要]") || s.startsWith("[后台任务完成]")) continue;
      if (s.startsWith("【用户插话") || s.startsWith("【系统")) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      requirements.push(s.length > 300 ? s.slice(0, 300) + "…" : s);
    }
    // 早期要求（往往是最关键的约束）和最近要求都要保留，不能只留最后几条
    let keepReqs = requirements;
    if (requirements.length > 16) {
      keepReqs = [
        ...requirements.slice(0, 8),
        `（中间省略 ${requirements.length - 16} 条用户消息）`,
        ...requirements.slice(-8),
      ];
    }
    if (old.length < 2) {
      this.emit({ type: "compact_skip", manual, reason: "short" });
      return;
    }
    const transcript = old
      .map((m) => `【${m.role}】${String(contentToText(m.content) || JSON.stringify(m.tool_calls || "")).slice(0, 800)}`)
      .join("\n");
    // 本地降级摘要：保留开头（最早的约束）与结尾（当前进展），避免只截末尾丢要求
    let summary = transcript.length > 4000
      ? transcript.slice(0, 2000) + "\n……（中间内容省略）……\n" + transcript.slice(-2000)
      : transcript;
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    if (cur) {
      try {
        summary = await this.auxText([{
          role: "user",
          content: "把下面的人机协作对话压缩成事实清单。必须逐条保留：用户的明确要求、禁止事项、偏好与约定（尽量使用原文）；任务目标；关键结论；文件路径；未完成事项。不要写“用户想要…”这类空泛转述，不要省略用户的原始要求。直接输出清单：\n\n" + transcript,
        }], this.running ? (this.aborter?.signal || new AbortController().signal) : new AbortController().signal) || summary;
      } catch { /* 失败降级本地抽取 */ }
    }
    // 压缩过程中用户点了停止：不要用半成品摘要覆盖完整历史
    if (this.stopFlag) {
      this.emit({ type: "compact_skip", manual, reason: "stopped" });
      return;
    }
    const head = "[历史对话摘要·仅作背景，不是新的用户请求，不要向用户复述]\n" + summary;
    const reqBlock = keepReqs.length
      ? "\n\n[用户此前明确提出的要求（原文保留，后续必须继续遵守）]\n" + keepReqs.map((r) => "- " + r).join("\n")
      : "";
    // 压缩后最容易出的问题是「模型忘了自己有哪些工具」：工具清单和调用方式明确写回摘要板块，
    // 让压缩后的第一条消息就把工具重新点一遍（不是靠模型自己回忆）。
    const toolNames = toolsView(this.effectiveConfig()).filter((t: any) => t.enabled).map((t: any) => t.name);
    const toolBlock = toolNames.length
      ? "\n\n[可用工具（压缩后依然有效，直接调用即可，不要说自己没有工具）]\n" + toolNames.join(" / ") +
        "\n调用方式：" + (this.jsonMode
          ? "正文里输出一对 ```json 代码块，内容是数组：[{\"tool\":\"工具名\",\"args\":{…}}]；一次可以放多个。"
          : "使用函数调用（tool_calls），参数按各工具 schema 填写。")
      : "";
    // 最近消息保留 16 条（含界面用的半截回答），确保当前任务细节不丢
    // 被替换掉的原文先归档到 archive（去掉上一轮的摘要消息，避免摘要套摘要），重启后仍可完整回看
    const dropping = this.history.slice(0, Math.max(0, this.history.length - keep))
      .filter((m) => !(m.role === "user" && contentToText(m.content).startsWith("[历史对话摘要")));
    if (dropping.length) this.sessionData.archive = [...(this.sessionData.archive || []), ...dropping];
    // 摘要也必须带 turnIndex：否则压缩后历史里最大回合号丢失，nextTurnIndex() 会回退到 0，
    // 后续消息的回合号与前轮重复，重启回放时 turn 会错位合并。
    const compactTurn = this.nextTurnIndex();
    // 保留的尾部如果以工具结果开头，说明它的调用已经被摘要带走了：模型会看到一段没有来由的
    // 「[工具 x 返回]」，很容易判成"结果对不上/上下文缺失"，进而重跑或答非所问。整段丢掉。
    let tail = this.history.slice(-keep);
    while (tail.length && (tail[0].role === "tool" || (tail[0] as any).toolResult)) tail = tail.slice(1);
    this.sessionData.history = [
      { role: "user", content: head + reqBlock + toolBlock, turnIndex: compactTurn } as ChatMsg,
      ...tail,
    ];
    this.lastToolSig = "";
    this.persist();
    this.emit({ type: "compacted", manual, applied: true, context: this.contextView() });
    this.addEvent({ kind: "compact", key: "compactDone", turnIndex: compactTurn });
    } finally {
      this.compacting = false;
    }
  }

  // ---------- 辅助短调用（上下文压缩摘要等）：云端走积分通道，本地直连 ----------
  private async auxText(messages: ChatMsg[], signal: AbortSignal): Promise<string> {
    const ordered = this.ctx.library.routeOrder(this.effectiveConfig());
    if (!ordered.length) return "";
    // 辅助调用也要避开正在冷却的死线路，并且最多等 45 秒：摘要/压缩不该把维护卡住几分钟
    const now = Date.now();
    const cur: any = ordered.find((x: any) => (this.routeCooldown.get(this.routeKey(x)) || 0) <= now) || ordered[0];
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch { /* 忽略 */ } }, 45000);
    const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    try {
      if (cur.model.cloud) {
        const r = await this.ctx.cloud.chat({
          modelId: cur.model.cloudId || "",
          route: cur.routeIdx,
          messages,
          signal: sig,
          onDelta: () => {},
          onReasoning: () => {},
        });
        return r.content || "";
      }
      const r = await chatStream({
        route: cur.route,
        messages,
        toolsSchema: null,
        signal: sig,
        onDelta: () => {},
        onReasoning: () => {},
      });
      return r.content || "";
    } catch (e) {
      // 辅助调用超时说明这条线路是死的：标记冷却，后面的正式请求直接走别的线路
      if (timedOut) this.routeCooldown.set(this.routeKey(cur), Date.now() + 5 * 60_000);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- LLM 调用（重试 ×3 + 自动切线 + FC 降级） ----------

  /**
   * 单次输入字符上限预检（服务端按线路下发 max_input_chars）。
   * 只在请求副本上裁，历史一个字都不动；裁剪点永远落在「user 轮次边界」，
   * 所以 assistant.tool_calls 与它的 tool 结果会被整块一起删掉，不会拆散配对导致 400。
   */
  private trimToInputCap(messages: ChatMsg[], cap: number): number {
    const size = (): number => messages.reduce((n, m) =>
      n + contentToText(m.content).length
      + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0)
      + (m.tool_call_id ? String(m.tool_call_id).length : 0), 0);
    const limit = Math.floor(cap * 0.9);
    let removed = 0;
    while (size() > limit && messages.length > 3) {
      let lastUser = -1;
      for (let k = messages.length - 1; k >= 1; k--) if (messages[k].role === "user") { lastUser = k; break; }
      if (lastUser <= 1) break;
      messages.splice(1, lastUser - 1);
      removed += lastUser - 1;
    }
    if (removed) this.emit({ type: "status", key: "inputTrimmed", vars: { n: removed } });
    return removed;
  }

  private async callLLM(system: string): Promise<{ content: string; toolCalls: ToolCall[]; reasoning: string; finishReason: string }> {
    const cfg = this.effectiveConfig();
    const ordered = this.ctx.library.routeOrder(cfg);
    if (!ordered.length) throw new Error("没有可用的模型线路，请在设置里指定模型库 JSON 或添加自定义模型");
    // 线路冷却：某条线路空转/5xx 之后先跳过它，否则每一步都要在死线路上白等一轮
    const now = Date.now();
    const cooled = (x: any) => (this.routeCooldown.get(this.routeKey(x)) || 0) > now;
    const routes = [...ordered.filter((x: any) => !cooled(x)), ...ordered.filter((x: any) => cooled(x))];
    // history 里带了 turnIndex / reasoning / attachments 等界面字段，发给 API 前剔除，避免供应商报错。
    // 对齐 harness 的日志一致性：tool_call 与 tool 结果必须成对，残缺/孤立的一律剔除。
    const raw = this.history.filter((m) => !m.uiOnly);
    const resultIds = new Set(raw.filter((m) => m.role === "tool" && m.tool_call_id).map((m) => String(m.tool_call_id)));
    // 第一遍：只认「既有调用又有结果」的 call id
    const keptCallIds = new Set<string>();
    for (const m of raw) {
      if (m.role === "assistant" && m.tool_calls?.length) {
        for (const tc of m.tool_calls) {
          if (resultIds.has(String(tc.id))) keptCallIds.add(String(tc.id));
        }
      }
    }
    // 第二遍：残缺的 tool_calls 与孤立的 tool 结果都要丢掉，否则请求会被 400 拒绝
    const clean: ChatMsg[] = [];
    for (const m of raw) {
      if (m.role === "assistant" && m.tool_calls?.length) {
        const calls = m.tool_calls.filter((tc) => keptCallIds.has(String(tc.id)));
        const text = contentToText(m.content);
        if (calls.length) {
          clean.push({ role: "assistant", content: m.content, tool_calls: calls });
        } else if (text) {
          clean.push({ role: "assistant", content: m.content });
        }
        continue;
      }
      if (m.role === "tool" && m.tool_call_id && !keptCallIds.has(String(m.tool_call_id))) continue;
      const out: ChatMsg = { role: m.role, content: m.content };
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      clean.push(out);
    }
    const messages: ChatMsg[] = [{ role: "system", content: system }, ...clean];
    let lastErr: any = null;
    let downgraded = false;
    let imgStripped = false;
    /** 上游嫌推理等级参数不合法时，改为强制关闭思考重试一次（MiniMax M3 这类模型只接受 disabled） */
    let effortOverride = "";
    let effortRetried = false;
    /** 当前线路不接受图片时，把图片片段降级成文字占位（只影响本次请求，不动历史） */
    const stripImages = (): void => {
      for (const m of messages) {
        if (!Array.isArray(m.content)) continue;
        (m as any).content = (m.content as any[]).map((p) =>
          p && p.type === "text" ? p : { type: "text", text: "[图片已省略：当前模型不支持看图]" });
      }
    };
    // 按模型适配：
    // 1) 纯文本模型（如 Nemotron、本地量化模型）先在本地摘掉图片，不用白挨一次 400 再重试
    // 2) 单次输入字符上限（服务端按线路下发）先在本地预检，超了从最早的整轮对话开始裁
    const prof = this.currentProfile();
    const hasImagePart = (): boolean =>
      messages.some((m) => Array.isArray(m.content) && (m.content as any[]).some((p) => p && p.type === "image_url"));
    if (!prof.vision && hasImagePart()) {
      imgStripped = true;
      stripImages();
      this.emit({ type: "status", key: "imageStripped" });
    }
    if (prof.maxInChars) this.trimToInputCap(messages, prof.maxInChars);
    this.streamText = "";
    this.streamReason = "";
    // 单次请求「完全没有任何输出」的上限：超时主动中断并换线路/重试（对齐 harness 的空转保护）。
    // 阈值来自设置（默认 180 秒）：本地/云端模型排队 + 长思考时经常几十秒没有任何字节，
    // 60 秒就掐断会把正常请求当卡死，重试的内容还会和上一段拼在一起，看起来就像「对话被截断」。
    const idleSec = Math.max(30, Math.min(1800, Number((cfg as any).idleTimeoutSec) || 180));
    const IDLE_MS = idleSec * 1000;
    // 慢提示在「阈值的三分之一」或 20 秒时给出（最多一次/回合）：既要让用户知道还在等，也不要刷屏
    const SLOW_NOTICE_MS = Math.min(20000, Math.max(8000, Math.floor(IDLE_MS / 3)));

    for (let ri = 0; ri < routes.length; ri++) {
      const r = routes[ri];
      const isCloud = !!r.model.cloud;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (this.stopFlag) throw new Error("已停止");
        // 空转看门狗状态：本次请求超过 IDLE_MS 没有任何增量就主动中断并重试
        let idleHit = false;
        let endWatch: () => void = () => {};
        // 本次尝试要发给模型的工具（原生 function calling）。声明在 try 之外，
        // 好让 catch 里的「上游不认 tools」判定知道这一拍到底有没有带工具。
        let toolsForReq: any[] | null = null;
        /** 本拍实际发出的推理等级：catch 里判定「上游不认这个参数」时要知道当前值（try 内声明拿不到） */
        let effortForReq = "";
        try {
          let reasoning = "";
          const estBefore = this.contextView().used;
          const idleCtrl = new AbortController();
          let lastTick = Date.now();
          const watchdog = setInterval(() => {
            const waited = Date.now() - lastTick;
            // 先给用户一个「还在等」的信号：长时间静默时界面必须有反馈，不能像卡死。
            // 一个回合只提示一次（重试不再重复刷同一行），否则对话里会出现好几条一样的「模型响应较慢」。
            if (!this.slowNoticed && !idleHit && waited >= SLOW_NOTICE_MS) {
              this.slowNoticed = true;
              this.emit({ type: "status", key: "slowModel" });
            }
            if (!idleHit && waited >= IDLE_MS) {
              idleHit = true;
              try { idleCtrl.abort(); } catch { /* 忽略 */ }
            }
          }, 3000);
          endWatch = () => clearInterval(watchdog);
          // 用户停止与空转中断合并成一个信号，便于区分是谁中断的
          const signal = this.aborter
            ? AbortSignal.any([this.aborter.signal, idleCtrl.signal])
            : idleCtrl.signal;
          const touch = () => { lastTick = Date.now(); };
          // 流式标记过滤器：@@TOOL…@@ / <tool_call>…</tool_call> 不上屏（解析用完整正文）
          const showFilter = new StreamToolFilter();
          const onDelta = (t: string) => {
            touch();
            this.streamText += t;
            const visible = showFilter.push(t);
            if (visible) this.emit({ type: "delta", text: visible });
          };
          const onReasoning = (t: string) => { touch(); reasoning += t; this.streamReason += t; this.emit({ type: "think", text: t }); };
          const prof = profileFor({
            cloudId: r.model.cloudId, modelId: r.model.id, name: r.model.name,
            routeModel: r.route?.model, routeMaxInChars: r.route?.maxInputChars ?? null,
          });
          // 模型档位可以强制覆盖推理等级：MiniMax M3 这条线上服务端默认下发 thinking.type=enabled，
          // 而它只接受 adaptive / disabled，会给回 400「invalid thinking.type」—— 强制 off 才是可用状态。
          const effort = String(effortOverride || prof.effortForce || (cfg as any).reasoningEffort || "default");
          effortForReq = effort;
          // 本步骤要发给模型的工具：原生 function calling 通道（本地与云端一致透传）。
          // 每个线路按自己的适配档位决定形态：完整 / 去掉说明文字 / 只给核心工具（小上下文模型）。
          // 每轮重新计算：一旦本次调用判定降级，下一次重试立刻改成文本协议，不会再带着 tools 重发。
          toolsForReq = this.jsonMode ? null : (() => {
            let list = TOOL_SCHEMAS.filter((s) => !isToolDisabled(cfg, s.function.name));
            if (prof.tools === "core") list = coreToolSchemas(list);
            if (prof.tools !== "full") list = compactToolSchemas(list);
            return list;
          })();
          let res: any;
          try {
          res = isCloud
            ? await this.ctx.cloud.chat({
                modelId: r.model.cloudId || "",
                route: r.routeIdx,
                messages,
                effort,
                signal,
                onActivity: touch,
                onDelta,
                onReasoning,
                tools: toolsForReq || undefined,
              })
            : await chatStream({
                route: { ...r.route, effort },
                messages,
                toolsSchema: toolsForReq,
                // 本地直连线路：按模型档位覆盖温度，不支持推理参数的上游（如本地小模型）就不下发
                temperature: prof.temperature,
                sendEffort: prof.effort !== "none",
                signal,
                onActivity: touch,
                onDelta,
                onReasoning,
              });
          } finally { endWatch(); endWatch = () => {}; }
          // 这条线路刚才正常出结果：解除冷却
          this.routeCooldown.delete(this.routeKey(r));
          this.turnUsage.prompt_tokens += res.usage.prompt_tokens;
          this.turnUsage.completion_tokens += res.usage.completion_tokens;
          const tail = showFilter.flush();
          if (tail) this.emit({ type: "delta", text: tail });
          this.emit({ type: "usage", pt: res.usage.prompt_tokens, ct: res.usage.completion_tokens });
          // 用 API 返回的真实 prompt_tokens 校准估算系数，之后上下文用量逼近真实值
          if (estBefore >= 300 && res.usage.prompt_tokens >= 300) {
            const c = res.usage.prompt_tokens / estBefore;
            if (c > 0.3 && c < 3) this.calib = c;
          }

          let toolCalls = res.toolCalls;
          // 文本协议兜底：模型把调用写进正文时解析执行（<tool_call> 常见于部分云端模型自带的调用习惯）
          if (toolCalls.length === 0) {
            const fromBlocks = parseToolCallBlocks(res.content);
            if (fromBlocks.length) toolCalls = fromBlocks;
          }
          // JSON 协议解析不再区分通道：即使走原生调用，模型把调用写成 JSON 文本也照样认，
          // 少一层「通道选错就整轮空转」的可能。
          if (toolCalls.length === 0) {
            const known = new Set(TOOL_SCHEMAS.map((t: any) => t.function.name));
            for (const call of extractJsonToolBlocks(res.content)) {
              // 只接受真实工具名：模型常把参数对象错写成 TOOL{"path":...}，否则会执行出 4 个假工具
              if (!known.has(call.name)) continue;
              toolCalls.push({ id: "json_" + Date.now() + "_" + toolCalls.length, name: call.name, args: call.args });
            }
          }
          // 发过 tools 却一个调用都没回来、正文里也解析不出调用：说明上游把 tools 丢了。
          // 只在「完全空回复」或「模型自己说没有工具」时判定，正常的总结回答不会命中，
          // 判定后记入线路能力表并立刻用文本协议重跑本步，用户不会看到这一拍。
          if (toolsForReq && toolCalls.length === 0 && !downgraded) {
            const plain = String(res.content || "").trim();
            const quiet = !plain && !String(reasoning || "").trim() && res.finishReason !== "length";
            if (quiet || NO_TOOLS_RE.test(plain)) {
              downgraded = true;
              this.resetStreamForRetry();
              // finish_reason=tool_calls 说明上游其实会调用、只是这一拍没解析出来：只在本次会话内改走文本协议，
              // 不写线路表（否则一条本来支持原生调用的线路会被永久判死）。
              if (res.finishReason === "tool_calls") this.modeFC = "json";
              else this.markRouteJson(quiet ? "empty" : "declared");
              continue;
            }
          }
          return { content: res.content, toolCalls, reasoning, finishReason: res.finishReason || "" };
        } catch (e: any) {
          endWatch();
          if (idleHit) {
            const msg = `模型 ${Math.round(IDLE_MS / 1000)} 秒无任何输出，已自动中断并切换线路重试；若仍失败，回复「继续」可从断点重试`;
            lastErr = new Error(msg);
            // 对齐 harness：失败 attempt 不并入正式答案，重试前清空已上屏的半截内容
            this.resetStreamForRetry();
            // 冷却 5 分钟：同一条死线路不要在后续每一步再等一次
            this.routeCooldown.set(this.routeKey(r), Date.now() + 5 * 60_000);
            this.emit({ type: "status", key: "retry", vars: { n: attempt + 1, model: r.model.name, route: r.route.label, msg } });
            // 还有别的线路就立刻换线路：比在同一条卡住的线路上再等一整轮更快救回来
            if (ri < routes.length - 1) break;
            await new Promise((res) => setTimeout(res, 600));
            continue;
          }
          if (this.stopFlag || e?.name === "AbortError") throw new Error("已停止");
          lastErr = e;
          // 积分不足 / 登录失效：换线路或重试都没有意义，直接交给上层提示
          if (e?.code === "insufficient_quota" || e?.status === 401 || e?.status === 402) throw e;
          const msg = String(e?.message || e);
          const st = Number(e?.status || 0) || 0;
          // Step 的双线路里，某条上游被服务端标成 DEGRADED 时会回 400「function cannot be invoked」。
          // 这不是我们的请求有问题、也不代表线路不认原生调用，而是这条线路自己死了：换线路就能救回来。
          // 必须先于「tools 被拒就降级」判断，否则会把这条线路误记成「不支持原生工具调用」。
          const routeDead = isRouteDeadMsg(msg);
          // 推理等级参数被上游拒绝（如 thinking.type=enabled 不被接受）：强制关掉思考再跑一次，
          // 而不是把这个模型判成不可用。MiniMax M3 就是这一类，靠这条兜底即便模型清单一变也不会硬失败。
          if (st === 400 && !effortRetried && effortForReq !== "off" && /thinking|reasoning[._\s-]?effort/i.test(msg)) {
            effortRetried = true;
            effortOverride = "off";
            this.resetStreamForRetry();
            this.emit({ type: "status", key: "retry", vars: { n: attempt + 1, model: r.model.name, route: r.route.label, msg: "推理参数不被接受，已关闭思考重试" } });
            continue;
          }
          // 上游额度用完（MiniMax Token Plan 上限最常见）：重试只会白等，直接冷却并换线路
          if (isUpstreamQuotaMsg(msg)) {
            this.resetStreamForRetry();
            this.routeCooldown.set(this.routeKey(r), Date.now() + 5 * 60_000);
            this.emit({ type: "status", key: "upstreamQuota", vars: { model: r.model.name } });
            if (ri < routes.length - 1) break;
            throw new Error(`${r.model.name} 的线路额度已用尽（上游：Token Plan 用量上限），已自动中断。请换一个模型或稍后再试`);
          }
          // 线路不接受图片（纯文本模型）：去掉图片再试一次，而不是整轮失败
          if (!imgStripped && st === 400 && !routeDead && /image|multimodal|vision|图片|content/i.test(msg)) {
            imgStripped = true;
            stripImages();
            this.resetStreamForRetry();
            this.emit({ type: "status", key: "imageFallback" });
            continue;
          }
          // 夹着 tools 被上游拒绝：先去掉 tools 用文本协议重跑本步，绝不让「线路不认原生调用」变成硬失败。
          // 报错里明确提到 tool/function 才写进线路能力表（永久记住）；其它的按本次会话处理，
          // 待文本协议也没跑通时，真正的错误会在下一次尝试里照常抛出来。
          if (toolsForReq && !downgraded && !routeDead && (st === 400 || st === 422 || st === 501)) {
            downgraded = true;
            this.resetStreamForRetry();
            if (/tool|function|工具|函数/i.test(msg)) this.markRouteJson(msg);
            else this.modeFC = "json";
            continue;
          }
          // 重试前丢弃失败 attempt 的半截正文/思考，防止重试内容接在残句后面
          this.resetStreamForRetry();
          const status = Number(e?.status || 0) || 0;
          // 只重试「可恢复」的错误：网络中断 / 超时 / 限流 / 5xx / 403（线路被锁或临时拒绝，换线路可能有效）。
          // 400 / 422 这类请求本身有问题，重试没有意义；但被服务端判定为 DEGRADED 的线路算可恢复。
          const retryable = routeDead || !status || status === 403 || status === 404 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
          if (!retryable) throw e;
          // 5xx / 线路被标记停用：说明这条线路本身出问题了，冷却 2 分钟，后续步骤优先走别的线路
          if (status >= 500 || routeDead) this.routeCooldown.set(this.routeKey(r), Date.now() + 2 * 60_000);
          this.emit({ type: "status", key: "retry", vars: { n: attempt + 1, model: r.model.name, route: r.route.label, msg: msg.slice(0, 90) } });
          // 指数退避 + 抖动：避免限流时多个请求同时重试把服务端压得更狠
          const wait = Math.min(4000, 600 * Math.pow(2, attempt + ri)) + Math.floor(Math.random() * 300);
          await new Promise((res) => setTimeout(res, wait));
        }
      }
    }
    throw lastErr || new Error("模型调用失败");
  }

  // ---------- 当日随手记忆（由模型自己提炼，失败回退机械记录） ----------
  private async summarizeDaily(userText: string, final: string, actions: string[], status: string): Promise<string[]> {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    if (!cur) return [];
    // 云端模型按 token 计费，这一轮已经结算过；随手记忆不额外消耗积分，直接走机械记录
    if (cur.model.cloud) return [];
    try {
      const prompt = [
        "根据下面这一轮对话，提炼 3-6 条「随手记忆」，供以后参考。",
        "要求：",
        "- 每条单独一行，以「- 」开头，不超过 60 字；",
        "- 优先记录：用户偏好/约定、任务目标与结论、关键文件路径或数据、未完成事项；",
        "- 不写客套话，不复述原文，不编造材料里没有的信息；",
        "- 直接输出条目，不要标题或解释。",
        "",
        "【用户】" + userText.slice(0, 2000),
        "【结果】" + final.slice(0, 2000),
        "【动作】" + (actions.join(" → ") || "无"),
        "【状态】" + status,
      ].join("\n");
      // 走辅助通道：自动避开冷却中的死线路，且最多等 45 秒（原来直连首选线路，卡死时会拖住收尾）
      const content = await this.auxText(
        [
          { role: "system", content: "你是记忆整理助手，只根据给定材料提炼要点，不编造。" },
          { role: "user", content: prompt },
        ],
        this.aborter?.signal || new AbortController().signal,
      );
      return String(content || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => /^[-*·]\s+.{2,}/.test(s))
        .map((s) => s.replace(/^[-*·]\s+/, "- "))
        .slice(0, 6);
    } catch {
      return [];
    }
  }

  // ---------- 主循环 ----------
  async run(text: string, attachmentInputs?: AttachmentInput[]): Promise<void> {
    if (this.running) return;
    // 维护任务（记忆提炼）进行中：本轮先入队，等维护结束由 scheduleDrain 拉起，避免两个模型调用并发
    if (this.maintenance) {
      this.enqueue(text, attachmentInputs);
      this.scheduleDrain();
      return;
    }
    // 开始对话前由软件自己创建 工作目录\.ZYWindAIAgent
    try { mem.memoryRoot(this.workdir); } catch { /* 忽略 */ }
    const attachments: Attachment[] = prepareAttachments(this.workdir, attachmentInputs);
    const imagePartsList = imageParts(attachments);
    const userText = text.trim() + attachmentText(attachments);
    const userContent: string | ContentPart[] = imagePartsList.length
      ? [{ type: "text", text: userText }, ...imagePartsList]
      : userText;
    this.running = true;
    this.stopFlag = false;
    // 冻结本轮工作目录：任务运行期间其他会话切换目录不影响在跑任务
    const runWd = this.wdOverride = this.workdir;
    // 任务期间阻止系统挂起：窗口最小化也不许电源管理把进程压停
    if (!this.psb) {
      try { this.psb = powerSaveBlocker.start("prevent-app-suspension"); } catch { this.psb = 0; }
    }
    const indexedTurn = this.history.reduce((max, m) => Math.max(max, m.turnIndex === undefined ? -1 : m.turnIndex), -1);
    this.activeTurnIndex = indexedTurn >= 0
      ? indexedTurn + 1
      : this.history.filter((m) => m.role === "user" && !contentToText(m.content).startsWith("[历史对话摘要]")).length;
    // 记录本轮开始时间，结束后把耗时落盘（重启后仍显示每轮耗时）
    const turnStartedAt = Date.now();
    this.turnPausedMs = 0;
    this.turnPauseAt = 0;
    this.turnUsage = { prompt_tokens: 0, completion_tokens: 0 };
    this.aborter = new AbortController();
    this.nudgeCount = 0;
    this.continueCount = 0;
    this.toolCountThisTurn = 0;
    this.todoTouched = false;
    this.protoNudge = 0;
    this.toolErrCount.clear();
    this.cutRetry = 0;
    this.lastStepText = "";
    this.dupStep = 0;
    this.slowNoticed = false;
    this.placeholderHits = 0;
    // 后台任务完成通知是「系统续跑」，不是用户派活：允许模型只用一句话总结收尾
    this.turnNeedsAction = looksLikeTask(text) && !/^\[后台任务完成\]/.test(text.trim());
    this.forceHint = "";
    this.repeatResultCount.clear();
    this.loopStalled = false;
    this.emit({
      type: "run_start",
      turnIndex: this.activeTurnIndex,
      startedAt: turnStartedAt, // 主进程权威开始时间：客户端计时用真实时刻，不用本地事件到达时刻
      user: text,
      attachments: attachments.map((a) => ({ name: a.name, size: a.size, mime: a.mime, image: !!a.dataUrl, path: a.path })),
      tasks: this.tasks,
    });
    let final = "";
    let finalKey = "";
    let finalVars: any = {};
    const actions: string[] = [];
    let savedConventions = 0;
    // 用户的明确约定自动进入长期记忆，后续每轮系统提示自动注入
    for (const c of mem.extractConventions(text)) {
      try {
        if (mem.appendLongUnique(this.workdir, c)) {
          savedConventions++;
          this.emit({ type: "memory_update", auto: true, content: c.slice(0, 80) });
        }
      } catch { /* 忽略 */ }
    }
    try {
      await this.ensureLimit();
      this.history.push({
        role: "user", content: userContent, turnIndex: this.activeTurnIndex,
        ...(attachments.length ? {
          attachments: attachments.map((a) => ({ name: a.name, mime: a.mime, size: a.size, path: a.path, image: !!a.dataUrl })),
        } : {}),
      });
      let needPersist = false;
      // 草稿会话：第一条消息发出去才真正落盘、进入会话列表
      if (this.draft) {
        this.draft = false;
        needPersist = true;
        // 记录会话所属工作目录（会话绑定目录：切会话自动切目录）
        if (!String(this.sessionData.meta.workdir || "").trim()) {
          this.sessionData.meta.workdir = effectiveWorkdir(this.ctx.getConfig());
        }
      }
      const firstUserMsg = this.history.filter((m) => m.role === "user").length === 1;
      if (firstUserMsg && (!this.sessionData.meta.title || this.sessionData.meta.title === "新对话")) {
        const clean = text.trim().replace(/\s+/g, " ");
        this.sessionData.meta.title = (clean || "新对话").slice(0, 28) + (clean.length > 28 ? "…" : "");
        needPersist = true;
      }
      if (needPersist) {
        this.persist();
        this.emitSession();
      } else {
        this.persistSoon();
      }
      const system = this.systemPrompt();
      // 不设「正常」步数上限，长任务能一直做到完成；但保留一个硬熔断，
      // 防止模型换着工具原地打转（每步结果都不同）时无限跑下去
      const HARD_STEP_LIMIT = 300;
      for (let step = 0; ; step++) {
        if (this.stopFlag) { finalKey = "stopped"; break; }
        if (step >= HARD_STEP_LIMIT) { finalKey = "stalled"; break; }
        this.stepIndex = step;
        this.emit({ type: "step_start", step, turnIndex: this.activeTurnIndex });
        // 上一步被判「只说不做」时，强制指令只注入紧接着的这一次请求
        const forceHint = this.forceHint;
        this.forceHint = "";
        const stepSystem = forceHint ? system + "\n\n# 强制继续（上一步未完成）\n" + forceHint : system;
        // 插话在每一步开始前并入历史：既让模型看到引导，又不破坏 tool_calls → tool 结果的配对
        if (this.pendingInterject.length) {
          for (const m of this.pendingInterject.splice(0)) {
            this.history.push({
              role: "user",
              content: "【用户插话·请参考并调整当前做法】" + m,
              turnIndex: this.activeTurnIndex,
            });
          }
          // 已消费的插话同步从会话落盘里去掉，避免崩溃重启后重复注入
          this.saveQueue();
        }
        // 工具注入的上下文（additionalContexts）：隐藏系统提示，随下一步发给模型
        if (this.pendingContexts.length) {
          const ctxText = this.pendingContexts.splice(0).join("\n");
          this.history.push({
            role: "user", hidden: true,
            content: "【系统提醒·工具上下文】" + ctxText,
            turnIndex: this.activeTurnIndex,
          });
        }
        // 工具集在任务中被增删：显式告知模型，避免它继续调用已移除的工具
        this.syncToolNotice();
        // 每步前做分级上下文维护（剪枝 → 图片外置 → 摘要），对齐 harness 的 pre-step compaction。
        // 不再单独抛「上下文已达 x%，自动压缩中」：真压缩由 compress() 抛 compact_start →
        // compacted（或 compact_skip 撤回），只有确实压缩了才会留下「压缩完成」。
        await this.maybeCompact();
        let res: { content: string; toolCalls: ToolCall[]; reasoning: string; finishReason: string };
        try {
          res = await this.callLLM(stepSystem);
        } catch (e: any) {
          // 停止/失败时把已经流出的部分写入历史，避免重启后半截回答消失
          if (this.streamText.trim()) {
            // 半截回答标记为 interrupted：留在模型上下文里，模型知道自己说到哪，避免重复
            const partial = this.partialForUi();
            if (partial) {
              this.history.push({
                role: "assistant", content: partial, interrupted: true,
                turnIndex: this.activeTurnIndex,
                ...(this.streamReason ? { reasoning: this.streamReason } : {}),
              });
            }
            this.streamText = "";
            this.streamReason = "";
          }
          finalKey = this.stopFlag ? "stopped" : "modelFailed";
          finalVars = this.stopFlag ? {} : { msg: e?.message || String(e) };
          break;
        }
        // step_end 在协议清洗之后统一抛（见下方 hasToolCalls 之前），这样带出去的正文是干净的
        const jsonMode = this.jsonMode;
        // 上屏清洗用协议模式：除了显式 JSON 协议，正文里解析出 JSON 调用块时同样按协议清洗，
        // 否则原生通道下模型偶发手写调用块会把原始 JSON 留在回答里。
        const protoMode = jsonMode || res.toolCalls.some((c) => String(c.id || "").startsWith("json_"));
        // 正文里的工具协议标记（@@TOOL / 裸 TOOL{...} / <tool_call>）不进历史、不上屏
        let displayContent = this.dropFakeSystemLines(stripToolMarkers(res.content, protoMode));
        // 裸 JSON 调用兜底：{"name":"x","arguments":{...}} / todo_write{...} 都是明确的工具调用意图，必须执行
        let protoLeak = false;
        if (!res.toolCalls.length) {
          const bare = extractBareToolCalls(String(res.content || ""), { n: 0 });
          if (bare.found) {
            displayContent = cleanCallShells(stripToolMarkers(bare.cleaned, protoMode))
              .replace(/[ \t]*\[\s*\][ \t]*$/, "")
              .trim();
            if (bare.calls.length) {
              res.toolCalls = bare.calls;
              this.emit({ type: "answer_reset" });
              if (displayContent.trim()) this.emit({ type: "delta", text: displayContent });
            } else {
              protoLeak = true;
            }
          }
          // 伪 XML 协议：<toolName>xxx</toolName> + <toolArguments>{...}</toolArguments>
          if (!res.toolCalls.length) {
            const xml = extractXmlToolCalls(String(res.content || ""), { n: 0 });
            if (xml.found) {
              displayContent = stripToolMarkers(String(res.content || ""), protoMode);
              if (xml.calls.length) {
                res.toolCalls = xml.calls;
                this.emit({ type: "answer_reset" });
                if (displayContent.trim()) this.emit({ type: "delta", text: displayContent });
              } else {
                protoLeak = true;
              }
            }
          }
        }
        // 正文里出现过工具调用却解析不出结果（键名写错 / 参数被截断）：不能当正常回答收尾。
        // 只匹配「像调用」的形态，避免把用户要的普通 JSON 示例误判成协议失败。
        if (!res.toolCalls.length) {
          const raw = String(res.content || "");
          const toolish =
            /@@TOOL|<tool[_-]?call|\bTOOL\s*\{/.test(raw) ||
            INVOKE_TOOL_RE.test(raw) ||
            /"(?:name|tool|tool_?name)"\s*:\s*"[A-Za-z_][A-Za-z0-9_]*"\s*,\s*"(?:arguments|args|parameters)"\s*:/.test(raw) ||
            /```json[\s\S]{0,120}?"(?:tool|name)"\s*:/.test(raw) ||
            new RegExp("(^|\\n)[ \\t]*(?:" + TOOL_NAME_ALT + ")[ \\t]*(?=\\{)").test(raw);
          if (toolish) protoLeak = true;
        }
        // 回声清洗：模型把工具返回整段抄进正文时，剪掉并从屏幕上撤回（否则会持久化进会话）
        const echoFree = this.stripToolEcho(displayContent);
        const echoStripped = echoFree !== displayContent;
        if (echoStripped) {
          displayContent = echoFree;
          this.emit({ type: "answer_reset" });
          if (echoFree.trim()) this.emit({ type: "delta", text: echoFree });
        }
        const hasToolCalls = res.toolCalls.length > 0;
        // step 结束事件：整轮事件序列可审计（第几步、几个工具、为什么结束）。
        // text 是这一步的权威正文（协议块已剥干净）。渲染层拿它覆盖流式上屏的临时内容：
        // 文本协议下正文里夹着 ```json 调用块，流式时为了不把 JSON 铺上屏必须就地截断，
        // 截断之后「同一段里代码块后面」的文字就再也不会上屏 —— 用户看到的就是「回答说到一半没了」。
        this.emit({
          type: "step_end", step, turnIndex: this.activeTurnIndex,
          toolCalls: res.toolCalls.length, finishReason: res.finishReason, usage: { ...this.turnUsage },
          // 协议解析失败时屏幕上已经撤掉了那段 JSON，这里不能再把它送回去
          text: protoLeak ? "" : displayContent,
        });
        // 连续多步吐出完全一样的空转内容（常见于协议被误解后）：给足纠正机会，仍重复才判定卡死
        const normStep = displayContent.replace(/\s+/g, "").slice(0, 300);
        if (hasToolCalls) {
          this.dupStep = 0;
          this.lastStepText = "";
        } else if (normStep) {
          if (normStep === this.lastStepText) {
            this.dupStep++;
            if (this.dupStep >= 3) {
              this.emit({ type: "answer_reset" });
              finalKey = "stalled";
              break;
            }
          } else {
            this.dupStep = 0;
          }
          this.lastStepText = normStep;
        }
        // 协议失败：撤掉屏幕上的 JSON 残片，明确纠正后再给几次机会；始终解析不出就按「未完成」收尾
        if (!hasToolCalls && protoLeak) {
          this.emit({ type: "answer_reset" });
          if (this.protoNudge < 4) {
            this.protoNudge++;
            // 自动矫正：从这步正文里认出它想调用的工具，直接给出该工具的完整示例，比通用模板更能纠回来
            const rawStep = String(res.content || "");
            const mentioned = TOOL_SCHEMAS
              .map((t: any) => String(t.function.name))
              .find((n) => new RegExp("(^|[^A-Za-z0-9_])" + n + "([^A-Za-z0-9_]|$)").test(rawStep));
            const exName = mentioned || "read";
            const example = JSON.stringify([{ tool: exName, args: sampleToolArgs(exName) }]);
            this.forceHint = res.finishReason === "length"
              ? "上一步的工具调用因为太长被输出上限截断了。请把它拆成多次较小的调用重新发起（例如一次只追加 1-2 页幻灯片），不要一次写完整篇。"
              : "工具调用没有被识别。下面只是格式示意，方括号里的占位值（如「内容」「文件路径」）必须换成你的真实参数；照抄占位值会被拒绝执行：\n"
                + "```json\n" + example + "\n```\n"
                + "tool 必须是工具名，args 必须是 JSON 对象；不要用 <tool_call>、@@TOOL、工具名(...) 等其它写法；只描述下一步不算调用。"
                + "也不要写「[系统消息]」之类的句子，直接给出调用本身。";
            this.history.push({
              role: "user", hidden: true, turnIndex: this.activeTurnIndex,
              content: "【系统强制指令】上一步的工具调用格式无法解析。" + this.forceHint,
            });
            this.persistSoon();
            continue;
          }
          finalKey = "stalled";
          break;
        }
        // 整批调用参数都不合法 = 输出在写参数时被掐断（最常发生在「正要动手」那一刻）。
        // 既不执行也不收尾：清掉残片、整步重试，并要求拆小调用。
        const argsOk = (raw: string): boolean => {
          try {
            const v = JSON.parse(raw || "{}");
            return !!v && typeof v === "object" && !Array.isArray(v);
          } catch { return false; }
        };
        if (hasToolCalls && !res.toolCalls.some((c) => argsOk(c.args)) && this.cutRetry < 2) {
          this.cutRetry++;
          this.emit({ type: "answer_reset" });
          this.forceHint = "上一步的输出在写工具参数时被截断了。请把这次调用拆小（例如一次只追加 1-2 页幻灯片 / 一次只写一小段），重新调用。";
          this.emit({ type: "status", key: "retryCut" });
          this.history.push({
            role: "user", hidden: true, turnIndex: this.activeTurnIndex,
            content: "【系统强制指令】" + this.forceHint,
          });
          this.persistSoon();
          continue;
        }
        // 退化输出（同一句话反复出现）：先截断再入库，避免把重复内容写进历史继续放大死循环
        const rep = dominantRepeat(displayContent);
        if (rep && !hasToolCalls && this.nudgeCount < 6) {
          this.nudgeCount++;
          this.forceHint = "你的上一条回复陷入了重复（同一句话反复出现）。请立刻停止复述：" +
            "直接调用工具执行下一步；如果任务确实已经完成，用一段简短结论收尾。";
          this.history.push({
            role: "user", hidden: true,
            content: "【系统强制指令】" + this.forceHint,
            turnIndex: this.activeTurnIndex,
          });
          this.persistSoon();
          // 这段重复内容不入库，界面上也要撤掉，否则用户看着一屏复读机
          this.emit({ type: "answer_reset" });
          continue;
        }
        const historyContent = rep
          ? displayContent.slice(0, displayContent.indexOf(rep.piece) + rep.piece.length) + "\n（输出出现重复，已截断）"
          : displayContent;
        // 空回复（既无正文也无工具调用）不落历史：对齐 harness「空内容不进入派生历史」，
        // 避免留下 content:null 且无 tool_calls 的助手消息破坏后续请求。
        // 注意：content:null 的 assistant 消息会被相当多上游直接 400，重启回放时又只剩一段空白，
        // 用户看到的就是「对话从这里断了」；JSON 协议模式的工具结果本来就是 user 角色，不需要空壳占位。
        if (historyContent || (hasToolCalls && !jsonMode)) {
          this.history.push({
            role: "assistant",
            content: historyContent || null,
            turnIndex: this.activeTurnIndex,
            ...(res.reasoning ? { reasoning: res.reasoning } : {}),
            // JSON 协议模式下工具调用嵌在文本里，不能写成 OpenAPI tool_calls（会破坏模型协议）；
            // UI 回放改由工具返回消息上的 toolResult / toolName / toolArgs 重建动作行。
            ...(hasToolCalls && !jsonMode ? {
              tool_calls: res.toolCalls.map((tc) => ({
                id: tc.id, type: "function" as const,
                function: { name: tc.name, arguments: tc.args },
              })),
            } : {}),
          });
        }
        this.streamText = "";
        this.streamReason = "";
        this.persistSoon();
        // 抄了工具原文且没有继续调用工具：纠正一句再给模型一次机会（回声已从正文和历史里剪掉）
        if (echoStripped && !hasToolCalls && this.nudgeCount < 6) {
          this.nudgeCount++;
          this.forceHint = "不要复述工具的返回原文。需要继续操作就调用下一个工具；要总结就用你自己的话概括。";
          this.history.push({
            role: "user", hidden: true, turnIndex: this.activeTurnIndex,
            content: "【系统提醒】" + this.forceHint,
          });
          this.persistSoon();
          continue;
        }
        if (hasToolCalls) {
          // 对齐 harness 的工具批语义：每个 tool_call 都必须有结果。
          // 参数残缺 / 工具抛异常 / 输出截断 / 用户中止都不能让整个回合直接崩掉。
          const truncated = res.finishReason === "length";
          // 只读工具先并发预取，结果仍按模型顺序回填（UI 事件顺序不变）
          const prefetch = this.prefetchReadonly(res.toolCalls, truncated);
          // nextIdx：已经处理（含补结果）到第几个调用；中止/异常时从这里补齐「未执行」结果
          let nextIdx = 0;
          for (let ci = 0; ci < res.toolCalls.length; ci++) {
            const tc = res.toolCalls[ci];
            if (this.stopFlag) break;
            nextIdx = ci + 1;
            const name = tc.name;
            if (truncated) {
              this.appendToolError(tc, "模型输出被长度上限截断，本次调用参数不完整，未执行。请拆小后重新调用。", "输出截断");
              continue;
            }
            let args: any;
            try {
              args = JSON.parse(tc.args || "{}");
            } catch (e: any) {
              this.appendToolError(tc, "调用参数不是合法 JSON：" + String(e?.message || e) + "。请重新调用并给出合法 JSON 参数。", "参数错误");
              continue;
            }
            if (!args || typeof args !== "object" || Array.isArray(args)) {
              this.appendToolError(tc, "调用参数必须是 JSON 对象。请重新调用。", "参数错误");
              continue;
            }
            // 占位参数守卫：模型把纠错示例里的「路径 / 内容」当成真实参数发过来时，
            // 执行只会写出垃圾文件或拿假内容覆盖真实文件，随后整段对话都会围着垃圾转。
            // 这里直接拒绝执行，把「换成真实值」的要求还给模型（连续 3 次判定为退化，收尾）。
            if (looksLikePlaceholderCall(name, args)) {
              this.placeholderHits++;
              this.appendToolError(tc,
                "这次调用用的还是格式示例里的占位值（如「路径」「内容」），不是真实参数，已拒绝执行。" +
                "请把占位值换成当前任务真实的路径与内容后重新调用，不要照抄示例文字。",
                "占位参数");
              this.forceHint = "上一步你照抄了格式示例里的占位值。请直接调用 " + name +
                "，参数写成当前任务真实的路径与内容；示例只是格式，值必须自己填。";
              if (this.placeholderHits >= 3) this.loopStalled = true;
              this.emit({ type: "status", key: "retryCut" });
              continue;
            }
            // 死循环保护：同工具 + 同参数 + 同样的返回，才算真的在原地打转
            // （同一个命令反复跑但结果每次不同，是正常调试，不能误判）
            const sig = name + "|" + stableKey(args);
            this.toolCountThisTurn++;
            this.emit({ type: "tool_start", name, args });
            const commandSnapshot = name === "pwsh" ? snapshotWorkspace(this.workdir) : null;
            let result: string;
            try {
              const pre = prefetch.get(ci);
              result = pre ? await pre : await this.execToolWithTimeout(name, args);
            } catch (e: any) {
              // 单个工具异常不终止回合：把异常作为工具结果交还模型自行纠错
              const stopped = this.stopFlag || /已停止/.test(String(e?.message || ""));
              this.appendToolError(tc,
                stopped ? "用户已停止任务，本次调用被中止。" : "工具执行异常：" + String(e?.message || e),
                stopped ? "已停止" : "执行异常");
              continue;
            }
            if (commandSnapshot) {
              const changes = diffWorkspaceSnapshots(commandSnapshot, snapshotWorkspace(this.workdir));
              for (const change of changes) {
                this.emit({
                  type: "artifact", kind: change.kind, source: "pwsh", path: change.path,
                  size: change.size, name: path.basename(change.path), ext: path.extname(change.path).toLowerCase(),
                });
              }
            }
            // meta 只给 UI 渲染用；发给模型的正文必须是干净的、可纠错的真实返回
            const parsed = splitMeta(result);
            const meta = parsed.meta;
            const text = parsed.text;
            const resultOk = !meta || (meta.kind !== "error" && !(meta.kind === "command" && meta.exitCode !== 0));
            // 同工具同参数且返回完全一致才计入死循环：反复跑同一命令但结果每次不同属于正常调试
            const resKey = sig + "\u0001" + text.length + "\u0001" + text.slice(0, 160);
            const hit = (this.repeatResultCount.get(resKey) || 0) + 1;
            this.repeatResultCount.set(resKey, hit);
            if (hit === 3) {
              this.forceHint = `你用相同参数调用 ${name} 已经连续得到 3 次完全相同的返回，说明再调用不会有新信息。` +
                "请立刻换一种做法，或基于已有结果继续下一步。";
            }
            if (hit >= 5) this.loopStalled = true;
            // 有实际动作就重置「只说不做」计数：长任务里偶尔说一句计划不该耗尽预算
            // （对齐 harness：turn-stopping 只看当前是否还有未完成动作，不按总步数累计）
            if (resultOk) { this.nudgeCount = 0; this.cutRetry = 0; }
            else {
              // 同一个工具以同样原因连续失败：继续原样重试只会烧步数直到会话停摆，明确要求换做法
              const ek = name + "|" + String(text || "").slice(0, 120);
              const n = (this.toolErrCount.get(ek) || 0) + 1;
              this.toolErrCount.set(ek, n);
              if (n >= 2) {
                this.forceHint = `${name} 已连续 ${n} 次以相同原因失败，不要再用同样参数调用它。` +
                  "请换参数或换工具；确实做不了就如实说明卡点，并保留已完成的部分。";
              }
            }
            // read_image 的返回是图片本身，包装成 image_url 片段让模型真正看见。
            // 新格式为 {images:[{url,name,detail,tokens,note}]} 支持多图；旧格式是纯 data URL，两者兼容。
            const viewMarker = "\nIMAGE_DATA:";
            const viewIdx = name === "read_image" ? text.indexOf(viewMarker) : -1;
            const viewOk = viewIdx >= 0;
            const viewHead = viewOk ? text.slice(0, viewIdx) : "";
            const viewRaw = viewOk ? text.slice(viewIdx + viewMarker.length).trim() : "";
            let viewImages: any[] = [];
            if (viewOk) {
              try {
                const parsedView = JSON.parse(viewRaw);
                if (parsedView && Array.isArray(parsedView.images)) viewImages = parsedView.images;
              } catch {
                if (viewRaw.startsWith("data:")) viewImages = [{ url: viewRaw }];
              }
            }
            const hasViewImages = viewImages.length > 0;
            this.emit({
              type: "tool_result", name, ok: resultOk,
              preview: (hasViewImages ? viewHead : text).slice(0, 1500),
              ...(meta ? { meta } : {}),
              ...(hasViewImages ? { imageCount: viewImages.length } : {}),
            });
            if (actions.length < 12) actions.push(name + (resultOk ? "" : "(失败)"));
            // 工具返回必须自带回合号与工具身份：云端/JSON 模式下它以 user 角色写给模型，
            // 重启回放时靠这些字段还原成工具动作行，而不是一条假的“用户消息”。
            const uiTurn = { turnIndex: this.activeTurnIndex };
            const jsonToolUi = { ...uiTurn, toolResult: true, toolName: name, toolArgs: tc.args };
            if (hasViewImages) {
              if (jsonMode) this.history.push({ role: "user", content: [
                { type: "text", text: this.jsonResultText(name, tc.args, viewHead) },
                ...viewImages.map((im: any) => ({
                  type: "image_url" as const,
                  image_url: { url: String(im?.url || ""), detail: "auto" },
                })),
              ] as ContentPart[], ...jsonToolUi });
              else {
                // OpenAI 兼容协议不允许 tool 角色里带 image_url（多数上游会直接 400）：
                // 工具结果只放文字，图片紧跟一条隐藏 user 消息带过去，模型照样能看见
                this.history.push({ role: "tool", content: `[工具 ${name} 返回]\n${viewHead}`.slice(0, 20000), tool_call_id: tc.id, ...uiTurn });
                this.history.push({
                  role: "user", hidden: true, turnIndex: this.activeTurnIndex,
                  content: [
                    { type: "text", text: `[工具 ${name} 返回的图片（见上一条工具结果）]` },
                    ...viewImages.map((im: any) => ({
                      type: "image_url" as const,
                      image_url: { url: String(im?.url || ""), detail: "auto" },
                    })),
                  ] as ContentPart[],
                });
              }
            } else if (jsonMode) {
              this.history.push({ role: "user", content: this.jsonResultText(name, tc.args, text), ...jsonToolUi });
            } else {
              this.history.push({ role: "tool", content: text.slice(0, 20000), tool_call_id: tc.id, ...uiTurn });
            }
            this.persistSoon();
          }
          // 用户中途停止：从下一个未处理的调用起补「未执行」结果，保证 tool_call 配对完整
          for (let ci = nextIdx; ci < res.toolCalls.length; ci++) {
            this.appendToolError(res.toolCalls[ci], "用户已停止任务，本次调用未执行。", "已停止");
          }
          // 死循环保护：同参数调用连续拿到 5 次相同结果，说明模型已经无法推进，收尾为未完成
          if (this.loopStalled) { finalKey = "stalled"; break; }
          if (this.stopFlag) { finalKey = "stopped"; break; }
          continue;
        }
        // 输出被 max_tokens 截断：不能把半句当最终答案收尾（harness：max-tokens 不等于 completed）。
        // 续写仍在同一回合内完成，UI 不会把对话拆成两段。
        if (res.finishReason === "length" && this.continueCount < 3) {
          this.continueCount++;
          this.history.push({
            role: "user",
            hidden: true,
            content: "【系统提醒】上一条回复因输出长度上限被截断。请紧接着断点继续写完，不要重复已输出的内容，也不要重新规划。",
            turnIndex: this.activeTurnIndex,
          });
          this.persistSoon();
          continue;
        }
        // 协议层面的失败：正文里出现了工具调用标记，却没有被解析成真正的调用。
        // 这种情况绝不能当成「回答完了」收尾（harness 会把格式错误交还模型重试）。
        const malformed = this.turnNeedsAction && !/```/.test(String(res.content || "")) &&
          /(@@TOOL|<tool_call|<\|tool_call\|>|"tool_calls"\s*:)/.test(String(res.content || ""));
        if (malformed && this.nudgeCount < 3) {
          this.nudgeCount++;
          this.forceHint = "上一步的工具调用格式无法解析。请改用函数调用（tool_calls）直接发起，不要在正文里输出 JSON 或标记。";
          this.history.push({
            role: "user", hidden: true,
            content: "【系统强制指令】" + this.forceHint,
            turnIndex: this.activeTurnIndex,
          });
          this.persistSoon();
          continue;
        }
        // 收尾检查点（对齐 harness 的 turn-stopping）：统一由策略判断能否收尾
        const reminder = this.stopCheckpoint(displayContent);
        if (reminder && this.nudgeCount < 6) {
          this.nudgeCount++;
          // 强制指令同时进 system 提示：只发一条隐藏 user 消息，模型很容易继续「只说不做」
          this.forceHint = reminder.replace(/^【系统(强制指令|提醒)】/, "");
          this.history.push({
            role: "user",
            hidden: true,
            content: reminder,
            turnIndex: this.activeTurnIndex,
          });
          this.persistSoon();
          continue;
        }
        // 预算用尽仍被判「不该收尾」：如实标记为未完成，不假装「已完成」
        if (reminder) finalKey = "stalled";
        // 已经把续写次数用尽仍然被截断：明确以「截断」收尾，而不是假装完成
        if (res.finishReason === "length" && this.continueCount >= 3) finalKey = "truncated";
        // 对齐 harness：自然收尾时如果还有「下一步输入」（用户插话），并入当前回合继续，
        // 而不是结束回合再开新的一轮——否则界面会把一次任务拆成两段对话。
        if (this.pendingInterject.length) {
          for (const m of this.pendingInterject.splice(0)) {
            this.history.push({
              role: "user",
              content: "【用户插话·请参考并调整当前做法】" + m,
              turnIndex: this.activeTurnIndex,
            });
          }
          // 已消费的插话同步从会话落盘里去掉，避免崩溃重启后重复注入
          this.saveQueue();
          continue;
        }
        final = displayContent || "";
        break;
      }
    } catch (e: any) {
      // 兜底：未预期异常（工具读盘、序列化、子进程等）不允许让本轮无声消失。
      // 对齐 harness 的 turn/end 语义：保留已产出的半截内容，再以 error 收尾。
      const partial = this.partialForUi();
      if (partial) {
        this.history.push({
          role: "assistant", content: partial, interrupted: true,
          turnIndex: this.activeTurnIndex,
          ...(this.streamReason ? { reasoning: this.streamReason } : {}),
        });
      }
      this.streamText = "";
      this.streamReason = "";
      final = partial;
      finalKey = this.stopFlag ? "stopped" : "modelFailed";
      finalVars = this.stopFlag ? {} : { msg: String(e?.message || e) };
    } finally {
      this.running = false;
      this.wdOverride = null;
      if (this.psb) { try { powerSaveBlocker.stop(this.psb); } catch { /* 忽略 */ } this.psb = 0; }
      const turnArtifacts = this.artifacts.filter((x) => x.turnIndex === this.activeTurnIndex);
      this.emit({ type: "run_done", reply: final, replyKey: finalKey || undefined, replyVars: finalVars, usage: this.turnUsage, artifacts: turnArtifacts, title: this.sessionData.meta.title });
      // 每轮用量、耗时与收尾提示一起持久化，重启后仍能看到
      this.sessionData.usageByTurn = {
        ...(this.sessionData.usageByTurn || {}),
        [String(this.activeTurnIndex)]: { ...this.turnUsage },
      };
      this.sessionData.elapsedByTurn = {
        ...(this.sessionData.elapsedByTurn || {}),
        [String(this.activeTurnIndex)]: Math.max(0, Date.now() - turnStartedAt - this.turnPausedMs),
      };
      if (finalKey === "stopped" || finalKey === "modelFailed" || finalKey === "truncated" || finalKey === "stalled") {
        this.addEvent({ kind: "sys", key: finalKey, vars: finalVars, turnIndex: this.activeTurnIndex });
      }
      this.activeTurnIndex = -1;
      this.persist();
      // 未被消费的插话转成挂起消息，避免用户输入丢失
      if (this.pendingInterject.length) {
        for (const m of this.pendingInterject.splice(0)) this.queue.push({ text: m });
        this.saveQueue();
        this.emit({ type: "queue_update", queue: this.queue.map((q) => q.text) });
      }
      // 当前任务结束后自动发送下一条挂起消息（手动停止则不自动继续；但停止后才发来的新消息仍要发出）
      // —— 注意：这一步要放到「记忆提炼」之后，维护期间不启动新回合（对齐 harness runMaintenance 互斥）
      // 一次会话（一轮完整问答）结束：把当日随手记忆交给模型自己提炼，失败则回退机械记录
      if (text.trim()) {
        this.maintenance = true;
        try {
          const status = finalKey
            ? (finalKey === "stopped" ? "已停止"
              : finalKey === "modelFailed" ? "模型失败：" + String(finalVars.msg || "").slice(0, 120)
                : finalKey === "truncated" ? "输出被截断"
                  : finalKey)
            : "完成";
          const flat = (s: string, n: number) => String(s || "").replace(/[\r\n]+/g, " ").slice(0, n);
          const head = "### " + mem.timeNow() + " 会话「" + flat(this.sessionData.meta.title, 40) + "」· " + status;
          // 用量在 await 之前取好，避免自动续跑重置 turnUsage 后读到新任务的数值
          const usageLine = "- 用量：prompt " + this.turnUsage.prompt_tokens + " / completion " + this.turnUsage.completion_tokens +
            (savedConventions ? " · 自动记录约定 " + savedConventions + " 条" : "");
          const notes = await this.summarizeDaily(text, final || "", actions, status);
          const body = notes.length
            ? notes.join("\n")
            : [
                "- 任务：" + flat(text, 160) + (attachments.length ? "（附件 " + attachments.length + " 个）" : ""),
                "- 结果：" + flat(final || status, 300),
                "- 动作：" + (actions.length ? actions.join(" → ") : "无"),
                usageLine,
              ].join("\n");
          // 用本轮冻结的工作目录：此时 wdOverride 已清空，this.workdir 可能已被别的会话切走
          mem.appendDaily(runWd, head + "\n" + body);
          this.emit({ type: "daily_memory_updated" });
        } catch { /* 忽略 */ } finally {
          this.maintenance = false;
        }
      }
      if (finalKey !== "stopped" || this.queue.length) this.scheduleDrain();
    }
  }

  /** 前端状态快照 */
  stateView(): any {
    const cur = this.ctx.library.currentRoute(this.effectiveConfig());
    return {
      configured: this.ctx.library.models.length > 0,
      cfg: this.ctx.getConfig(),
      currentRoute: cur ? { id: cur.model.id, route: cur.routeIdx } : null,
      model: this.sessionData.model,
      tools: toolsView(this.ctx.getConfig()),
      models: this.ctx.library.listView(),
      tasks: this.tasks,
      artifacts: this.artifacts,
      skills: mem.listSkills(this.workdir),
      workdir: this.workdir,
      history: this.fullHistoryView(),
      running: this.running,
      // 界面重载（F5 / 渲染进程崩溃恢复）后接着正在跑的回合继续收流式内容
      activeTurnIndex: this.activeTurnIndex,
      queue: this.queue.map((q) => q.text),
      fcMode: this.jsonMode ? "json" : "native",
      context: this.contextView(),
      steps: this.sessionData.steps || [],
      events: this.sessionData.events || [],
      usageByTurn: this.sessionData.usageByTurn || {},
      elapsedByTurn: this.sessionData.elapsedByTurn || {},
      sessionId: this.draft ? "" : this.sessionId,
      sessions: listSessions(this.baseDir),
    };
  }
}
