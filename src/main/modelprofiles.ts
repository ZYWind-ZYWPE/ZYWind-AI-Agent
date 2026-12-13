/**
 * 按模型做适配：上下文档位、工具 schema 形态、图片能力、推理参数、单次输入上限。
 *
 * 为什么需要这张表：
 * - 云端下发的 contextLength 有几家是空的（Kimi / Grok / Gemini / GLM），旧逻辑一律按 128K 兜底，
 *   对 1M 上下文的模型来说等于提前压缩，白花钱还丢细节；对 4K 的本地小模型又完全不够。
 * - 本地 4K 小模型塞不下 3.5K token 的完整工具 schema，必须换成精简 schema，否则第一步就爆上下文。
 * - 纯文本模型（Nemotron / 本地 coder）收到图片只会 400，应该在本地就把图片摘掉，别浪费一次往返。
 *
 * 这张表只做「保守增强」：命中就用更准确的值，没命中就走原来的兜底，不会让任何模型变差。
 */

export interface ModelProfile {
  /** 命中的键（模型 id / 名称 / 线路模型名之一），仅用于排查与自验 */
  key: string;
  /** 上下文档位：仅在服务端/自定义没给 contextLength 时使用 */
  ctx?: number;
  /** 是否支持看图 */
  vision: boolean;
  /** 工具 schema 形态：full=完整描述；compact=去掉说明文字；core=精简 + 只给核心工具 */
  tools: "full" | "compact" | "core";
  /** 推理等级参数：auto=照常下发；none=不下发（不支持该参数的上游） */
  effort: "auto" | "none";
  /** 强制指定推理等级（如 MiniMax M3 只接受 disabled，必须强制 off 才能跑通） */
  effortForce?: string;
  /** 这条线路是否真的能用原生 function calling：false=从第一步就直接走文本协议，不再白试一次 */
  nativeTools: boolean;
  /** 覆盖线路默认温度（仅本地直连线路生效） */
  temperature?: number;
  /** 单次输入字符上限：本地预检，超了先压缩，避免服务端 413 */
  maxInChars?: number;
  /** 一句话说明这条适配做了什么 */
  tip: string;
}

/** 兜底档：与历史行为一致（128K、完整 schema、原样下发推理等级） */
const DEFAULT_PROFILE: ModelProfile = {
  key: "default",
  vision: true,
  tools: "full",
  effort: "auto",
  nativeTools: true,
  tip: "通用线路：完整工具 schema、128K 兜底上下文",
};

/**
 * 模型适配表。匹配用「云端 id / 展示名 / 线路模型名」拼起来的串，正则从左到右命中第一条。
 * 顺序有意义：越具体的写在越前面。
 */
