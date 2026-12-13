/** 工具层：文件/办公/PPT/开发/网络/记忆/任务等工具 + 参数纠错 + 危险确认 + GBK 转码 + 动作审计日志 */
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import type { Config } from "./store";
import type { TaskItem } from "./types";
import { readSkill, saveCustomSkill, listSkills } from "./memory";
import {
  loadImage, downloadImage,
  isSupportedImage, type DetailLevel, type VisionImage,
} from "./vision";
import { webSearch, fetchPage } from "./search";
import { officeReadText, officeEdit, type OfficeOp } from "./office";
import { pptCreate, pptAppendSlide, type PptSlideSpec } from "./pptmake";
import { grepFilesTool } from "./devtools";
import { docCreate, type DocSection } from "./docmake";
import { xlsxCreate, type SheetSpec, type ChartType } from "./sheetmake";

export interface ToolHost {
  workdir: string;
  baseDir: string;
  emit(ev: any): void;
  askConfirm(title: string, detail: string): Promise<boolean>;
  askUser(question: string, options: string[], multiple: boolean): Promise<{ text: string; timeout: boolean }>;
  getConfig(): Config;
  setTasks(tasks: TaskItem[]): void;
  /** 启动后台任务：立即返回任务信息，进程退出后由 Agent 自动续跑（长命令不烧 token） */
  bgStart(command: string, stdin?: string): { id: string; command: string; cwd: string; status: string };
  bgList(): any[];
  bgOutput(id: string): string | null;
  bgKill(id: string): boolean;
  /** 向下一步注入上下文（对齐 harness 的 additionalContexts）：工具做完有副作用的事后提示模型核实 */
  addContext(text: string): void;
}

/** 结构化工具元信息：UI 用它渲染 +N/-N、退出码、错误框；模型只读正文 */
export interface ToolMeta {
  kind?: "edit" | "command" | "read" | "error" | "image";
  path?: string;
  mode?: "write" | "replace";
  added?: number;
  removed?: number;
  command?: string;
  exitCode?: number | null;
  error?: string;
  params?: string[];
  hint?: string;
  detail?: string;
  office?: boolean;
  lines?: number;
  startLine?: number;
  endLine?: number;
  stdinBytes?: number;
  stdinLines?: number;
  /** 后台任务 id（pwsh background=true 时返回） */
  bgTaskId?: string;
}

const META_RE = /^@@META([\s\S]*?)@@\n?/;

/** 把 meta 编码进返回值，Agent 解析后发 tool_result.meta，模型侧只看到正文 */
export function withMeta(meta: ToolMeta, text: string): string {
  return "@@META" + JSON.stringify(meta) + "@@\n" + text;
}

export function splitMeta(result: string): { meta: ToolMeta | null; text: string } {
  const m = META_RE.exec(result || "");
  if (!m) return { meta: null, text: result || "" };
  try {
    return { meta: JSON.parse(m[1]) as ToolMeta, text: result.slice(m[0].length) };
  } catch {
    return { meta: null, text: result };
  }
}

/** 参数错误：明确告诉模型是哪一个参数错了、应该怎么改 */
function paramError(tool: string, params: string[], problem: string, correct: string): string {
  return withMeta(
    { kind: "error", params, error: problem, hint: correct },
    `工具调用参数错误：你调用 ${tool} 时，参数 [${params.join(", ")}] 传错或缺失 —— ${problem}。正确写法：${correct}。请修正后重新调用。`,
  );
}

export const TOOL_SCHEMAS = [
  { type: "function", function: {
    name: "read",
    description: "Read a UTF-8 text file and return line-numbered content. Also extracts text from PDF/Word/Excel/PPT files.",
    parameters: { type: "object", properties: {
      file_path: { type: "string", description: "Path to read, resolved against the working directory." },
      offset: { type: "number", description: "1-based first line to return. Defaults to 1." },
      limit: { type: "number", description: "Maximum number of lines to return. Defaults to 2000." },
    }, required: ["file_path"] } } },
  { type: "function", function: {
    name: "write",
    description: "Create or fully replace a UTF-8 text file.",
    parameters: { type: "object", properties: {
      file_path: { type: "string", description: "Path to write, resolved against the working directory. Provide file_path before content." },
      content: { type: "string", description: "Full UTF-8 text content to write. An empty string writes an empty file." },
    }, required: ["file_path", "content"] } } },
  { type: "function", function: {
    name: "edit",
    description: "Edit an existing UTF-8 text file by replacing literal text.",
    parameters: { type: "object", properties: {
      file_path: { type: "string", description: "Path to edit. Provide file_path before old_string and new_string." },
      old_string: { type: "string", description: "Literal text to replace." },
      new_string: { type: "string", description: "Literal replacement text. Use an empty string to delete the match." },
      replace_all: { type: "boolean", description: "Replace all matches. Defaults to false; when false, old_string must appear exactly once." },
    }, required: ["file_path", "old_string", "new_string"] } } },
  { type: "function", function: {
    name: "apply_patch",
    description: "Create, update, delete, or move UTF-8 text files with one patch; prefer it over multiple edit calls when a change spans several files or separated regions.",
    parameters: { type: "object", properties: {
      input: { type: "string", description: "Patch text: start with *** Begin Patch and end with *** End Patch. Use *** Add File: path with + lines; *** Update File: path, optionally followed by *** Move to: path, with @@ or @@ context and space-prefixed context, + added, or - removed lines; *** End of File anchors the last hunk to the file end. Use *** Delete File: path to delete. Paths are relative to the working directory." },
    }, required: ["input"] } } },
  { type: "function", function: {
    name: "glob",
    description: "Find files, not directories, whose paths match a glob pattern, including hidden and ignored files. Returns paths in modification-time order.",
    parameters: { type: "object", properties: {
      pattern: { type: "string", description: "Glob pattern to match file paths against (e.g. \"**/*.ts\", \"src/**/*.test.js\"). A pattern with no \"/\" matches the basename at any depth, so \"*\" and \"*.ts\" both search the whole tree." },
      path: { type: "string", description: "Directory to search in. Defaults to the working directory; a relative path resolves against it." },
    }, required: ["pattern"] } } },
  { type: "function", function: {
    name: "grep",
    description: "Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file.",
    parameters: { type: "object", properties: {
      pattern: { type: "string", description: "Regular expression to search for (ripgrep syntax)." },
      path: { type: "string", description: "File or directory to search. Defaults to the working directory." },
      include: { type: "string", description: "One glob filter for which files to search (e.g. \"*.ts\", \"*.{js,jsx}\"). Not a list; negation is not supported." },
    }, required: ["pattern"] } } },
  { type: "function", function: {
    name: "pwsh",
    description: "Run a PowerShell command in the working directory and return the exit code and full output. Set background=true for long commands: it returns a job id immediately and the system continues after the job finishes.",
    parameters: { type: "object", properties: {
      command: { type: "string", description: "The PowerShell command to run. Relative path is preferred in the command." },
      background: { type: "boolean", description: "Start as a background job and return its id immediately. Use for builds, installs and long downloads; check it with job_output." },
      stdin: { type: "string", description: "Optional standard input text; write newlines as \\n." },
    }, required: ["command"] } } },
  { type: "function", function: {
    name: "job_list",
    description: "List your background jobs (running and finished) with their ids, kinds, and statuses.",
    parameters: { type: "object", properties: {} } } },
  { type: "function", function: {
    name: "job_output",
    description: "Read a background job: its output so far, or the result of a finished job.",
    parameters: { type: "object", properties: {
      job_id: { type: "string", description: "Job id returned by the tool that started the background work." },
      wait: { type: "boolean", description: "Block until the job finishes or the timeout expires. Defaults to false." },
      timeout_ms: { type: "number", description: "Max wait in milliseconds with wait: true. Defaults to 60000." },
    }, required: ["job_id"] } } },
  { type: "function", function: {
    name: "job_kill",
    description: "Request cancellation of a running background job.",
    parameters: { type: "object", properties: {
      job_id: { type: "string", description: "Job id returned by the tool that started the background work." },
      reason: { type: "string", description: "Optional short reason, recorded in the log." },
    }, required: ["job_id"] } } },
  { type: "function", function: {
    name: "todo_write",
    description: "Replace the task list with the given items. Use one in_progress item at a time unless work truly runs in parallel.",
    parameters: { type: "object", properties: {
      todos: { type: "array", items: { type: "object", properties: {
        content: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "completed"] },
      }, required: ["content", "status"] } },
    }, required: ["todos"] } } },
  { type: "function", function: {
    name: "ask_user_question",
    description: "Ask the user one or more questions and wait for answers. Use when a key choice or missing information blocks progress; do not guess.",
    parameters: { type: "object", properties: {
      questions: { type: "array", items: { type: "object", properties: {
        id: { type: "string", description: "Stable id echoed in the answer." },
        question: { type: "string" },
        header: { type: "string" },
        options: { type: "array", items: { type: "object", properties: {
          label: { type: "string" }, description: { type: "string" },
        }, required: ["label"] } },
        multi_select: { type: "boolean" },
      }, required: ["id", "question"] } },
      timeout: { type: "integer", description: "Wait seconds for the entire batch; omit unless the user specifies a duration." },
    }, required: ["questions"] } } },
  { type: "function", function: {
    name: "web_search",
    description: "Search the web (Bing first, DuckDuckGo fallback) and return titles, links and snippets.",
    parameters: { type: "object", properties: {
      query: { type: "string" },
    }, required: ["query"] } } },
  { type: "function", function: {
    name: "web_fetch",
    description: "Fetch a web page and return its readable text.",
    parameters: { type: "object", properties: {
      url: { type: "string" },
      max_chars: { type: "number", description: "Maximum characters to return. Defaults to 20000." },
    }, required: ["url"] } } },
  { type: "function", function: {
    name: "read_image",
    description: "Read a PNG/JPEG/WebP/GIF file and return the image itself.",
    parameters: { type: "object", properties: {
      file_path: { type: "string", description: "Image path or http(s) URL." },
      detail: { type: "string", enum: ["low", "auto", "high"], description: "Image detail. Defaults to auto." },
      question: { type: "string", description: "Optional focus question for this image." },
    }, required: ["file_path"] } } },
  { type: "function", function: {
    name: "present",
    description: "Declare existing files as final deliverables for the user.",
    parameters: { type: "object", properties: {
      files: { type: "array", items: { type: "object", properties: {
        path: { type: "string" },
        description: { type: "string" },
      }, required: ["path"] } },
    }, required: ["files"] } } },
  { type: "function", function: {
    name: "skill",
    description: "List, load or save reusable skills. Load a skill before doing work it covers; save a skill after learning a reusable procedure.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["list", "load", "save"], description: "list=列出全部技能；load=读取技能正文（需 name）；save=保存技能（需 name 和 content）" },
      name: { type: "string", description: "技能名（load/save 时必填）" },
      content: { type: "string", description: "技能正文（save 时必填）" },
      category: { type: "string", description: "技能分类（save 可选）" },
    }, required: ["action"] } } },
  { type: "function", function: {
    name: "office_edit",
    description: "修改 Office 文档：Word(.docx)/Excel(.xlsx)/PPT(.pptx) 均可，保留原格式。支持 find/replace 全局替换；sheet/cell/value 精确写 Excel 单元格；slide 只改指定幻灯片。先用 read 读内容再改。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "文档路径" },
      find: { type: "string", description: "要替换的原文（需精确匹配同一文本节点）" },
      replace: { type: "string", description: "替换后的文本" },
      sheet: { type: "string", description: "Excel 工作表名（可选，默认第一个）" },
      cell: { type: "string", description: "Excel 单元格坐标，如 B3" },
      value: { type: "string", description: "Excel 单元格新值" },
      slide: { type: "number", description: "PPT 幻灯片编号（从 1 开始，可选）" },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "ppt_create",
    description: "从零创建 PPT 演示文稿（.pptx，16:9）。slides 为页数组，每页 layout 六选一：title/toc/content/two_col/quote/end。目标文件已存在时拒绝覆盖。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出文件路径（.pptx）" },
      title: { type: "string", description: "演示文稿标题" },
      accent: { type: "string", description: "主题色，如 #2E6E5A，可省略" },
      slides: { type: "array", description: "页面数组，每页 {layout,...}", items: { type: "object" } },
    }, required: ["path", "title", "slides"] } } },
  { type: "function", function: {
    name: "ppt_add_slide",
    description: "向已有 .pptx 追加一页（不动原有页）。layout/title/bullets 可直接平铺，也可放进 slide 对象。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "已有 .pptx 路径" },
      layout: { type: "string", enum: ["title", "toc", "content", "two_col", "quote", "end", "section", "stats", "table", "timeline", "image"], description: "页面版式，默认 content" },
      title: { type: "string" }, subtitle: { type: "string" },
      bullets: { type: "array", items: { type: "string" } },
      left: { type: "array", items: { type: "string" } },
      right: { type: "array", items: { type: "string" } },
      quote: { type: "string" }, author: { type: "string" }, note: { type: "string" },
      slide: { type: "object", description: "页面定义（可选，等价于把 layout/title/... 放进这个对象）" },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "doc_create",
    description: "从零创建 Word 文档（.docx），含封面、目录域、页眉页脚与页码。sections 为章节数组；修改已有文档请用 office_edit。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出文件路径（.docx）" },
      title: { type: "string", description: "文档标题" },
      subtitle: { type: "string", description: "副标题（可选）" },
      author: { type: "string", description: "作者（可选）" },
      date: { type: "string", description: "日期文本（可选，默认今天）" },
      accent: { type: "string", description: "主题色，如 #2E6E5A（可选）" },
      cover: { type: "boolean", description: "是否生成封面。默认 true。" },
      toc: { type: "boolean", description: "是否插入目录域。默认 true。" },
      header: { type: "string", description: "页眉文字（可选）" },
      footer: { type: "string", description: "页脚文字（可选）" },
      sections: { type: "array", description: "章节数组，每项 {heading,text,level,bullets,table,quote}", items: { type: "object" } },
    }, required: ["path", "title", "sections"] } } },
  { type: "function", function: {
    name: "xlsx_create",
    description: "从零创建 Excel 工作簿（.xlsx），支持表头样式、冻结窗格、筛选、合计公式与柱/线/饼图。修改已有表格请用 office_edit。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出文件路径（.xlsx）" },
      title: { type: "string", description: "工作簿标题（可选）" },
      author: { type: "string", description: "作者（可选）" },
      accent: { type: "string", description: "主题色，如 #2E6E5A（可选）" },
      sheets: { type: "array", description: "工作表数组，每项 {name,title,columns,rows,formulas,totals,freeze,autofilter,notes,chart}", items: { type: "object" } },
    }, required: ["path", "sheets"] } } },
];

