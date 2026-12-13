/** LLM 流式调用层：OpenAI 兼容 SSE + 思考流 + 原生 Function Calling */
import type { ChatMsg, NormalizedRoute, ToolCall, Usage } from "./types";

export function normalizeRoute(r: any): NormalizedRoute {
  const provider = String(r?.provider || "openai").toLowerCase();
  let baseUrl = String(r?.base_url || "");
  if (provider === "zhipu") baseUrl = "https://open.bigmodel.cn/api/paas/v4";
  return {
    label: String(r?.label || "线路"),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey: String(r?.api_key || ""),
    model: String(r?.model_name || ""),
    temperature: typeof r?.temperature === "number" ? r.temperature : 0.6,
    enableThinking: !!r?.enable_thinking,
    maxInputChars: r?.max_input_chars ?? null,
    effort: String(r?.effort || "default"),
    desc: provider === "zhipu"
      ? "智谱官方直连"
      : (baseUrl || "").includes("nvidia")
        ? "NVIDIA 官方"
        : provider === "openai" ? "OpenAI 兼容" : provider,
  };
}

/** 推理等级 → 请求参数：关闭/默认确定生效；low/medium/high 附带 reasoning_effort（上游支持才生效） */
export function applyEffort(body: any, route: { enableThinking: boolean; effort?: string }): void {
  const effort = String(route.effort || "default");
  if (effort === "off") {
    // 关闭思考：混合推理模型（智谱/Qwen 风格）显式禁用
    if (route.enableThinking) body.thinking = { type: "disabled" };
    return;
  }
  if (effort === "default") {
    if (route.enableThinking) body.thinking = { type: "enabled" };
    return;
  }
  // low/medium/high/max：开启思考并附带档位
  if (route.enableThinking) body.thinking = { type: "enabled" };
  body.reasoning_effort = effort === "max" ? "high" : effort;
}

export interface StreamOpts {
  route: NormalizedRoute;
  messages: ChatMsg[];
  toolsSchema: any[] | null;
  signal: AbortSignal;
  onDelta: (t: string) => void;
  onReasoning: (t: string) => void;
  /** 收到任意字节（含 tool_calls 参数分片）都回调：用于刷新空转看门狗，长参数生成不算卡死 */
  onActivity?: () => void;
  /** 覆盖线路默认温度（按模型适配档位下发；不传沿用线路配置） */
  temperature?: number;
  /** 是否下发推理等级参数：部分上游（本地小模型等）不认识 reasoning_effort，给了反而跑偏 */
  sendEffort?: boolean;
}

/**
 * 各家的「思考过程」字段名不统一：
 * reasoning_content（DeepSeek/Moonshot）、reasoning（OpenRouter 系）、thinking（GLM/Qwen 系）、
 * thought（部分 Gemini 兼容层）。这里统一识别，否则某些模型的思考面板会一直是空的。
 */
function reasoningOf(delta: any): string {
  if (!delta || typeof delta !== "object") return "";
  const v = delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? delta.thought;
  if (typeof v === "string") return v;
  // reasoning 偶尔是对象/数组（明细式思考），拼成纯文本
  if (Array.isArray(v)) return v.map((x: any) => (typeof x === "string" ? x : String(x?.text || x?.content || ""))).join("");
  if (v && typeof v === "object") return String((v as any).text || (v as any).content || "");
  return "";
}

/**
 * 流式展示过滤器：把模型写进正文的工具调用标记（@@TOOL{...}@@ 与 <tool_call>…</tool_call>）
 * 从上屏内容里隐藏。解析在 agent 层用完整正文做，这里只负责"用户看不到原始标记"。
 * 实现要点：不完整的开始标记前缀（如半截 "<tool_"）先扣留，确认不是标记后再放行。
 */
export class StreamToolFilter {
  private buf = "";
  /** 非空表示正在隐藏一段调用，值是等待中的结束标记 */
  private hiding = "";
  private static MARKS: { open: string; close: string }[] = [
    { open: "@@TOOL", close: "@@" },
    { open: "<tool_call>", close: "</tool_call>" },
    { open: "<tool-call>", close: "</tool-call>" },
    { open: "TOOL{", close: "" },   // 模型漏掉 @@ 前缀：按花括号深度隐藏整段调用
  ];
  /** 裸 TOOL{ 的隐藏进度 */
  private hidingBrace = false;
  private depth = 0;
  private inStr = false;
  private esc = false;