const TABLE: { re: RegExp; profile: Omit<ModelProfile, "key"> }[] = [
  // ---------- 本地 / 自定义 ----------
  {
    // 本地 4K 上下文的量化小模型（GGUF / Ollama 等）
    re: /gguf|q4_k_m|q4|q5_k_m|q8_0|ollama/i,
    profile: {
      ctx: 4096,
      vision: false,
      tools: "core",
      effort: "none",
      nativeTools: true,
      temperature: 0.2,
      tip: "小上下文本地模型：只给 14 个核心工具的极简 schema（约 1.1K token）、摘掉图片与推理参数、温度 0.2",
    },
  },

  // ---------- 云端：主力模型 MiniMax（三家各一条，逐个适配） ----------
  {
    // MiniMax M4：服务端默认 thinking 可用，参数校验通过；只按 1M 窗口算账
    re: /minimax.*m4|m4.*minimax/i,
    profile: {
      ctx: 1000000,
      vision: true,
      tools: "full",
      effort: "auto",
      nativeTools: true,
      tip: "主力模型 M4：1M 窗口不提前压缩，原生工具调用与推理等级照常下发",
    },
  },
  {
    // MiniMax M3.1 Flash：同上，速度档，工具描述保持完整（上下文够，描述留着调用更准）
    re: /minimax.*m3[._-]?1|m3[._-]?1.*flash/i,
    profile: {
      ctx: 1000000,
      vision: true,
      tools: "full",
      effort: "auto",
      nativeTools: true,
      tip: "主力模型 M3.1 Flash：1M 窗口 + 完整工具描述，适合高频短任务",
    },
  },
  {
    // MiniMax M3：上游只接受 thinking.type = adaptive / disabled，
    // 服务端默认下发 enabled 会直接回 400「invalid params, invalid thinking.type」。
    // 必须强制 effort=off（映射成 disabled）才能跑通，否则这个模型 100% 不可用。
    re: /minimax.*m3(?!\s*[._-]?\s*1)|m3.*minimax/i,
    profile: {
      ctx: 1000000,
      vision: true,
      tools: "full",
      effort: "auto",
      effortForce: "off",
      nativeTools: true,
      tip: "主力模型 M3：强制关闭 thinking（上游只接受 adaptive/disabled，默认 enabled 会 400）",
    },
  },
  {
    // 兜底：将来新增的 MiniMax 型号
    re: /minimax/i,
    profile: {
      ctx: 1000000,
      vision: true,
      tools: "full",
      effort: "auto",
      nativeTools: true,
      tip: "1M 上下文：不再提前压缩，图片照常透传",
    },
  },
  {
    re: /nemotron/i,
    profile: {
      ctx: 1000000,
      vision: false,
      tools: "full",
      effort: "auto",
      nativeTools: true,
      tip: "1M 上下文纯文本模型：本地先摘掉图片，避免 400 往返",
    },
  },

  // ---------- 云端：Google Gemini（实测拿不到 tools，图片会 500） ----------
  {
    // 实测：带 tools 请求时 Gemini 直接回「我没有读取本地文件的工具」，说明这条通道传不到 tools；
    // 与其每轮白试一次、还把「我没有工具」上屏，不如从第一步就走文本协议。
    // 另外实测发图片会被上游网关打成 500，所以图片在本地摘掉，改成文字说明。
    re: /gemini/i,
    profile: {
      ctx: 1048576,
      vision: false,
      tools: "full",
      effort: "auto",
      nativeTools: false,
      tip: "Gemini：不走原生工具调用（通道传不到 tools），直接文本协议；图片本地摘除（上游网关 500）",
    },
  },

  // ---------- 云端：256K 档 ----------
  {
    re: /kimi|moonshot/i,
    profile: {
      ctx: 262144,
      vision: true,
      tools: "full",
      effort: "auto",
      tip: "256K 上下文：长文档不再被 128K 兜底误判为超限",
      nativeTools: true,
    },
  },
  {
    re: /grok/i,
    profile: {
      ctx: 262144,
      vision: true,
      tools: "full",
      effort: "auto",
      tip: "256K 上下文：按真实窗口计算用量",
      nativeTools: true,
    },
  },
  {
    re: /step/i,
    profile: {
      ctx: 204800,
      vision: true,
      tools: "full",
      effort: "auto",
      maxInChars: 200000,
      tip: "双线路（高速/普通）：窗口 200K、按 200000 字符预检输入，超限先压缩再发",
      nativeTools: true,
    },
  },

  // ---------- 云端：200K 档 ----------
  {
    re: /glm|zhipu|z-ai/i,
    profile: {
      ctx: 204800,
      vision: true,
      tools: "full",
      effort: "auto",
      tip: "200K 上下文：混合推理模型，推理等级照常下发",
      nativeTools: true,
    },
  },
  {
    re: /qwen|qwopus/i,
    profile: {
      ctx: 102400,
      vision: true,
      tools: "full",
      effort: "auto",
      maxInChars: 200000,
      tip: "100K 窗口 + 200000 字符输入上限：长会话更早给出压缩提示，超限先本地裁剪",
      nativeTools: true,
    },
  },
];

/** 模糊兜底：名字里带 vision 能力关键字时保持图片能力，其它一律按表外处理 */
export function profileFor(input: {
  cloudId?: string;
  modelId?: string;
  name?: string;
  routeModel?: string;
  routeMaxInChars?: number | null;
}): ModelProfile {
  const hay = [input.cloudId, input.modelId, input.name, input.routeModel]
    .filter(Boolean).join(" ").toLowerCase();
  for (const row of TABLE) {
    if (!row.re.test(hay)) continue;
    const p: ModelProfile = { key: String(row.re), ...row.profile };
    // 服务端下发的单条线路字符上限优先于表里的通用值
    if (input.routeMaxInChars && input.routeMaxInChars > 0) p.maxInChars = input.routeMaxInChars;
    return p;
  }
  return { ...DEFAULT_PROFILE, maxInChars: input.routeMaxInChars || undefined };
}