/** JSON 协议降级模式下给模型看的工具说明（按用户开关动态生成） */
const TOOL_ARGS_TEXT: Record<string, string> = {
  read: '{"file_path":"src/index.ts","offset":1,"limit":2000}',
  write: '{"file_path":"src/index.ts","content":"完整文件内容"}',
  edit: '{"file_path":"src/index.ts","old_string":"被替换的原文","new_string":"替换为的新文","replace_all":false}',
  apply_patch: '{"input":"*** Begin Patch\\n*** Update File: src/index.ts\\n@@\\n-旧行\\n+新行\\n*** End Patch"}',
  glob: '{"pattern":"**/*.ts","path":"src"}',
  grep: '{"pattern":"TODO","path":"src","include":"*.ts"}',
  pwsh: '{"command":"npm run build","stdin":"可选标准输入（换行写 \\\\n）","background":false}',
  job_list: '{}',
  job_output: '{"job_id":"任务 id","wait":true,"timeout_ms":60000}',
  job_kill: '{"job_id":"任务 id","reason":"可选原因"}',
  todo_write: '{"todos":[{"content":"梳理大纲","status":"in_progress"},{"content":"写正文","status":"pending"}]}',
  ask_user_question: '{"questions":[{"id":"q1","question":"选哪种部署环境？","header":"部署环境","options":[{"label":"开发","description":"本地调试"},{"label":"生产","description":"正式上线"}],"multi_select":false}]}',
  web_search: '{"query":"关键词"}',
  web_fetch: '{"url":"https://example.com/page","max_chars":20000}',
  read_image: '{"file_path":"截图.png","detail":"high","question":"重点看左上角文字"}',
  present: '{"files":[{"path":"报告.docx","description":"季度经营分析报告"}]}',
  skill: '列 {"action":"list"}；读 {"action":"load","name":"技能名"}；存 {"action":"save","name":"技能名","category":"研发编码","content":"# 技能正文"}',
  office_edit: '{"path":"报告.docx","find":"旧文本","replace":"新文本"}；Excel 单元格 {"path":"报表.xlsx","sheet":"销售","cell":"B3","value":"100"}；PPT 指定页 {"path":"汇报.pptx","slide":2,"find":"旧","replace":"新"}',
  ppt_create: '{"path":"汇报.pptx","title":"标题","accent":"#2E6E5A","slides":[{"layout":"title","title":"标题","subtitle":"副标题"},{"layout":"toc","bullets":["第一部分","第二部分"]},{"layout":"content","title":"页标题","bullets":["要点1","要点2"]},{"layout":"end","title":"谢谢观看"}]}',
  ppt_add_slide: '{"path":"已有.pptx","slide":{"layout":"content","title":"页标题","bullets":["要点"]}}',
  doc_create: '{"path":"报告.docx","title":"报告","sections":[{"heading":"一、背景","text":"..."},{"heading":"二、数据","table":{"headers":["指标","数值"],"rows":[["收入","100"]]}}]}',
  xlsx_create: '{"path":"报表.xlsx","sheets":[{"name":"销售","columns":[{"header":"月份","width":12},{"header":"收入","format":"currency"}],"rows":[["1月",12000]],"totals":true,"chart":{"type":"bar","title":"收入趋势","value_col":1}}]}',
};
/** 参数样例：用于把「正确写法」直接示范给模型（而不是只说缺了什么） */
function sampleValue(spec: any): any {
  switch (String(spec?.type || "")) {
    case "number": case "integer": return 1;
    case "boolean": return true;
    case "array": return [];
    case "object": return {};
    default: return "文本";
  }
}
function exampleFor(schema: any): string {
  const props = schema?.function?.parameters?.properties || {};
  const required: string[] = schema?.function?.parameters?.required || [];
  const out: Record<string, any> = {};
  for (const k of required) out[k] = sampleValue(props[k]);
  return JSON.stringify(out);
}

/** 把模型常见的「字符串化参数」纠回 schema 声明的类型；纠不回来才算错 */
function coerceBySpec(v: any, spec: any): { value: any; ok: boolean } {
  const t = String(spec?.type || "");
  if (!t) return { value: v, ok: true };
  if (t === "string") {
    if (typeof v === "string") return { value: v, ok: true };
    if (typeof v === "number" || typeof v === "boolean") return { value: String(v), ok: true };
    return { value: v, ok: false };
  }
  if (t === "number" || t === "integer") {
    if (typeof v === "number" && Number.isFinite(v)) return { value: t === "integer" ? Math.trunc(v) : v, ok: true };
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      const n = Number(v);
      return { value: t === "integer" ? Math.trunc(n) : n, ok: true };
    }
    return { value: v, ok: false };
  }
  if (t === "boolean") {
    if (typeof v === "boolean") return { value: v, ok: true };
    if (v === "true" || v === 1) return { value: true, ok: true };
    if (v === "false" || v === 0) return { value: false, ok: true };
    return { value: v, ok: false };
  }
  if (t === "array") {
    let arr: any = v;
    if (typeof v === "string") {
      try { arr = JSON.parse(v); } catch { return { value: v, ok: false }; }
    }
    if (!Array.isArray(arr)) return { value: v, ok: false };
    if (!spec?.items) return { value: arr, ok: true };
    return { value: arr.map((x: any) => coerceBySpec(x, spec.items).value), ok: true };
  }
  if (t === "object") {
    let obj: any = v;
    if (typeof v === "string") {
      try { obj = JSON.parse(v); } catch { return { value: v, ok: false }; }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { value: v, ok: false };
    const props = spec?.properties || {};
    const out: any = { ...obj };
    for (const k of Object.keys(props)) {
      if (out[k] === undefined || out[k] === null) continue;
      out[k] = coerceBySpec(out[k], props[k]).value;
    }
    return { value: out, ok: true };
  }
  return { value: v, ok: true };
}

/**
 * 统一的调用前置校验：工具名存在 / arguments 是 JSON 对象 / 必填项齐全 / 类型可纠正。
 * 原生 function calling 与文本协议都走这里，保证每次调用只有两种结局：
 * 能执行，或得到一条「错在哪 + 正确写法」的可纠错信息，不会带着坏参数进工具体。
 */
export function normalizeToolArgs(name: string, raw: any): { args: Record<string, any>; error?: string } {
  const schema: any = TOOL_SCHEMAS.find((s: any) => s.function.name === name);
  if (!schema) {
    const names = TOOL_SCHEMAS.map((s: any) => s.function.name).join(", ");
    return {
      args: {},
      error: withMeta({ kind: "error", error: "未知工具" },
        `工具调用失败：不存在名为 ${name} 的工具。可用工具：${names}。请从这些工具里重新选择。`),
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      args: {},
      error: withMeta({ kind: "error", error: "arguments 不是对象", hint: exampleFor(schema) },
        `工具调用参数错误：${name} 的 arguments 必须是一个 JSON 对象。正确写法：${exampleFor(schema)}。请修正后重新调用。`),
    };
  }
  const args: Record<string, any> = { ...raw };
  const props = schema.function.parameters?.properties || {};
  const required: string[] = schema.function.parameters?.required || [];
  const missing = required.filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
  if (missing.length) return { args, error: paramError(name, missing, "缺少必填参数", exampleFor(schema)) };
  for (const k of Object.keys(props)) {
    if (args[k] === undefined || args[k] === null) continue;
    const r = coerceBySpec(args[k], props[k]);
    if (!r.ok) return { args, error: paramError(name, [k], `参数类型应为 ${props[k]?.type}`, exampleFor(schema)) };
    args[k] = r.value;
  }
  return { args };
}

