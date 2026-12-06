/**
 * 上下文用量：token 估算 + 模型最大上下文解析
 * 上限优先级：云端/自定义模型自带的上限 → 供应商 /models 自动读取 → 本地兜底表
 * 不再向本机任何模型清单文件回写。
 */
import type { NormalizedRoute } from "./types";

/** 粗略 token 估算：中文约 1 字/token，英文约 4 字符/token */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let n = 0;
  const cjk = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
  for (const ch of text) n += cjk.test(ch) ? 1 : 0.27;
  return Math.ceil(n);
}

/** 上限探测结果 */
export interface LimitInfo {
  max: number;        // 最大上下文 token
  source: "json" | "provider" | "fallback";
  label: string;      // 来源说明（展示用）
}

/** 本地兜底表：模型名关键字 → 上下文 token（仅在 JSON 与供应商都没给时使用） */
const FALLBACK: [RegExp, number][] = [
  [/glm-?4|zhipu/i, 200000],
  [/deepseek/i, 128000],
  [/step-?5/i, 256000],
  [/minimax/i, 200000],
  [/qwen/i, 200000],
  [/longcat/i, 256000],
  [/mimo/i, 128000],
  [/gpt-4o|gpt-4\.1/i, 128000],
  [/claude/i, 200000],
];
const DEFAULT_MAX = 128000;

function fallbackFor(model: string): number {
  for (const [re, n] of FALLBACK) if (re.test(model)) return n;
  return DEFAULT_MAX;
}

/** 云端模型未下发上下文上限时，按模型名做本地兜底（仅用于展示） */
export function guessContext(model: string): number {
  return fallbackFor(String(model || ""));
}

/**
 * 从供应商 /models 读取模型上下文上限。
 * 兼容 OpenAI 兼容接口的多种字段：context_length / max_context / max_tokens /
 * top_provider.context_length / top_provider.max_completion_tokens / max_model_len。
 */
export async function providerLimit(route: NormalizedRoute): Promise<number | null> {
  if (!route.baseUrl || !route.apiKey) return null;
  try {
    const resp = await fetch(route.baseUrl + "/models", {
      headers: { Authorization: "Bearer " + route.apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const j: any = await resp.json();
    const list: any[] = Array.isArray(j) ? j : (j.data || j.models || []);
    const hit = list.find((m: any) => {
      const id = String(m?.id || m?.name || "");
      return id === route.model || id.endsWith("/" + route.model) || route.model.endsWith("/" + id);
    });
    if (!hit) return null;
    const pick = (...vals: any[]): number | null => {
      for (const v of vals) {
        if (typeof v === "number" && v >= 100 && v <= 100000000) return Math.floor(v);
        if (typeof v === "string" && /^\d+$/.test(v) && Number(v) >= 100) return parseInt(v, 10);
      }
      return null;
    };
    return pick(
      hit.context_length, hit.contextLength, hit.max_context, hit.max_tokens,
      hit.max_input_tokens, hit.max_model_len,
      hit.top_provider?.context_length, hit.top_provider?.max_completion_tokens,
      hit.metadata?.context_length,
    );
  } catch {
    return null;
  }
}

/** 探测缓存：同一线路只请求一次 */
const probeCache = new Map<string, number | null>();
export function clearProbeCache(): void { probeCache.clear(); }

/**
 * 解析某线路的最大上下文。
 * configured：模型自带的上限（云端下发或用户自定义填写），有则直接用，不请求供应商。
 */
export async function resolveLimit(
  route: NormalizedRoute,
  configured: number | null,
): Promise<LimitInfo> {
  if (configured && configured > 0) {
    return { max: configured, source: "json", label: "模型自带上限" };
  }
  const key = route.baseUrl + "|" + route.model;
  if (probeCache.has(key)) {
    const cached = probeCache.get(key)!;
    if (cached) return { max: cached, source: "provider", label: "供应商自动读取（已缓存）" };
  } else {
    const detected = await providerLimit(route);
    probeCache.set(key, detected);
    if (detected) return { max: detected, source: "provider", label: "供应商自动读取" };
  }
  const fb = fallbackFor(route.model);
  return { max: fb, source: "fallback", label: "本地兜底值" };
}

/** 上限展示：128000 → 128.0K */
export function fmtK(n: number): string {
  return n >= 1000 ? (n / 1000).toFixed(1) + "K" : String(n);
}