  push(t: string): string {
    this.buf += t;
    let out = "";
    for (;;) {
      if (this.hidingBrace) {
        let k = 0;
        for (; k < this.buf.length; k++) {
          const ch = this.buf[k];
          if (this.inStr) {
            if (this.esc) this.esc = false;
            else if (ch === "\\") this.esc = true;
            else if (ch === '"') this.inStr = false;
            continue;
          }
          if (ch === '"') this.inStr = true;
          else if (ch === "{") this.depth++;
          else if (ch === "}") {
            this.depth--;
            if (this.depth === 0) { k++; break; }
          }
        }
        this.buf = this.buf.slice(k);
        if (this.depth === 0) { this.hidingBrace = false; continue; }
        break;
      }
      if (this.hiding) {
        const ci = this.buf.indexOf(this.hiding);
        if (ci >= 0) {
          this.buf = this.buf.slice(ci + this.hiding.length);
          this.hiding = "";
          continue;
        }
        // 隐藏段内容一律丢弃；只扣留可能是结束标记前缀的尾部
        const keep = Math.min(this.buf.length, this.hiding.length - 1);
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      let bi = -1;
      let hit: { open: string; close: string } | null = null;
      for (const m of StreamToolFilter.MARKS) {
        const i = this.buf.indexOf(m.open);
        if (i >= 0 && (bi < 0 || i < bi)) { bi = i; hit = m; }
      }
      if (hit) {
        out += this.buf.slice(0, bi);
        this.buf = this.buf.slice(bi + hit.open.length);
        if (hit.close) this.hiding = hit.close;
        else { this.hidingBrace = true; this.depth = 1; this.inStr = false; this.esc = false; }
        continue;
      }
      // 没有完整开始标记：放行安全部分，扣留可能是标记前缀的尾部
      const hold = Math.min(this.buf.length, StreamToolFilter.MARKS[1].open.length - 1);
      out += this.buf.slice(0, this.buf.length - hold);
      this.buf = this.buf.slice(this.buf.length - hold);
      break;
    }
    return out;
  }

  /** 流结束：未闭合的隐藏段整体丢弃；扣留内容里若有半截开始标记则丢弃标记部分 */
  flush(): string {
    const tail = this.buf;
    const hiding = this.hiding;
    this.buf = "";
    this.hiding = "";
    if (!tail || hiding || this.hidingBrace) {
      this.hidingBrace = false;
      this.depth = 0;
      return "";
    }
    // 从后往前找“是开始标记前缀的后缀”，只丢弃那一段
    for (let i = 0; i < tail.length; i++) {
      const s = tail.slice(i);
      if (s && StreamToolFilter.MARKS.some((m) => m.open.startsWith(s))) {
        return tail.slice(0, i);
      }
    }
    return tail;
  }
}

export interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** 结束原因：stop / length（被 max_tokens 截断）/ tool_calls / 其它。对齐 harness 的 step 结束判定。 */
  finishReason: string;
}

/** 一次流式对话调用（不做重试，重试/切线由上层负责） */
export async function chatStream(o: StreamOpts): Promise<StreamResult> {
  const { route } = o;
  if (!route.baseUrl || !route.apiKey || !route.model) {
    throw new Error("模型线路配置不完整（base_url / api_key / model_name）");
  }
  const body: any = {
    model: route.model,
    messages: o.messages,
    stream: true,
    temperature: typeof o.temperature === "number" ? o.temperature : route.temperature,
    stream_options: { include_usage: true },
  };
  if (o.sendEffort !== false) applyEffort(body, route);
  if (o.toolsSchema && o.toolsSchema.length) body.tools = o.toolsSchema;

  const resp = await fetch(route.baseUrl + "/chat/completions", {
    method: "POST",
    signal: o.signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + route.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
    // 带上 HTTP 状态码：上层据此判断「可重试（429/5xx/换线路）」还是「请求本身有问题」
    const err: any = new Error("HTTP " + resp.status + " " + text.slice(0, 300));
    err.status = resp.status;
    throw err;
  }

  let content = "";
  let finishReason = "";
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const calls = new Map<number, { id: string; name: string; args: string }>();
  const decoder = new TextDecoder("utf-8");
  let buf = "";

  for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
    o.onActivity?.();
    buf += decoder.decode(chunk as Buffer, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let obj: any;
      try {
        obj = JSON.parse(data);
      } catch {
        continue;
      }
      if (obj.usage) {
        usage.prompt_tokens = obj.usage.prompt_tokens || 0;
        usage.completion_tokens = obj.usage.completion_tokens || 0;
      }
      const choice = obj.choices && obj.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = String(choice.finish_reason);
      const delta = choice.delta || {};
      const think = reasoningOf(delta);
      if (think) o.onReasoning(think);
      if (delta.content) {
        content += String(delta.content);
        o.onDelta(String(delta.content));
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const i = typeof tc.index === "number" ? tc.index : 0;
          const slot = calls.get(i) || { id: "", name: "", args: "" };
          if (tc.id) slot.id = tc.id;
          const fn = tc.function || {};
          if (fn.name) {
            if (!slot.name) slot.name = fn.name;
            else if (fn.name.startsWith(slot.name)) slot.name = fn.name;
            else if (!slot.name.includes(fn.name)) slot.name += fn.name;
          }
          if (fn.arguments) slot.args += fn.arguments;
          calls.set(i, slot);
        }
      }
    }
  }

  const toolCalls: ToolCall[] = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, c]) => ({ id: c.id || "call_" + i, name: c.name, args: c.args || "{}" }));

  if (!usage.prompt_tokens && !usage.completion_tokens) {
    // 上游没回 usage 时按字符量估算
    usage.prompt_tokens = Math.ceil(JSON.stringify(o.messages).length / 4);
    usage.completion_tokens = Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4);
  }
  return { content, toolCalls, usage, finishReason };
}

/** 非流式简短调用（用于上下文压缩摘要） */
export async function chatOnce(route: NormalizedRoute, messages: ChatMsg[]): Promise<string> {
  const r = await chatStream({
    route,
    messages,
    toolsSchema: null,
    signal: new AbortController().signal,
    onDelta: () => {},
    onReasoning: () => {},
  });
  return r.content;
}