export function isToolDisabled(cfg: Config, name: string): boolean {
  return (cfg.disabledTools || []).includes(name);
}
/**
 * 精简版工具 schema：小上下文模型（4K~8K）用。
 * 只去掉给人看的说明文字（description/title），参数名、类型、必填、枚举、嵌套结构全部保留，
 * 因此模型照样能把参数写对；体积通常降到原来的三分之一左右。
 */
export function compactToolSchemas(list: any[]): any[] {
  const strip = (node: any): any => {
    if (Array.isArray(node)) return node.map(strip);
    if (!node || typeof node !== "object") return node;
    const out: any = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "description" || k === "title" || k === "$schema" || k === "additionalProperties") continue;
      out[k] = strip(v);
    }
    return out;
  };
  return list.map((t: any) => {
    const fn = t?.function || {};
    // 工具名之后紧跟最少量的用途提示：一个词也要留，否则模型不知道何时该用它
    const head = String(fn.description || "").replace(/\s+/g, " ").split(/[.。;；]/)[0].slice(0, 48);
    return {
      type: "function",
      function: {
        name: fn.name,
        ...(head ? { description: head } : {}),
        parameters: strip(fn.parameters || { type: "object", properties: {} }),
      },
    };
  });
}

/**
 * 极小上下文（≤8K）模型只给核心工具：工具越多，小模型选错工具的概率越高。
 * 核心集覆盖「看、改、跑、问、交付」这几件事，其余工具需要时由核心工具组合完成。
 */
export const CORE_TOOL_NAMES = new Set([
  "read", "write", "edit", "apply_patch", "glob", "grep", "pwsh",
  "todo_write", "ask_user_question", "present", "skill",
  "job_list", "job_output", "job_kill",
]);

export function coreToolSchemas(list: any[]): any[] {
  return list.filter((t: any) => CORE_TOOL_NAMES.has(String(t?.function?.name || "")));
}

export function toolsView(cfg: Config): any[] {  return TOOL_SCHEMAS.map((s) => ({
    name: s.function.name,
    desc: s.function.description,
    enabled: !isToolDisabled(cfg, s.function.name),
  }));
}
export function toolsTextPrompt(cfg: Config): string {
  const lines = TOOL_SCHEMAS
    .filter((s) => !isToolDisabled(cfg, s.function.name))
    .map((s) => `- ${s.function.name}: ${TOOL_ARGS_TEXT[s.function.name] || "{}"} —— ${s.function.description}`);
  return "\n可用工具与参数（JSON 对象）：\n" + (lines.join("\n") || "（无可用工具）");
}

const DANGEROUS = /(rm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)|rd\s+\/s|rmdir\s+\/s|del\s+\/[sqf]|format\s+[a-z]:|Remove-Item\s+.*-Recurse|shutdown|diskpart|bcdedit|mkfs|dd\s+if=|reg\s+(add|delete)|taskkill\s+\/f|vssadmin|cipher\s+\/w|certutil\s+-del)/i;

/** 会改动文件系统的命令特征（用于「仅工作区」判断这条命令是否要碰到目录外） */
const WRITEY_CMD = /(?:^|[|;&\s(])(?:copy|copy-item|cp|move|move-item|mv|robocopy|xcopy|del|erase|rm|rmdir|remove-item|mkdir|new-item|ni|set-content|add-content|out-file|tee-object|rename-item|ren|attrib|icacls|takeown|reg\s+(?:add|delete)|new-itemproperty|set-itemproperty|expand-archive|compress-archive)\b|>>?\s*["']?(?:[A-Za-z]:[\\/]|\\\\)/i;

/** 从命令里抠出工作目录之外的绝对路径（只认盘符路径与 UNC，够用且不误伤相对路径） */
function outsidePathsInCommand(cmd: string, workdir: string): string[] {
  const hits = new Set<string>();
  const re = /(?:[A-Za-z]:[\\/]|\\\\[^\s"'|<>;]+)[^"'|<>;\r\n]*/g;
  for (const m of cmd.match(re) || []) {
    const raw = m.trim().replace(/[,\s]+$/, "");
    if (!raw || !path.isAbsolute(raw)) continue;
    try {
      if (outsideWorkdir(workdir, raw)) hits.add(path.normalize(raw));
    } catch { /* 忽略解析不了的路由 */ }
  }
  return [...hits].slice(0, 3);
}

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".jsonc", ".js", ".jsx", ".mjs", ".cjs",
  ".ts", ".tsx", ".vue", ".svelte", ".html", ".htm", ".css", ".scss", ".less", ".styl",
  ".py", ".pyw", ".rb", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".java",
  ".kt", ".kts", ".swift", ".php", ".pl", ".lua", ".sh", ".bash", ".bat", ".cmd", ".ps1",
  ".sql", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".env",
  ".xml", ".svg", ".csv", ".tsv", ".log", ".diff", ".patch", ".gitignore", ".dockerignore",
]);

function isTextFile(p: string): boolean {
  const ext = path.extname(p).toLowerCase();
  if (ext) return TEXT_EXT.has(ext);
  const base = path.basename(p).toUpperCase();
  return ["GITIGNORE", "DOCKERFILE", "MAKEFILE", "README", "LICENSE", "HOSTS", "CMakeLists"].some((x) => base.includes(x));
}

function decode(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

function resolvePath(wd: string, p: string): string {
  const abs = path.isAbsolute(p) ? p : path.join(wd, p);
  return path.normalize(abs);
}

function outsideWorkdir(wd: string, target: string): boolean {
  const rel = path.relative(path.resolve(wd), path.resolve(target));
  return rel.startsWith("..") || path.isAbsolute(rel);
}

/** 真实增删行数（LCS），大文件降级为长度差，避免 O(n*m) 爆内存 */
function lineDiff(before: string, after: string): { added: number; removed: number } {
  const a = before === "" ? [] : before.split(/\r?\n/);
  const b = after === "" ? [] : after.split(/\r?\n/);
  if (a.length * b.length > 4_000_000) {
    return { added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length) };
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const common = dp[0][0];
  return { added: b.length - common, removed: a.length - common };
}

/** 统计逻辑行数：末尾换行不额外算一空行，空文本为 0 行。 */
function logicalLines(text: string): number {
  if (!text.length) return 0;
  const breaks = (text.match(/\r\n|\r|\n/g) || []).length;
  return breaks + (/(?:\r\n|\r|\n)$/.test(text) ? 0 : 1);
}

function logAction(host: ToolHost, name: string, args: any, result: string, ok: boolean): void {
  try {
    const dir = path.join(host.baseDir, "logs");
    fs.mkdirSync(dir, { recursive: true });
    // 标准输入可能很长或含敏感信息，审计日志只保留规模摘要，不落原文。
    const safeArgs = name === "pwsh" && args && typeof args === "object" && typeof args.stdin === "string"
      ? { ...args, stdin: `[已省略 ${Buffer.byteLength(args.stdin, "utf8")} 字节 / ${logicalLines(args.stdin)} 行]` }
      : args;
    fs.appendFileSync(
      path.join(dir, "actions.log"),
      JSON.stringify({ ts: new Date().toISOString(), tool: name, args: safeArgs, ok, result: splitMeta(result).text.slice(0, 4000) }) + "\n",
      "utf-8",
    );
  } catch {
    /* 日志失败不影响工具 */
  }
}

function accessMode(host: ToolHost): string {
  return host.getConfig().accessMode || "full";
}

/** 访问限制的中文名（确认弹窗与系统提示共用一套说法） */
export function accessLabel(mode: string): string {
  return mode === "readonly" ? "只读" : mode === "workspace" ? "仅工作区" : "完全访问";
}

/**
 * 越界闸门：工作目录之外的访问是否放行。
 * - 完全访问：读越界直接放行；写越界仍要用户确认
 * - 仅工作区：读/写越界都要用户逐次确认，确认后照常执行（不再一律拒绝）
 * - 只读：写入在调用方更早的位置已被拒，这里只兜住读取
 * 每次确认只对当前这一次操作生效，不做记忆。
 */
async function outsideGate(host: ToolHost, p: string, op: "读取" | "写入" | "修改" | "删除" | "运行命令"):
  Promise<{ ok: boolean; msg?: string }> {
  if (!p || !outsideWorkdir(host.workdir, p)) return { ok: true };
  const mode = accessMode(host);
  if (mode === "full" && op === "读取") return { ok: true };
  const yes = await host.askConfirm(
    `越界${op}确认`,
    [
      `访问限制：${accessLabel(mode)}`,
      `Agent 想${op}工作目录之外的位置：`,
      "",
      p,
      "",
      `工作目录：${host.workdir}`,
      "放行只对这一次操作有效，下次越界会再问一次。",
    ].join("\n"),
  );
  if (yes) return { ok: true };
  return { ok: false, msg: `用户没有放行这次越界${op}：${p}` };
}

async function readFileTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.file_path ?? args.path ?? "");
  if (!rawPath.trim()) {
    return paramError("read", ["file_path"], "file_path 是空的，我没有拿到要读的文件路径", '{"file_path":"src/main.ts"}');
  }
  const p = resolvePath(host.workdir, rawPath);
  const gate = await outsideGate(host, p, "读取");
  if (!gate.ok) {
    return withMeta({ kind: "error", path: p, error: "越界读取未获放行" },
      `读取失败：${p} 在工作目录之外，用户没有放行这一次读取。可以改读工作目录内的路径，或请用户在对话框/首页调整访问限制。`);
  }
  if (!fs.existsSync(p)) {
    return withMeta({ kind: "error", path: p, error: "文件不存在" },
      `读取失败：文件不存在 ${p}。请检查 path 参数；相对路径基于工作目录 ${host.workdir}。`);
  }
  if (!fs.statSync(p).isFile()) {
    return withMeta({ kind: "error", path: p, error: "目标是目录不是文件" },
      `读取失败：${p} 是目录，不是文件。请传具体文件路径；目录用 glob 或 pwsh 的 dir 查看。`);
  }
  const ext = path.extname(p).toLowerCase();
  try {
    if (ext === ".pdf") {
      const pdfParse = require("pdf-parse");
      const data = await pdfParse(fs.readFileSync(p));
      const text = String(data.text || "");
      if (!text.trim()) return withMeta({ kind: "error", path: p, error: "PDF 无文本层" },
        `读取失败：${p} 没有可提取的文字（可能是扫描图片 PDF）。图片请用 read_image。`);
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    if (ext === ".docx") {
      const mammoth = require("mammoth");
      const data = await mammoth.extractRawText({ path: p });
      const text = String(data.value || "");
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    // 办公三件套：xlsx / pptx 提取为结构化纯文本（docx 走 mammoth）
    if (ext === ".xlsx" || ext === ".pptx") {
      const text = await officeReadText(p, ext);
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length, office: true },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    if (!isTextFile(p)) {
      return withMeta({ kind: "error", path: p, error: "非文本类文件" },
        `读取失败：${p} 不是文本类文件（扩展名 ${ext || "无"}），不能按文本读取。图片请改用 read_image；其他二进制文件不要尝试文本读取。`);
    }
    const all = decode(fs.readFileSync(p)).split(/\r?\n/);
    if (!all.length) return withMeta({ kind: "read", path: p, lines: 0 }, "(空文件)");
    const startArg = args.start_line === undefined || args.start_line === "" ? 1 : Number(args.start_line);
    const endArg = args.end_line === undefined || args.end_line === "" ? 0 : Number(args.end_line);
    if (!Number.isFinite(startArg) || startArg < 1) {
      return paramError("read", ["offset"], "offset 必须是大于等于 1 的整数", '{"file_path":"src/main.ts","offset":1}');
    }
    if (endArg && (!Number.isFinite(endArg) || endArg < startArg)) {
      return paramError("read", ["limit"], "limit 必须大于 0", '{"file_path":"src/main.ts","offset":10,"limit":50}');
    }
    if (startArg > all.length) {
      return withMeta({ kind: "error", path: p, error: "offset 超出文件行数" },
        `读取失败：${p} 共 ${all.length} 行，你传的 offset=${startArg} 超出行数。请把 offset 改到 1~${all.length} 之间。`);
    }
    const start = Math.floor(startArg);
    const end = Math.min(all.length, endArg ? Math.floor(endArg) : start + 1999);
    const numbered = all.slice(start - 1, end).map((l, i) => String(start + i).padStart(5, " ") + " | " + l).join("\n");
    const head = `文件：${p}（共 ${all.length} 行，本次第 ${start}-${end} 行）`;
    return withMeta(
      { kind: "read", path: p, lines: end - start + 1, startLine: start, endLine: end },
      head + "\n" + numbered + (end < all.length ? `\n...[共 ${all.length} 行，可用 start_line/end_line 继续读取]` : ""),
    );
  } catch (e: any) {
    return withMeta({ kind: "error", path: p, error: e?.message || String(e) }, "读取失败：" + (e?.message || String(e)));
  }
}

async function officeEditTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.path || "");
  if (!rawPath.trim()) return paramError("office_edit", ["path"], "path 是空的", '{"path":"报告.docx","find":"旧文","replace":"新文"}');
  const p = resolvePath(host.workdir, rawPath);
  if (accessMode(host) === "readonly") {
    return withMeta({ kind: "error", path: p, error: "只读模式禁止修改" },
      "修改失败：当前为只读模式，请用户切换到「完全访问」或「仅工作目录」后重试。");
  }
  const gate = await outsideGate(host, p, "修改");
  if (!gate.ok) {
    return withMeta({ kind: "error", path: p, error: "越界修改未获放行" },
      `修改失败：${p} 在工作目录之外，用户没有放行这一次修改。`);
  }
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    return withMeta({ kind: "error", path: p, error: "文件不存在" }, `修改失败：文件不存在 ${p}。`);
  }
  const ext = path.extname(p).toLowerCase();
  if (![".docx", ".xlsx", ".xlsm", ".pptx"].includes(ext)) {
    return paramError("office_edit", ["path"], `不支持修改 ${ext}，仅支持 .docx / .xlsx / .pptx`,
      '{"path":"数据.xlsx","cell":"B3","value":"新值"}');
  }
  const ops: OfficeOp[] = Array.isArray(args.ops) && args.ops.length
    ? args.ops
    : [{ find: args.find, replace: args.replace, sheet: args.sheet, cell: args.cell, value: args.value, slide: args.slide } as OfficeOp];
  if (!ops.some((o) => (o.find !== undefined && String(o.find).length) || (o.cell && o.value !== undefined))) {
    return paramError("office_edit", ["find/replace 或 cell/value"], "没有给出任何有效修改",
      '{"path":"报告.docx","find":"2025年","replace":"2026年"}');
  }
  try {
    const before = fs.statSync(p).size;
    const r = await officeEdit(p, ops);
    const after = fs.statSync(p).size;
    host.emit({ type: "artifact", kind: "change", source: "office_edit", path: p, size: after,
      name: path.basename(p), ext, added: 0, removed: 0, mode: "replace" });
    return withMeta({ kind: "edit", path: p, mode: "replace", added: 0, removed: 0, detail: r.detail },
      `已修改 ${p}：${r.changed} 处变更（${before}→${after} 字节）\n位置：${r.detail}\n原格式与样式已保留。`);
  } catch (e: any) {
    const msg = String(e?.message || "修改失败");
    const hint = /EBUSY|EPERM|EACCES/.test(msg)
      ? "文件可能正在 Office 里打开，请关闭该文件后重试。"
      : "请检查 find 是否与文档原文完全一致（可先用 read 读取）。";
    return withMeta({ kind: "error", path: p, error: msg }, `修改失败：${msg}。${hint}`);
  }
}

