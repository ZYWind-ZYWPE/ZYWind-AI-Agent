/**
 * 出站消息配对整理：把内部 history 变成「协议合法」的 messages。
 *
 * 上游（OpenAI 兼容）对工具消息有硬性要求：
 *  - 每条 role:"tool" 必须带 tool_call_id，且这个 id 必须紧接在带该 id 的 assistant.tool_calls 之后；
 *  - assistant.tool_calls 里的每一个调用都必须有对应结果，缺一条就整条请求 400。
 * 历史上这些不变量被上下文压缩、中途停止、崩溃恢复、旧版本落盘脏数据反复破坏，
 * 表现出来就是「模型调用失败：上游异常 HTTP 400：tool 消息缺少 tool_call_id」。
 *
 * 这里的策略：**配对成立就发，配不齐就整批降级成纯文本**。
 * 宁可少一次工具上下文，也不能让整个回合因为格式问题直接断掉。
 */
import type { ChatMsg } from "./types";

const asText = (c: any): string => {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p: any) => (p && typeof p.text === "string" ? p.text : "")).join("");
  return "";
};

export function pairToolMessages(list: ChatMsg[]): ChatMsg[] {
  const out: ChatMsg[] = [];
  for (let i = 0; i < list.length; i++) {
    const m: any = list[i];
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      // 收集紧随其后的连续工具结果
      const results: any[] = [];
      let j = i + 1;
      while (j < list.length && (list[j] as any).role === "tool") {
        results.push(list[j]);
        j++;
      }
      // 只认 id 非空的调用
      const calls = m.tool_calls.filter((tc: any) => String(tc?.id || "").trim());
      const byId = new Map<string, any>();
      for (const r of results) {
        const id = String(r?.tool_call_id || "").trim();
        if (id && !byId.has(id)) byId.set(id, r);
      }
      const paired = calls.length > 0 && calls.length === m.tool_calls.length && calls.every((tc: any) => byId.has(String(tc.id)));
      if (paired) {
        out.push({ role: "assistant", content: m.content, tool_calls: calls } as ChatMsg);
        for (const tc of calls) {
          const r = byId.get(String(tc.id));
          out.push({ role: "tool", content: r.content, tool_call_id: String(tc.id) } as ChatMsg);
        }
      } else {
        const text = asText(m.content);
        if (text) out.push({ role: "assistant", content: m.content } as ChatMsg);
      }
      i = j - 1;
      continue;
    }
    // 走到这里的 tool 消息前面没有紧邻的调用（孤立结果）：不发
    if (m.role === "tool") continue;
    out.push({ role: m.role, content: m.content } as ChatMsg);
  }
  return out;
}