async function writeFileTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.path || "");
  if (!rawPath.trim()) {
    return paramError("write", ["file_path"], "file_path 是空的，我没有拿到要写的文件路径", '{"file_path":"src/main.ts","content":"..."}');
  }
  const p = resolvePath(host.workdir, rawPath);
  const mode = accessMode(host);
  if (mode === "readonly") {
    return withMeta({ kind: "error", path: p, error: "只读模式禁止写入" },
      "写入失败：当前为只读模式，禁止写文件。请用户在首页切换到「完全访问」或「仅工作目录」后重试。");
  }
  if (outsideWorkdir(host.workdir, p)) {
    const gate = await outsideGate(host, p, "写入");
    if (!gate.ok) {
      return withMeta({ kind: "error", path: p, error: "越界写入未获放行" },
        `写入失败：${p} 在工作目录之外，用户没有放行这一次写入。可以改写到工作目录内，或请用户在对话框里放宽访问限制。`);
    }
  }

  const hasOld = args.old_text !== undefined && String(args.old_text) !== "";
  const hasContent = args.content !== undefined;
  const writeHint = '正常写：{"file_path":"路径","content":"完整内容"}';

  if (!hasOld && !hasContent) {
    return paramError("write", ["content"], "没传 content，我不知道要写入什么", writeHint);
  }
  if (hasOld && hasContent) {
    return paramError("write", ["content", "old_text"], "同时传了 content 和 old_text，两种模式不能混用；局部替换请改用 edit 工具", writeHint);
  }

  if (hasOld) {
    const oldText = String(args.old_text);
    const newText = args.new_text === undefined || args.new_text === null ? "" : String(args.new_text);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "替换模式下文件不存在" },
        `替换写失败：文件 ${p} 不存在，替换模式不能创建新文件。如果要新建，请改用正常写模式 {"path":"${rawPath}","content":"..."}。`);
    }
    if (!isTextFile(p)) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "非文本类文件" },
        `替换写失败：${p} 不是文本类文件，不能做文本替换。请改用正常写模式覆盖文件。`);
    }
    const before = decode(fs.readFileSync(p));
    const count = before.split(oldText).length - 1;
    if (count === 0) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "old_text 未找到" },
        `替换写失败：在 ${p} 中找不到你传的 old_text。请把 old_text 原样复制自文件内容（注意空格、缩进、换行和全角半角），或改用正常写模式。`);
    }
    if (count > 1) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "old_text 匹配多处" },
        `替换写失败：old_text 在 ${p} 中匹配到 ${count} 处，无法确定改哪一处。请把 old_text 加长到包含足够上下文、保证唯一匹配后重试。`);
    }
    const after = before.replace(oldText, newText);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, after, "utf-8");
    const { added, removed } = lineDiff(before, after);
    host.emit({
      type: "artifact", kind: "change", source: "write", path: p,
      size: Buffer.byteLength(after, "utf-8"), name: path.basename(p), ext: path.extname(p).toLowerCase(),
      added, removed, mode: "replace",
    });
    const detail = `被替换的：\n${oldText}\n\n替换为的：\n${newText || "(空，表示删除)"}`;
    return withMeta(
      { kind: "edit", path: p, mode: "replace", added, removed, detail: detail.slice(0, 4000) },
      `已替换 ${p}（+${added} / -${removed} 行）\n${detail.slice(0, 3000)}`,
    );
  }

  const content = String(args.content ?? "");
  let before = "";
  if (fs.existsSync(p) && fs.statSync(p).isFile()) {
    try { before = isTextFile(p) ? decode(fs.readFileSync(p)) : ""; } catch { /* 忽略 */ }
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf-8");
  const size = Buffer.byteLength(content, "utf-8");
  const { added, removed } = lineDiff(before, content);
  host.emit({
    type: "artifact", kind: "change", source: "write", path: p, size,
    name: path.basename(p), ext: path.extname(p).toLowerCase(), added, removed, mode: "write",
  });
  return withMeta(
    { kind: "edit", path: p, mode: "write", added, removed, detail: content.slice(0, 4000) },
    `已写入 ${p}（${size} 字节，+${added} / -${removed} 行）\n写什么：\n${content.slice(0, 3000)}`,
  );
}

async function runCommandTool(host: ToolHost, args: any, signal?: AbortSignal): Promise<string> {
  const cmd = String(args.command || "");
  if (!cmd.trim()) {
    return paramError("pwsh", ["command"], "command 是空的，我没有拿到要执行的命令", '{"command":"npm run build"}');
  }

  const hasStdin = args.stdin !== undefined && args.stdin !== null;
  if (hasStdin && typeof args.stdin !== "string") {
    return paramError("pwsh", ["stdin"], "stdin 必须是字符串，不能传对象、数字或数组",
      '{"command":"python demo.py","stdin":"第一行\\n第二行\\n"}');
  }
  const stdinText = hasStdin ? args.stdin as string : "";
  const stdinBytes = Buffer.byteLength(stdinText, "utf-8");
  const stdinLines = logicalLines(stdinText);

  if (accessMode(host) === "readonly") {
    return withMeta({ kind: "error", command: cmd, error: "只读模式禁止执行命令" },
      "命令执行失败：当前为只读模式，禁止执行命令。请用户在首页切换到「完全访问」或「仅工作目录」后重试。");
  }
  // 仅工作区：命令明确要写到目录外的绝对路径时，先问一次（纯读取、相对路径不打扰）
  if (accessMode(host) === "workspace") {
    const outs = outsidePathsInCommand(cmd, host.workdir);
    if (outs.length && WRITEY_CMD.test(cmd)) {
      if (!(await outsideGate(host, outs[0], "运行命令")).ok) {
        return withMeta({ kind: "error", command: cmd, error: "越界命令未获放行" },
          `命令未执行：这条命令会改动工作目录之外的 ${outs[0]}，用户没有放行。请改到工作目录内操作。`);
      }
    }
  }

  // 同时检查命令与标准输入，避免通过 `node -` / `python -` 把危险脚本藏进 stdin。
  const dangerProbe = cmd + "\n" + stdinText;  if (DANGEROUS.test(dangerProbe)) {
    const stdinPreview = hasStdin ? "\n\n标准输入（预览）：\n" + stdinText.slice(0, 2000) : "";
    const ok = await host.askConfirm("危险命令确认", "Agent 想执行以下命令（命中危险操作规则）：\n\n" + cmd + stdinPreview + "\n\n是否允许执行？");
    if (!ok) {
      return withMeta({ kind: "error", command: cmd, error: "用户拒绝执行危险命令" },
        `命令执行失败：用户拒绝了这条危险命令：${cmd}。请改用安全的等价命令，或请用户手动执行。`);
    }
  }

  // 后台模式：立即返回任务 id，AI 结束当前回合；进程退出后系统自动通知续跑，不烧等待 token
  if (args.background === true) {
    const info = host.bgStart(cmd, hasStdin ? stdinText : undefined);
    return withMeta(
      { kind: "command", command: cmd, bgTaskId: info.id, exitCode: 0, detail: "后台任务已启动" },
      [
        `后台任务已启动：id=${info.id}`,
        `命令：${cmd}`,
        "你现在应立即结束本轮回复：不要再调用任何工具，也不要写长总结。",
        "任务完成后系统会自动把退出码与输出末尾发给你，届时再继续下一步。",
        "等待期间如需查看输出或提前终止，可用 job_output / job_kill（job_id=" + info.id + "）。",
      ].join("\n"),
    );
  }

  if (signal?.aborted) {
    return withMeta({ kind: "error", command: cmd, error: "任务已停止" }, "命令未执行：任务已被用户停止。");
  }
  return await new Promise<string>((resolve) => {
    const child = spawn(cmd, { shell: true, cwd: host.workdir, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // 输出上限：命令刷屏（比如循环打日志）时不能把主进程内存撑爆，超限部分直接丢弃
    const RAW_CAP = 5 * 1024 * 1024;
    let outBytes = 0;
    let errBytes = 0;
    let dropped = 0;
    let settled = false;
    let stdinError: Error | null = null;
    let cleanup: () => void = () => {};
    const finish = (text: string, meta: ToolMeta) => {
      if (settled) return;
      settled = true;
      try { cleanup(); } catch { /* 忽略 */ }
      resolve(withMeta(meta, text));
    };
    child.stdout?.on("data", (d: Buffer) => {
      if (outBytes + errBytes >= RAW_CAP) { dropped += d.length; return; }
      out.push(d); outBytes += d.length;
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (outBytes + errBytes >= RAW_CAP) { dropped += d.length; return; }
      err.push(d); errBytes += d.length;
    });

    // 即使没有 stdin 也要关闭它；读取 stdin 到 EOF 的命令才不会一直等到超时。
    const stdinStream = child.stdin;
    if (stdinStream) {
      stdinStream.on("error", (e: any) => {
        // 命令提前退出、不再读取输入属于正常竞态，不应把成功命令误判为失败。
        // Windows 上管道提前关闭有时表现为 EPIPE、EOF 或 write EOF。
        const code = String(e?.code || "");
        const message = String(e?.message || "");
        if (code === "EPIPE" || code === "EOF" || code === "ERR_STREAM_WRITE_AFTER_END" || /write EOF/i.test(message)) return;
        if (!stdinError) stdinError = e instanceof Error ? e : new Error(String(e));
      });
      try {
        stdinStream.end(hasStdin ? Buffer.from(stdinText, "utf-8") : undefined);
      } catch (e: any) {
        stdinError = e instanceof Error ? e : new Error(String(e));
        try { stdinStream.destroy(); } catch { /* 忽略 */ }
      }
    } else if (hasStdin) {
      stdinError = new Error("无法打开子进程标准输入");
    }

    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch { /* 忽略 */ }
      try { child.stdin?.destroy(); } catch { /* 忽略 */ }
      finish(`命令：${cmd}\n状态：超时（180 秒），已终止。`,
        { kind: "error", command: cmd, exitCode: null, error: "命令执行超时（180 秒）" });
    }, 180000);
    // 用户停止 / 上层超时：真正 kill 子进程，而不是让命令在后台偷偷跑完
    const onAbort = () => {
      if (settled) return;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 忽略 */ }
      try { child.stdin?.destroy(); } catch { /* 忽略 */ }
      finish(`命令：${cmd}\n状态：已被用户停止。`,
        { kind: "error", command: cmd, exitCode: null, error: "任务已停止" });
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => {
        clearTimeout(timer);
        try { signal.removeEventListener("abort", onAbort); } catch { /* 忽略 */ }
      };
    } else {
      cleanup = () => clearTimeout(timer);
    }
    child.on("error", (e) => {
      clearTimeout(timer);
      finish(`命令：${cmd}\n启动失败：${e.message}`,
        { kind: "error", command: cmd, exitCode: null, error: "命令启动失败：" + e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      let stdout = decode(Buffer.concat(out));
      let stderr = decode(Buffer.concat(err));
      if (stdout.length > 20000) stdout = stdout.slice(0, 20000) + "\n...[输出已截断]";
      if (stderr.length > 20000) stderr = stderr.slice(0, 20000) + "\n...[输出已截断]";
      if (stdinError) stderr += (stderr ? "\n" : "") + `[标准输入写入失败] ${stdinError.message}`;
      if (dropped) stderr += (stderr ? "\n" : "") + `[输出过大，已丢弃约 ${Math.round(dropped / 1024)} KB]`;
      const lines = [
        `命令：${cmd}`,
        hasStdin ? `标准输入：${stdinBytes} 字节 / ${stdinLines} 行` : "",
        `退出码：${code}`,
        `标准输出：\n${stdout.trim() || "(空)"}`,
        stderr.trim() ? `标准错误：\n${stderr.trim()}` : "",
      ].filter(Boolean).join("\n");
      finish(lines, {
        kind: "command",
        command: cmd,
        exitCode: code,
        error: stdinError
          ? "标准输入写入失败：" + stdinError.message
          : code === 0 ? undefined : `命令以非零退出码 ${code} 结束`,
        detail: stderr.trim() || stdout.trim(),
        ...(hasStdin ? { stdinBytes, stdinLines } : {}),
      });
    });
  });
}

const PPT_LAYOUTS = ["title", "toc", "content", "two_col", "quote", "end", "section", "stats", "table", "timeline", "image"];

function normalizeSlide(s: any): PptSlideSpec {
  const str = (v: any) => v === undefined || v === null ? undefined : String(v);
  const arr = (v: any, n: number) => Array.isArray(v) ? v.map((x: any) => String(x)).slice(0, n) : undefined;
  return {
    layout: (PPT_LAYOUTS.includes(String(s?.layout)) ? String(s.layout) : "content") as PptSlideSpec["layout"],
    title: str(s?.title), subtitle: str(s?.subtitle), bullets: arr(s?.bullets, 16),
    left: arr(s?.left, 10), right: arr(s?.right, 10), quote: str(s?.quote), author: str(s?.author), note: str(s?.note),
    kicker: str(s?.kicker), image: str(s?.image),
    stats: Array.isArray(s?.stats) ? s.stats.slice(0, 4).map((x: any) => ({ value: String(x?.value || ""), label: String(x?.label || ""), note: str(x?.note) })) : undefined,
    table: s?.table && Array.isArray(s.table.headers) ? {
      headers: s.table.headers.map((h: any) => String(h)).slice(0, 6),
      rows: (s.table.rows || []).slice(0, 8).map((r: any) => (Array.isArray(r) ? r : []).slice(0, 6).map((c: any) => String(c ?? ""))),
    } : undefined,
    timeline: Array.isArray(s?.timeline) ? s.timeline.slice(0, 6).map((x: any) => ({ date: String(x?.date || ""), title: String(x?.title || ""), desc: str(x?.desc) })) : undefined,
  };
}

function normalizeSection(s: any): DocSection {
  const str = (v: any) => v === undefined || v === null ? undefined : String(v);
  return {
    heading: str(s?.heading),
    level: ([1, 2, 3].includes(Number(s?.level)) ? Number(s.level) : 1) as 1 | 2 | 3,
    text: str(s?.text),
    bullets: Array.isArray(s?.bullets) ? s.bullets.map((b: any) => String(b)).slice(0, 40) : undefined,
    numbered: Array.isArray(s?.numbered) ? s.numbered.map((b: any) => String(b)).slice(0, 40) : undefined,
    quote: str(s?.quote), callout: str(s?.callout), page_break: !!s?.page_break,
    table: s?.table && Array.isArray(s.table.headers) ? {
      headers: s.table.headers.map((h: any) => String(h)).slice(0, 8),
      rows: (s.table.rows || []).slice(0, 200).map((r: any) => (Array.isArray(r) ? r : []).slice(0, 8).map((c: any) => String(c ?? ""))),
      widths: Array.isArray(s.table.widths) ? s.table.widths.map((w: any) => Number(w) || 1).slice(0, 8) : undefined,
    } : undefined,
  };
}

/** 写类工具：成功后向下一步注入「文件已变更」上下文（对齐 harness additionalContexts） */
const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "office_edit", "ppt_create", "ppt_add_slide", "doc_create", "xlsx_create"]);

export async function executeTool(host: ToolHost, name: string, args: any, signal?: AbortSignal): Promise<string> {
  let result = "";
  let ok = true;
  if (signal?.aborted) {
    return withMeta({ kind: "error", error: "任务已停止" }, "工具未执行：任务已被用户停止。");
  }
  if (isToolDisabled(host.getConfig(), name)) {
    result = withMeta({ kind: "error", error: "工具已被用户禁用" },
      `工具调用失败：${name} 已被用户禁用（可在左侧「工具」面板重新开启）。请换用其他工具完成这件事。`);
    ok = false;
    logAction(host, name, args, result, ok);
    return result;
  }
  // 统一前置校验：工具名 / 参数对象 / 必填项 / 类型纠偏，坏参数不进工具体
  const norm = normalizeToolArgs(name, args);
  if (norm.error) {
    result = norm.error;
    ok = false;
    logAction(host, name, args, result, ok);
    return result;
  }
  args = norm.args;
  try {
    switch (name) {
      case "read": {
        const offset = Math.max(1, Math.round(Number(args.offset) || 1));
        const limit = Math.min(Math.max(Math.round(Number(args.limit) || 2000), 1), 5000);
        result = await readFileTool(host, { path: args.file_path, start_line: offset, end_line: offset + limit - 1 });
        break;
      }
      case "write":
        result = await writeFileTool(host, { path: args.file_path, content: args.content });
        break;
      case "edit":
        result = await editTool(host, String(args.file_path || ""), String(args.old_string ?? ""), String(args.new_string ?? ""), !!args.replace_all);
        break;
      case "apply_patch":
        result = await applyPatchTool(host, String(args.input || ""));
        break;
      case "glob":
        result = await globTool(host, String(args.pattern || ""), String(args.path || ""));
        break;
      case "grep": {
        const grepRaw = String(args.path || "");
        const grepRoot = grepRaw.trim() ? resolvePath(host.workdir, grepRaw) : host.workdir;
        if (!(await outsideGate(host, grepRoot, "读取")).ok) {
          result = withMeta({ kind: "error", error: "越界读取未获放行" },
            `搜索失败：${grepRoot} 在工作目录之外，用户没有放行这一次读取。`);
          ok = false;
          break;
        }
        const r = await grepFilesTool(host.workdir, {
          pattern: String(args.pattern || ""),
          path: String(args.path || ""),
          ext: String(args.include || ""),
        });
        result = withMeta(r.meta, r.text);
        break;
      }
      case "pwsh":
        result = await runCommandTool(host, { command: args.command, stdin: args.stdin, background: args.background }, signal);
        break;
      case "job_list": {
        const list = host.bgList() as any[];
        result = list.length
          ? list.map((j) => `${j.id} [${j.status}] ${String(j.command || "").slice(0, 120)}`).join("\n")
          : "（暂无后台任务）";
        break;
      }
      case "job_output":
        result = await jobOutputTool(host, String(args.job_id || ""), !!args.wait, Number(args.timeout_ms) || 60000);
        break;
      case "job_kill": {
        const id = String(args.job_id || "");
        if (!id) { result = paramError("job_kill", ["job_id"], "job_id 是空的", '{"job_id":"任务 id"}'); ok = false; break; }
        const killed = host.bgKill(id);
        result = killed ? `已请求终止任务 ${id}` : `任务 ${id} 不存在或已结束`;
        break;
      }
      case "ask_user_question":
        result = await askUserQuestionTool(host, args);
        break;
      case "read_image":
        result = await readImageTool(host, args);
        break;
      case "present":
        result = await presentTool(host, args);
        break;
      case "skill":
        result = await skillTool(host, args);
        break;
      case "office_edit":
        result = await officeEditTool(host, args);
        break;
      case "web_search": {
        const q = String(args.query || "").trim();
        // 空 query 会让多个搜索引擎轮询各等 20 秒，看起来像「正要动手却卡死」
        if (!q) {
          result = paramError("web_search", ["query"], "query 为空", '{"query":"摩尔质量 教案"}');
          ok = false;
          break;
        }
        result = await webSearch(q);
        break;
      }
      case "web_fetch": {
        const r = await fetchPage(String(args.url || ""), Math.min(Number(args.max_chars) || 20000, 60000));
        if (!r.ok) {
          result = withMeta({ kind: "error", error: r.error || "抓取失败" },
            `网页抓取失败：${r.error}。请检查 url 是否可公开访问（内网地址、需登录的页面抓不到），或改用 web_search 换来源。`);
          ok = false;
        } else {
          result = `【${r.title}】(${r.contentType}，${r.bytes} 字节)\n${r.text}`;
        }
        break;
      }
      case "ppt_create": {
        const rawPath = String(args.path || "");
        if (!rawPath.trim()) {
          result = paramError("ppt_create", ["path"], "path 是空的", '{"path":"汇报.pptx","title":"标题","slides":[{"layout":"title","title":"标题"}]}');
          ok = false;
          break;
        }
        const p = resolvePath(host.workdir, rawPath);
        if (accessMode(host) === "readonly") {
          result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式，禁止写文件。");
          ok = false;
          break;
        }
        if (!(await outsideGate(host, p, "写入")).ok) {
          result = withMeta({ kind: "error", path: p, error: "越界写入未获放行" }, `创建失败：${p} 在工作目录之外，用户没有放行这一次写入。`);
          ok = false;
          break;
        }
        if (!Array.isArray(args.slides) || !args.slides.length) {
          result = paramError("ppt_create", ["slides"], "slides 为空，至少要一页",
            '{"path":"汇报.pptx","title":"标题","slides":[{"layout":"title","title":"标题","subtitle":"副标题"},{"layout":"content","title":"页标题","bullets":["要点"]},{"layout":"end","title":"谢谢观看"}]}');
          ok = false;
          break;
        }
        try {
          const spec = {
            path: p,
            title: String(args.title || path.basename(rawPath, ".pptx")),
            author: args.author === undefined ? undefined : String(args.author),
            accent: args.accent === undefined ? undefined : String(args.accent),
            slides: (args.slides as any[]).slice(0, 60).map(normalizeSlide),
          };
          const r = await pptCreate(spec);
          host.emit({ type: "artifact", kind: "change", source: "ppt_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".pptx", added: r.slides, removed: 0, mode: "write" });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.slides, removed: 0, office: true },
            `已创建 PPT：${r.file}\n共 ${r.slides} 页（16:9）。建议流程：read 读回校对 → office_edit 微调文字 → 需要补页用 ppt_add_slide。`);
        } catch (e: any) {
          const msg = String(e?.message || e);
          result = withMeta({ kind: "error", path: p, error: msg },
            `PPT 创建失败：${msg}。` + (/已存在/.test(msg)
              ? "要加页请用 ppt_add_slide；要整体重做请先用 delete_file 删除旧文件。"
              : "请检查 slides 各页字段是否正确（layout 六选一，content 需要 title+bullets）。"));
          ok = false;
        }
        break;
      }
      case "ppt_add_slide": {
        const rawPath = String(args.path || "");
        const p = resolvePath(host.workdir, rawPath);
        if (!rawPath.trim() || !fs.existsSync(p) || !/\.pptx$/i.test(p)) {
          result = paramError("ppt_add_slide", ["path"], "path 必须指向已存在的 .pptx 文件", '{"path":"汇报.pptx","slide":{"layout":"content","title":"标题","bullets":["要点"]}}');
          ok = false;
          break;
        }
        if (accessMode(host) === "readonly") {
          result = withMeta({ kind: "error", error: "只读模式禁止修改" }, "追加失败：当前为只读模式。");
          ok = false;
          break;
        }
        if (!(await outsideGate(host, p, "修改")).ok) {
          result = withMeta({ kind: "error", path: p, error: "越界修改未获放行" }, `追加失败：${p} 在工作目录之外，用户没有放行这一次修改。`);
          ok = false;
          break;
        }
        // 模型常把版式字段直接平铺在顶层（没包进 slide）：平铺也认；
        // 但绝不能拿空对象追出一页空白——这是最常见的「PPT 里突然多一页空白」来源
        let rawSlide: any = args.slide;
        if (typeof rawSlide === "string") {
          try { rawSlide = JSON.parse(rawSlide); } catch { rawSlide = undefined; }
        }
        if (!rawSlide || typeof rawSlide !== "object" || Array.isArray(rawSlide)) {
          const flat: any = { ...args };
          delete flat.path; delete flat.accent; delete flat.slide;
          rawSlide = flat;
        }
        const hasContent = ["title", "subtitle", "bullets", "left", "right", "quote", "stats", "table", "timeline", "image", "kicker"]
          .some((k) => {
            const v = rawSlide[k];
            return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && String(v).trim() !== "";
          });
        if (!hasContent) {
          result = paramError("ppt_add_slide", ["slide"], "这一页没有任何内容（title/bullets/quote 全为空），会被追加成空白页",
            '{"path":"汇报.pptx","slide":{"layout":"content","title":"页标题","bullets":["要点1","要点2"]}}');
          ok = false;
          break;
        }
        try {
          const spec: PptSlideSpec = normalizeSlide(rawSlide);
          const r = await pptAppendSlide(p, spec, args.accent === undefined ? undefined : String(args.accent));
          host.emit({ type: "artifact", kind: "change", source: "ppt_add_slide", path: p, size: fs.statSync(p).size,
            name: path.basename(p), ext: ".pptx", added: 1, removed: 0, mode: "replace" });
          result = withMeta({ kind: "edit", path: p, mode: "replace", added: 1, removed: 0, office: true },
            `已在 ${path.basename(p)} 末尾追加第 ${r.index} 页（${spec.layout}：${spec.title || "无标题"}）。`);
        } catch (e: any) {
          result = withMeta({ kind: "error", path: p, error: e?.message || String(e) },
            `追加幻灯片失败：${e?.message || e}。`);
          ok = false;
        }
        break;
      }
      case "todo_write": {
        // 兼容不同模型的字段命名：content/title/text/task 都认，status 也认常见别名；
        // 归一化后若为空但模型确实传了条目，必须报错让它纠正，不能静默成功（否则会无限重试）。
        const rawList: any[] = Array.isArray(args.todos) ? args.todos
          : Array.isArray(args.tasks) ? args.tasks
            : Array.isArray(args.items) ? args.items : [];
        const statusMap: Record<string, string> = {
          todo: "todo", pending: "todo", open: "todo", waiting: "todo", queued: "todo",
          doing: "doing", in_progress: "doing", "in-progress": "doing", active: "doing", running: "doing",
          done: "done", complete: "done", completed: "done", finished: "done", closed: "done",
        };
        const norm: TaskItem[] = rawList.slice(0, 30)
          .map((t: any) => {
            const title = String(t?.content ?? t?.title ?? t?.text ?? t?.task ?? t?.name ?? "").trim();
            if (!title) return null;
            const st = statusMap[String(t?.status ?? "").toLowerCase()] || "todo";
            return { title: title.slice(0, 120), status: st as TaskItem["status"] };
          })
          .filter((t): t is TaskItem => !!t);
        if (!norm.length && rawList.length) {
          result = paramError("todo_write", ["todos"], "todos 里没有可用条目（每项必须含 content 与 status）",
            '{"todos":[{"content":"梳理大纲","status":"in_progress"}]}');
          ok = false;
          break;
        }
        host.setTasks(norm);
        result = norm.length ? `任务清单已更新：共 ${norm.length} 项` : "任务清单已清空";
        break;
      }
      case "doc_create": {
        const raw = String(args.path || "").trim();
        if (!raw || !/\.docx$/i.test(raw)) { result = paramError("doc_create", ["path"], "path 必须是以 .docx 结尾的路径", '{"path":"报告.docx","title":"报告","sections":[{"heading":"一、背景","text":"..."}]}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式。"); ok = false; break; }
        const p = resolvePath(host.workdir, raw);
        if (!(await outsideGate(host, p, "写入")).ok) { result = withMeta({ kind: "error", error: "越界写入未获放行" }, `创建失败：${p} 在工作目录之外，用户没有放行这一次写入。`); ok = false; break; }
        if (!Array.isArray(args.sections) || !args.sections.length) { result = paramError("doc_create", ["sections"], "sections 不能为空", '{"sections":[{"heading":"一、背景","text":"内容"}]}'); ok = false; break; }
        try {
          const sections = args.sections.slice(0, 80).map(normalizeSection);
          const r = await docCreate({
            path: p, title: String(args.title || path.basename(raw, ".docx")), subtitle: args.subtitle === undefined ? undefined : String(args.subtitle),
            author: args.author === undefined ? undefined : String(args.author), date: args.date === undefined ? undefined : String(args.date),
            accent: args.accent === undefined ? undefined : String(args.accent), cover: args.cover === undefined ? undefined : !!args.cover,
            toc: args.toc === undefined ? undefined : !!args.toc, header: args.header === undefined ? undefined : String(args.header),
            footer: args.footer === undefined ? undefined : String(args.footer), sections,
          });
          host.emit({ type: "artifact", kind: "change", source: "doc_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".docx", added: r.paragraphs, removed: 0, mode: "write", office: true });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.paragraphs, removed: 0, office: true },
            `已生成 Word 文档：${r.file}\n${r.sections} 个章节 / ${r.paragraphs} 段（含封面、目录域、页眉页脚与页码）。\n建议：用 read 回读校对；目录在 Word/WPS 中右键「更新域」生成页码。`);
        } catch (e: any) { result = withMeta({ kind: "error", path: p, error: e?.message || String(e) }, `Word 生成失败：${e?.message || e}`); ok = false; }
        break;
      }
      case "xlsx_create": {
        const raw = String(args.path || "").trim();
        if (!raw || !/\.xlsx$/i.test(raw)) { result = paramError("xlsx_create", ["path"], "path 必须是以 .xlsx 结尾的路径", '{"path":"报表.xlsx","sheets":[{"name":"数据","rows":[["A",1]]}]}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式。"); ok = false; break; }
        const p = resolvePath(host.workdir, raw);
        if (!(await outsideGate(host, p, "写入")).ok) { result = withMeta({ kind: "error", error: "越界写入未获放行" }, `创建失败：${p} 在工作目录之外，用户没有放行这一次写入。`); ok = false; break; }
        if (!Array.isArray(args.sheets) || !args.sheets.length) { result = paramError("xlsx_create", ["sheets"], "sheets 不能为空", '{"sheets":[{"name":"销售","columns":[{"header":"月份"}],"rows":[["1月"]]}]}'); ok = false; break; }
        try {
          const sheets: SheetSpec[] = args.sheets.slice(0, 20).map((s: any) => {
            const sh: SheetSpec = {
              name: String(s?.name || "Sheet"), title: s?.title === undefined ? undefined : String(s.title),
              columns: Array.isArray(s?.columns) ? s.columns.slice(0, 60).map((c: any) => ({
                header: String(c?.header || ""), width: Number(c?.width) || undefined,
                format: ["text", "number", "currency", "percent"].includes(String(c?.format)) ? c.format : "text",
              })) : undefined,
              rows: Array.isArray(s?.rows) ? s.rows.slice(0, 5000).map((r: any) => Array.isArray(r) ? r : []) : [],
              formulas: s?.formulas && typeof s.formulas === "object" ? s.formulas : undefined,
              totals: !!s?.totals, freeze: s?.freeze === undefined ? undefined : String(s.freeze), autofilter: s?.autofilter === undefined ? undefined : !!s.autofilter,
              notes: Array.isArray(s?.notes) ? s.notes.map((n: any) => String(n)).slice(0, 20) : undefined,
            };
            if (s?.chart && typeof s.chart === "object") {
              sh.chart = {
                type: (["bar", "line", "pie"].includes(String(s.chart.type)) ? String(s.chart.type) : "bar") as ChartType,
                title: String(s.chart.title || "图表"), value_col: Number(s.chart.value_col) || 0,
                category_col: s.chart.category_col === undefined ? undefined : Number(s.chart.category_col),
                anchor_col: s.chart.anchor_col === undefined ? undefined : Number(s.chart.anchor_col),
                anchor_row: s.chart.anchor_row === undefined ? undefined : Number(s.chart.anchor_row),
              };
            }
            return sh;
          });
          const r = await xlsxCreate({ path: p, title: args.title === undefined ? undefined : String(args.title), author: args.author === undefined ? undefined : String(args.author), accent: args.accent === undefined ? undefined : String(args.accent), sheets });
          host.emit({ type: "artifact", kind: "change", source: "xlsx_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".xlsx", added: r.sheets, removed: 0, mode: "write", office: true });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.sheets, removed: 0, office: true },
            `已生成 Excel：${r.file}\n${r.sheets} 个工作表 / ${r.charts} 个图表（含表头样式、冻结窗格、筛选、合计公式）。公式由 Excel 打开时自动计算。`);
        } catch (e: any) { result = withMeta({ kind: "error", path: p, error: e?.message || String(e) }, `Excel 生成失败：${e?.message || e}`); ok = false; }
        break;
      }
      default:
        result = withMeta({ kind: "error", error: "未知工具" },
          `工具调用失败：不存在名为 ${name} 的工具。请在系统提示列出的工具中选择。`);
        ok = false;
    }
  } catch (e: any) {
    result = withMeta({ kind: "error", error: e?.message || String(e) },
      `工具执行出错：${e?.message || String(e)}。请检查你传入的参数类型与必填项后重试。`);
    ok = false;
  }
  // 参数错误 / 权限错误 / 非零退出都要让模型看到失败，不能当成成功
  const parsed = splitMeta(result).meta;
  if (parsed?.kind === "error" || (parsed?.kind === "command" && parsed.exitCode !== 0)) ok = false;
  // 写类工具成功后注入一条上下文：对齐 harness 的 additionalContexts，
  // 让模型下一步知道磁盘已被改动，验证/引用都以最新内容为准。
  if (ok && parsed?.kind !== "error" && WRITE_TOOLS.has(name)) {
    const target = String((args && (args.path || args.file_path)) || parsed?.path || "").trim();
    if (target) host.addContext(`本轮已写入/修改：${target}。后续验证、引用或继续编辑请以磁盘最新内容为准。`);
  }
  logAction(host, name, args, result, ok);
  return result;
}

/** ===== harness 对齐工具实现 ===== */

/** 修改文件中的字面量文本（edit 工具）：replace_all=false 时要求唯一匹配 */
async function editTool(host: ToolHost, rawPath: string, oldS: string, newS: string, replaceAll: boolean): Promise<string> {
  if (!rawPath.trim()) {
    return paramError("edit", ["file_path"], "file_path 是空的", '{"file_path":"src/a.ts","old_string":"旧文本","new_string":"新文本"}');
  }
  if (!oldS.length) {
    return paramError("edit", ["old_string"], "old_string 不能为空", '{"file_path":"src/a.ts","old_string":"旧文本","new_string":"新文本"}');
  }
  const p = resolvePath(host.workdir, rawPath);
  const mode = accessMode(host);
  if (mode === "readonly") {
    return withMeta({ kind: "error", path: p, error: "只读模式禁止写入" }, "编辑失败：当前为只读模式。请切换到「仅工作目录」或「完全访问」后重试。");
  }
  if (outsideWorkdir(host.workdir, p)) {
    const gate = await outsideGate(host, p, "修改");
    if (!gate.ok) {
      return withMeta({ kind: "error", path: p, error: "越界修改未获放行" }, `编辑失败：${p} 在工作目录之外，用户没有放行这一次修改。`);
    }
  }
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    return withMeta({ kind: "error", path: p, error: "文件不存在" }, `编辑失败：文件不存在 ${p}。新建文件请用 write 工具。`);
  }
  if (!isTextFile(p)) {
    return withMeta({ kind: "error", path: p, error: "非文本文件" }, `编辑失败：${p} 不是文本类文件。`);
  }
  const before = decode(fs.readFileSync(p));
  const count = before.split(oldS).length - 1;
  if (count === 0) {
    return withMeta({ kind: "error", path: p, mode: "replace", error: "old_string 未找到" },
      `编辑失败：在 ${p} 中找不到 old_string。请从 read 结果里原样复制（注意空格、缩进、换行与全角半角）。`);
  }
  if (!replaceAll && count > 1) {
    return withMeta({ kind: "error", path: p, mode: "replace", error: "old_string 匹配多处" },
      `编辑失败：old_string 在 ${p} 中匹配到 ${count} 处。请加长到包含足够上下文保证唯一，或传 replace_all:true。`);
  }
  const after = replaceAll ? before.split(oldS).join(newS) : before.replace(oldS, newS);
  fs.writeFileSync(p, after, "utf-8");
  const { added, removed } = lineDiff(before, after);
  host.emit({
    type: "artifact", kind: "change", source: "edit", path: p,
    size: Buffer.byteLength(after, "utf-8"), name: path.basename(p), ext: path.extname(p).toLowerCase(),
    added, removed, mode: "replace",
  });
  return withMeta({ kind: "edit", path: p, mode: "replace", added, removed },
    `<path>${p}</path>\n<type>file</type>\n<content>\n已编辑文件：替换 ${replaceAll ? count : 1} 处\n</content>`);
}

/** 解析并执行 *** Begin Patch 补丁（apply_patch 工具） */
async function applyPatchTool(host: ToolHost, input: string): Promise<string> {
  const mode = accessMode(host);
  if (mode === "readonly") {
    return withMeta({ kind: "error", error: "只读模式禁止写入" }, "补丁失败：当前为只读模式。");
  }
  const rawLines = String(input || "").split(/\r?\n/);
  if (rawLines[0]?.trim() !== "*** Begin Patch") {
    return paramError("apply_patch", ["input"], "补丁必须以 *** Begin Patch 开头", '{"input":"*** Begin Patch\\n*** Add File: a.txt\\n+hello\\n*** End Patch"}');
  }
  const results: string[] = [];
  let i = 1;
  const abs = (rel: string) => resolvePath(host.workdir, rel.trim());
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("*** End Patch")) break;
    const add = /^\*\*\* Add File:\s*(.+)$/.exec(line);
    const del = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
    const upd = /^\*\*\* Update File:\s*(.+)$/.exec(line);
    if (!add && !del && !upd) { i++; continue; }
    if (add) {
      const p = abs(add[1]);
      const gateAdd = await outsideGate(host, p, "写入");
      if (!gateAdd.ok) return withMeta({ kind: "error", error: "越界写入未获放行" }, `补丁失败：${p} 在工作目录之外，用户没有放行这一次写入。`);
      const buf: string[] = [];
      i++;
      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        if (rawLines[i].startsWith("+")) buf.push(rawLines[i].slice(1));
        i++;
      }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, buf.join("\n") + (buf.length ? "\n" : ""), "utf-8");
      results.push(`新建 ${path.relative(host.workdir, p) || p}`);
      continue;
    }
    if (del) {
      const p = abs(del[1]);
      const gateDel = await outsideGate(host, p, "删除");
      if (!gateDel.ok) return withMeta({ kind: "error", error: "越界删除未获放行" }, `补丁失败：${p} 在工作目录之外，用户没有放行这一次删除。`);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      results.push(`删除 ${path.relative(host.workdir, p) || p}`);
      i++;
      continue;
    }
    // update
    if (!upd) { i++; continue; }
    const p = abs(upd[1]);
    if (!fs.existsSync(p)) return withMeta({ kind: "error", path: p, error: "文件不存在" }, `补丁失败：${p} 不存在，无法更新。`);
    const gateUpd = await outsideGate(host, p, "修改");
    if (!gateUpd.ok) return withMeta({ kind: "error", path: p, error: "越界修改未获放行" }, `补丁失败：${p} 在工作目录之外，用户没有放行这一次修改。`);
    let cur = decode(fs.readFileSync(p));
    i++;
    let moveTo = "";
    const hunks: string[][] = [];
    let hunk: string[] = [];
    while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
      const l = rawLines[i];
      if (l.startsWith("*** Move to:")) { moveTo = l.slice("*** Move to:".length).trim(); i++; continue; }
      if (l.startsWith("@@")) {
        if (hunk.length) hunks.push(hunk);
        hunk = [];
        i++;
        continue;
      }
      hunk.push(l);
      i++;
    }
    if (hunk.length) hunks.push(hunk);
    for (const h of hunks) {
      const oldBlock: string[] = [];
      const newBlock: string[] = [];
      for (const l of h) {
        if (l.startsWith("*** End of File")) continue;
        if (l.startsWith("+")) newBlock.push(l.slice(1));
        else if (l.startsWith("-")) oldBlock.push(l.slice(1));
        else if (l.startsWith(" ")) { oldBlock.push(l.slice(1)); newBlock.push(l.slice(1)); }
        else { oldBlock.push(l); newBlock.push(l); }
      }
      const needle = oldBlock.join("\n");
      if (!needle.length) continue;
      const at = cur.indexOf(needle);
      if (at < 0) {
        return withMeta({ kind: "error", path: p, error: "补丁上下文不匹配" },
          `补丁失败：${path.basename(p)} 中找不到这段上下文，未做任何修改。请先 read 该文件，按当前内容重写补丁。`);
      }
      cur = cur.slice(0, at) + newBlock.join("\n") + cur.slice(at + needle.length);
    }
    fs.writeFileSync(p, cur, "utf-8");
    if (moveTo) {
      const target = abs(moveTo);
      const gateMove = await outsideGate(host, target, "写入");
      if (!gateMove.ok) return withMeta({ kind: "error", error: "越界移动未获放行" }, `补丁失败：${target} 在工作目录之外，用户没有放行这一次移动。`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(p, target);
      results.push(`更新并移动 ${path.relative(host.workdir, target) || target}`);
    } else {
      results.push(`更新 ${path.relative(host.workdir, p) || p}`);
    }
  }
  if (!results.length) {
    return withMeta({ kind: "error", error: "补丁里没有可执行操作" }, "补丁未执行：里面没有 Add/Update/Delete 操作。");
  }
  return withMeta({ kind: "edit", path: abs(""), added: 0, removed: 0, detail: results.join("; ") },
    `<patch>\n${results.map((r) => `<file>${r}</file>`).join("\n")}\n</patch>`);
}

/** glob → 正则：支持 **、*、?，无 "/" 时按 basename 匹配 */
function globToRegex(pat: string): { re: RegExp; basename: boolean } {
  const basename = !pat.includes("/");
  let s = pat.replace(/\\/g, "/");
  let out = "^";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "*" && s[i + 1] === "*") {
      out += ".*";
      i++;
      if (s[i + 1] === "/") i++;
    } else if (c === "*") out += basename ? ".*" : "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  out += "$";
  return { re: new RegExp(out, "i"), basename };
}

/** 按 glob 模式找文件（glob 工具） */
async function globTool(host: ToolHost, pattern: string, rawPath: string): Promise<string> {
  if (!pattern.trim()) return paramError("glob", ["pattern"], "pattern 是空的", '{"pattern":"**/*.ts","path":"src"}');
  const root = rawPath.trim() ? resolvePath(host.workdir, rawPath) : host.workdir;
  if (!fs.existsSync(root)) return withMeta({ kind: "error", path: root, error: "目录不存在" }, `目录不存在：${root}`);
  if (!(await outsideGate(host, root, "读取")).ok) {
    return withMeta({ kind: "error", error: "越界读取未获放行" }, `查找失败：${root} 在工作目录之外，用户没有放行这一次读取。`);
  }
  const { re, basename } = globToRegex(pattern.replace(/\\/g, "/"));
  const skip = new Set(["node_modules", ".git", "dist", "out", "build", ".next", ".cache", "__pycache__", ".venv", "venv"]);
  const found: { rel: string; mtime: number }[] = [];
  const walk = (dir: string) => {
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(abs);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const target = basename ? path.basename(rel) : rel;
      if (re.test(target)) {
        let mtime = 0;
        try { mtime = fs.statSync(abs).mtimeMs; } catch { /* 忽略 */ }
        found.push({ rel, mtime });
      }
    }
  };
  walk(root);
  found.sort((a, b) => b.mtime - a.mtime);
  const list = found.slice(0, 500).map((x) => x.rel);
  if (!list.length) return `未找到匹配 ${pattern} 的文件（${root}）。`;
  return list.join("\n") + (found.length > 500 ? `\n… 另有 ${found.length - 500} 个未显示，请细化 pattern` : "");
}

/** 读取图片（read_image 工具） */
async function readImageTool(host: ToolHost, args: any): Promise<string> {
  const raw = String(args.file_path || "").trim();
  if (!raw) return paramError("read_image", ["file_path"], "file_path 是空的", '{"file_path":"图片.png"}');
  let p = "";
  if (/^https?:\/\//i.test(raw)) {
    const saved = await downloadImage(raw, host.workdir);
    if (!saved) return withMeta({ kind: "error", error: "图片下载失败" }, `读取图片失败：${raw} 下载失败或超时。`);
    p = saved;
  } else {
    p = resolvePath(host.workdir, raw);
    if (!(await outsideGate(host, p, "读取")).ok) {
      return withMeta({ kind: "error", error: "越界读取未获放行" }, `读取图片失败：${p} 在工作目录之外，用户没有放行这一次读取。`);
    }
  }
  if (!isSupportedImage(p)) return withMeta({ kind: "error", error: "格式不支持" }, `读取图片失败：${p} 不是支持的图片格式。`);
  const detail = (["low", "auto", "high"].includes(String(args.detail || "")) ? String(args.detail) : "auto") as DetailLevel;
  const img = loadImage(p, detail);
  if (!img) return withMeta({ kind: "error", error: "图片无法读取" }, `读取图片失败：${p} 无法读取或超过 25MB。`);
  const question = String(args.question || "").trim();
  return withMeta({ kind: "image", path: path.basename(p) },
    `${img.name}：${img.width}×${img.height} · ${detail} · 约 ${img.tokens} token` + (question ? `\n重点问题：${question}` : "") +
    "\nIMAGE_DATA:" + JSON.stringify({ images: [img], question }));
}

/** 声明交付物（present 工具） */
async function presentTool(host: ToolHost, args: any): Promise<string> {
  const files = Array.isArray(args.files) ? args.files : [];
  if (!files.length) return paramError("present", ["files"], "files 是空的", '{"files":[{"path":"报告.docx","description":"最终报告"}]}');
  const ok: string[] = [];
  for (const f of files) {
    const rel = String(f && f.path ? f.path : "").trim();
    if (!rel) continue;
    const p = resolvePath(host.workdir, rel);
    if (!fs.existsSync(p)) return withMeta({ kind: "error", path: p, error: "文件不存在" }, `交付失败：${p} 不存在，先把文件做出来再 present。`);
    ok.push(`<file path="${p}">${String(f.description || path.basename(p))}</file>`);
  }
  if (!ok.length) return paramError("present", ["files"], "没有有效文件", '{"files":[{"path":"报告.docx"}]}');
  host.emit({ type: "present", files: files.map((f: any) => ({ path: resolvePath(host.workdir, String(f.path || "")), description: String(f.description || "") })) });
  // 同步登记到产物面板：present 声明的交付物要能直接点开预览
  for (const f of files) {
    const p = resolvePath(host.workdir, String(f?.path || ""));
    try {
      host.emit({ type: "artifact", kind: "change", source: "present", path: p, size: fs.statSync(p).size,
        name: path.basename(p), ext: path.extname(p).toLowerCase() });
    } catch { /* 文件状态读取失败不影响交付 */ }
  }
  return `<presented>\n${ok.join("\n")}\n</presented>`;
}

/** 技能（skill 工具）：list / load / save */
async function skillTool(host: ToolHost, args: any): Promise<string> {
  const action = String(args.action || "list").toLowerCase();
  if (action === "list") {
    const all = listSkills(host.workdir);
    return all.length ? all.map((s: any) => `${s.name}${s.category ? ` [${s.category}]` : ""}${s.desc ? ` — ${s.desc}` : ""}`).join("\n") : "（暂无技能）";
  }
  const name = String(args.name || "").trim();
  if (!name) return paramError("skill", ["name"], "缺少技能名", '{"action":"load","name":"技能名"}');
  if (action === "load") {
    const s = readSkill(host.workdir, name);
    return s ? String(s) : `技能不存在：${name}。先用 action:"list" 查看可用技能。`;
  }
  if (action === "save") {
    const content = String(args.content || "");
    if (!content.trim()) return paramError("skill", ["content"], "content 是空的", '{"action":"save","name":"技能名","content":"正文"}');
    const r = saveCustomSkill(host.workdir, { name, category: String(args.category || ""), content });
    return r.ok ? `已保存技能：${r.name}` : `保存技能失败：${r.error || "未知错误"}`;
  }
  return paramError("skill", ["action"], "action 只能是 list/load/save", '{"action":"list"}');
}

/** 提问（ask_user_question 工具）：harness 的 questions 数组格式 */
async function askUserQuestionTool(host: ToolHost, args: any): Promise<string> {
  const qs = Array.isArray(args.questions) ? args.questions : [];
  if (!qs.length) return paramError("ask_user_question", ["questions"], "questions 是空的", '{"questions":[{"id":"q1","question":"选哪个？","options":[{"label":"A"},{"label":"B"}]}]}');
  const answers: any[] = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i] || {};
    const options = Array.isArray(q.options)
      ? q.options.map((o: any) => (typeof o === "string" ? o : String(o?.label || ""))).filter(Boolean)
      : [];
    const r = await host.askUser(String(q.question || ""), options, !!q.multi_select);
    answers.push({ id: String(q.id || `q${i + 1}`), selected: r.timeout ? [] : [r.text], timeout: r.timeout });
  }
  return JSON.stringify({ answers });
}

/** 读取后台任务输出，可选等待完成（job_output 工具） */
async function jobOutputTool(host: ToolHost, id: string, wait: boolean, timeoutMs: number): Promise<string> {
  if (!id.trim()) return paramError("job_output", ["job_id"], "job_id 是空的", '{"job_id":"任务 id"}');
  if (!host.bgList().some((j: any) => String(j.id) === id)) {
    return withMeta({ kind: "error", error: "任务不存在" }, `任务不存在：${id}。先用 job_list 查看任务 id。`);
  }
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 1000), 10 * 60_000);
  if (wait) {
    while (Date.now() < deadline) {
      const j: any = host.bgList().find((x: any) => String(x.id) === id);
      if (!j || String(j.status) !== "running") break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const out = host.bgOutput(id);
  const j: any = host.bgList().find((x: any) => String(x.id) === id);
  const status = j ? `${j.id} [${j.status}]${j.exitCode !== undefined && j.exitCode !== null ? ` exit ${j.exitCode}` : ""}` : `${id} [unknown]`;
  return (out === null || out === undefined ? "（暂无输出）" : String(out)) + "\n" + status;
}
