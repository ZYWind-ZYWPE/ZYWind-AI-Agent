/**
 * 云端账户：统一登录 + 积分模型通道。
 * 说明：
 * - 本机只保留两样东西：随机设备标识、系统级加密（DPAPI）后的登录令牌。
 *   用户名、邮箱、余额、模型清单、倍率、用量一律不落盘，启动后实时从服务端拉取。
 * - 模型/倍率/上下文/余额/用量全部由服务端下发，改服务端即生效。
 * - 错误信息统一泛化，不向前端泄漏上游细节；令牌不打印、不进日志。
 */
import { app } from "electron";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { encryptText, decryptText } from "./secrets";
import { normalizeRoute, type StreamResult } from "./llm";
import type { ChatMsg, ModelDef, Usage } from "./types";

/** 服务端入口（集中在一处，便于日后切换） */
const REMOTE = {
  auth: "https://auth.zyqf.dpdns.org",
  console: "https://console.zyqf.dpdns.org",
};

/** 个人中心站点（与上面 REMOTE.console 同源，供主进程打开浏览器用） */
export const CONSOLE_ORIGIN = REMOTE.console;

const DEVICE_PLATFORM = "windows";

/** 已知模型图标（与模型广场 /icons 同一批文件；服务端未下发 icon 时按模型 id 兜底） */
const KNOWN_ICONS: Record<string, string> = {
  zhipu: "zhipu.png", deepseek: "deepseek.ico", step: "step.svg", minimax: "minimax.ico",
  qwen: "qwen.png", longcat: "longcat.svg", mimo: "mimo.ico", claude: "claude.png",
  gemini: "gemini.svg", kimi: "kimi.png", openai: "openai.svg", xai: "xai.svg",
  nemotron3: "nemotron3.svg", nemotron35: "nemotron35.svg",
};

export class CloudError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 0, code = "") {
    super(message);
    this.name = "CloudError";
    this.status = status;
    this.code = code;
  }
}

/** 本地只允许存在：设备标识 + 系统加密后的登录令牌（不含任何业务数据） */
interface StoredAuth {
  v: number;
  deviceId: string;
  token?: string;      // "enc:<base64>"；无法加密时不写
  expiresAt?: number;
}

interface CloudAccountView {
  loggedIn: boolean;
  user: { id: string; username: string; email?: string; avatar?: string } | null;
  balancePoints: number;
  monthUsedPoints: number;
  deviceCount: number;
  expiresAt: number;
  membershipTier: string | null; // lite / pro / ultra；无会员为 null
  fastUnlocked: boolean;         // 高速线路（Pro/Ultra 会员专享）是否可用
}

function accountFile(): string {
  return path.join(app.getPath("userData"), "account.json");
}

function encrypt(text: string): string | null {
  if (!text) return "";
  try { return encryptText(text) || null; } catch { return null; }
}

function decrypt(stored: string): string {
  if (!stored) return "";
  return decryptText(stored);
}

export class CloudAccount {
  private token = "";
  private expiresAt = 0;
  private user: { id: string; username: string; email?: string; avatar?: string } | null = null;
  private deviceId = "";
  private balancePoints = 0;
  private monthUsedPoints = 0;
  private deviceCount = 0;
  private membershipTier: string | null = null;
  private fastUnlocked = false;
  private models: ModelDef[] = [];

  constructor(
    private hooks: {
      onAuthLost?: () => void;
      onQuota?: () => void;
      onModels?: (list: ModelDef[]) => void;
    } = {},
  ) {}

  /* ---------------- 本地凭据 ---------------- */

  load(): void {
    try {
      const p = accountFile();
      if (!fs.existsSync(p)) return;
      const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as StoredAuth & { user?: unknown };
      this.deviceId = String(raw.deviceId || "");
      if (raw.token) {
        const token = decrypt(raw.token);
        const exp = Number(raw.expiresAt || 0);
        if (token && exp > Date.now()) {
          this.token = token;
          this.expiresAt = exp;
        }
      }
      // 旧版本曾把用户信息写进本机，这里顺手清掉
      if (raw.user) this.persist();
    } catch {
      /* 损坏即按未登录处理 */
    }
    if (!this.deviceId || !/^[a-f0-9-]{16,64}$/i.test(this.deviceId)) this.deviceId = randomUUID();
  }

  private persist(): void {
    const data: StoredAuth = { v: 2, deviceId: this.deviceId };
    if (this.token) {
      const enc = encrypt(this.token);
      // 拿不到系统加密能力时不落盘，避免明文令牌留在磁盘
      if (enc !== null) {
        data.token = enc;
        data.expiresAt = this.expiresAt;
      }
    }
    try {
      fs.mkdirSync(path.dirname(accountFile()), { recursive: true });
      fs.writeFileSync(accountFile(), JSON.stringify(data), { encoding: "utf-8", mode: 0o600 });
    } catch {
      /* 写盘失败不影响本次使用 */
    }
  }

  private clearAuth(): void {
    this.token = "";
    this.expiresAt = 0;
    this.user = null;
    this.balancePoints = 0;
    this.monthUsedPoints = 0;
    this.deviceCount = 0;
    this.models = [];
    this.persist();
    this.hooks.onModels?.([]);
  }

  /* ---------------- 对外状态 ---------------- */

  get loggedIn(): boolean {
    return !!this.token && this.expiresAt > Date.now();
  }

  view(): CloudAccountView {
    return {
      loggedIn: this.loggedIn,
      user: this.loggedIn ? this.user : null,
      balancePoints: this.loggedIn ? this.balancePoints : 0,
      monthUsedPoints: this.loggedIn ? this.monthUsedPoints : 0,
      deviceCount: this.loggedIn ? this.deviceCount : 0,
      expiresAt: this.loggedIn ? this.expiresAt : 0,
      membershipTier: this.loggedIn ? this.membershipTier : null,
      fastUnlocked: this.loggedIn && this.fastUnlocked,
    };
  }

  cloudModels(): ModelDef[] {
    return this.models;
  }

  /* ---------------- 请求封装 ---------------- */

  private device() {
    // 首次启动读盘前已 init，但保险起见这里兜底生成，避免把空设备号发给服务端
    if (!this.deviceId || !/^[a-f0-9-]{16,64}$/i.test(this.deviceId)) this.deviceId = randomUUID();
    return { id: this.deviceId, name: "Windows 桌面端", platform: DEVICE_PLATFORM };
  }

  private async request(
    base: string,
    p: string,
    init: { method?: string; body?: any; auth?: boolean; timeout?: number } = {},
  ): Promise<any> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.auth !== false) {
      if (!this.token) throw new CloudError("请先登录账户", 401, "unauthorized");
      headers.Authorization = "Bearer " + this.token;
    }
    let resp: Response;
    try {
      resp = await fetch(base + p, {
        method: init.method || (init.body ? "POST" : "GET"),
        headers,
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(init.timeout ?? 20000),
      });
    } catch (e: any) {
      throw new CloudError("网络连接失败，请检查网络后重试");
    }
    let data: any = null;
    const text = await resp.text().catch(() => "");
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!resp.ok) {
      const detail = String(data?.detail || "").slice(0, 160);
      const code = String(data?.code || "");
      if (resp.status === 401) {
        const lost = !!this.token;
        this.clearAuth();
        if (lost) this.hooks.onAuthLost?.();
      }
      if (resp.status === 402) this.hooks.onQuota?.();
      throw new CloudError(detail || "服务暂时不可用（" + resp.status + "）", resp.status, code);
    }
    return data || {};
  }

  /* ---------------- 账户 ---------------- */

  /**
   * 桌面端登录：网页统一登录 → 回环回调拿到授权码 → PKCE 换取会话。
   * 密码、验证码、人机验证全部在网页里完成，桌面端不接触任何凭据。
   */
  async exchangeDesktop(code: string, verifier: string): Promise<CloudAccountView> {
    const data = await this.request(REMOTE.auth, "/api/oauth/exchange", {
      body: { client_id: "desktop", code, code_verifier: verifier, device: this.device() },
      auth: false,
    });
    this.applySession(data);
    await this.refreshAll();
    return this.view();
  }

  private applySession(data: any): void {
    this.token = String(data?.token || "");
    this.expiresAt = Number(data?.expiresAt || 0) || Date.now() + 30 * 24 * 3600 * 1000;
    this.user = data?.user
      ? {
          id: String(data.user.id),
          username: String(data.user.username),
          email: data.user.email || undefined,
          avatar: data.user.avatar || undefined,
        }
      : null;
    this.persist();
  }

  /**
   * 桌面端免二次登录：用当前会话换一次性票据（60 秒、单次有效）。
   * 票据交给浏览器打开个人中心，长期令牌始终留在主进程内存里。
   */
  async consoleTicket(): Promise<string> {
    const data = await this.request(REMOTE.console, "/api/desktop/ticket", { method: "POST", body: {} });
    const ticket = String(data?.ticket || "");
    if (!ticket) throw new CloudError("登录票据获取失败，请稍后重试");
    return ticket;
  }

  async logout(): Promise<void> {
    if (this.token) {
      await this.request(REMOTE.auth, "/api/auth/logout", { method: "POST", body: {} }).catch(() => {});
    }
    this.clearAuth();
  }

  async refreshAccount(): Promise<CloudAccountView> {
    if (!this.loggedIn) return this.view();
    const data = await this.request(REMOTE.console, "/api/account", { auth: true });
    if (data?.user) {
      this.user = {
        id: data.user.id,
        username: data.user.username,
        email: data.user.email || undefined,
        avatar: data.user.avatar || undefined,
      };
    }
    this.balancePoints = Number(data?.balancePoints || 0);
    this.monthUsedPoints = Number(data?.monthUsedPoints || 0);
    this.deviceCount = Number(data?.devices || 0);
    this.membershipTier = data?.membershipTier ? String(data.membershipTier) : null;
    this.fastUnlocked = !!data?.fastUnlocked;
    this.persist();
    return this.view();
  }

  /** 动态读取云端模型（倍率、上下文、线路全由服务端决定） */
  async refreshModels(): Promise<ModelDef[]> {
    if (!this.loggedIn) {
      this.models = [];
      this.hooks.onModels?.([]);
      return [];
    }
    const data = await this.request(REMOTE.console, "/api/models", { auth: true });
    if (typeof data?.balancePoints === "number") this.balancePoints = data.balancePoints;
    // 高速线路权限：Pro/Ultra 会员专享，随模型清单一起下发
    this.membershipTier = data?.tier ? String(data.tier) : null;
    this.fastUnlocked = !!data?.fastUnlocked;
    const list: any[] = Array.isArray(data?.models) ? data.models : [];
    this.models = list
      .filter((m: any) => m && m.id && m.name)
      .map((m: any) => {
        // 唯一模型列表：服务端每个模型只下发一条线路（会员自动高速）
        // 服务端下发过两种形状：老版本 routes:[...]（全部线路），新版本 route:{...} + routeIdx（单条线路）。
        // 两种都要认，否则新接口下 routes 为空 → 每个模型都「没有可用线路」，界面上就是所有模型全挂。
        const incoming: any[] = Array.isArray(m.routes) && m.routes.length
          ? m.routes
          : (m.route && typeof m.route === "object" ? [m.route] : []);
        const defIdx = Number.isInteger(m.routeIdx) ? Number(m.routeIdx) : 0;
        const routes = incoming.map((r: any, i: number) => ({
          ...normalizeRoute({
            provider: "cloud",
            label: r?.label || "",
            base_url: "",
            api_key: "",
            model_name: String(r?.modelName || String(m.id) + "|" + i),
            max_input_chars: r?.max_input_chars ?? null,
          }),
          desc: r?.fast ? "高速线路" : "普通线路",
          fast: !!r?.fast,
          locked: !!r?.locked,   // 只有高速线路对非会员锁定；普通线路恒 false
          health: r?.health || null,
        }));
        return {
          id: "cloud:" + String(m.id),
          cloud: true,
          cloudId: String(m.id),
          // 默认线路：会员高速、非会员普通；用户可在下拉里改选同模型其它线路
          routeIdx: defIdx,
          name: String(m.name),
          // 真实图标：服务端下发相对路径则解析到个人中心同源；未下发时按模型 id 用已知图标兜底
          icon: (() => {
            const raw = String(m.icon || "").trim();
            if (raw) {
              return /^https?:\/\//i.test(raw) ? raw : REMOTE.console + "/" + raw.replace(/^\/+/, "");
            }
            const known = KNOWN_ICONS[String(m.id)];
            return known ? REMOTE.console + "/icons/" + known : "";
          })(),
          multiplier: typeof m.multiplier === "number" ? m.multiplier : 1,
          // 积分价格权重：客户端展示 = 倍率 × 权重（与模型广场 1:1 一致）
          inWeight: typeof m.inWeight === "number" ? m.inWeight : 1,
          outWeight: typeof m.outWeight === "number" ? m.outWeight : 1,
          contextLength: typeof m.contextLength === "number" ? m.contextLength : null,
          routes,
          rawRoutes: [],
        } as ModelDef;
      });
    this.hooks.onModels?.(this.models);
    return this.models;
  }

  async refreshAll(): Promise<CloudAccountView> {
    if (!this.loggedIn) return this.view();
    await Promise.all([
      this.refreshModels().catch(() => []),
      this.refreshAccount().catch(() => this.view()),
    ]);
    return this.view();
  }

  async redeem(code: string): Promise<any> {
    const data = await this.request(REMOTE.console, "/api/redeem", { body: { code } });
    if (typeof data?.balancePoints === "number") this.balancePoints = data.balancePoints;
    return { ok: true, points: Number(data?.points || 0), balancePoints: this.balancePoints };
  }

  async usage(page = 1, size = 20): Promise<any> {
    return await this.request(REMOTE.console, `/api/usage?page=${page}&size=${size}`, { auth: true });
  }

  async ledger(page = 1, size = 20): Promise<any> {
    return await this.request(REMOTE.console, `/api/ledger?page=${page}&size=${size}`, { auth: true });
  }

  async devices(): Promise<any[]> {
    const data = await this.request(REMOTE.console, "/api/devices", { auth: true });
    return Array.isArray(data?.devices) ? data.devices : [];
  }

  /** 额度包购买记录：始终实时读云端，不在本机留存 */
  async orders(): Promise<any[]> {
    const data = await this.request(REMOTE.console, "/api/orders", { auth: true });
    return Array.isArray(data?.orders) ? data.orders : [];
  }

  async revokeDevice(id: string): Promise<boolean> {
    await this.request(REMOTE.console, "/api/devices/revoke", { body: { id } });
    return true;
  }

  /* ---------------- 模型通道 ---------------- */

  /**
   * 云端流式对话（OpenAI 兼容 SSE）。
   * 服务端负责鉴权、限流与按 token 结算，这里只转发消息并读回增量。
   */
  async chat(o: {
    modelId: string;
    route: number;
    messages: ChatMsg[];
    effort?: string;
    signal: AbortSignal;
    onDelta: (t: string) => void;
    onReasoning: (t: string) => void;
    /** 任意分片（含 tool_calls 参数）到达：刷新空转看门狗，长工具参数不算卡死 */
    onActivity?: () => void;
    /** 原生函数调用：与服务端 OpenAI 兼容协议透传，模型能直接返回 tool_calls */
    tools?: any[];
  }): Promise<StreamResult> {
    if (!this.loggedIn) throw new CloudError("登录已过期，请重新登录", 401, "unauthorized");
    const body = {
      model: o.modelId,
      route: o.route,
      messages: o.messages,
      ...(o.effort && o.effort !== "default" ? { effort: o.effort } : {}),
      ...(o.tools && o.tools.length ? { tools: o.tools } : {}),
    };
    let resp: Response;
    try {
      resp = await fetch(REMOTE.console + "/api/ai/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer " + this.token,
          "x-request-id": randomUUID().replace(/-/g, ""),
        },
        body: JSON.stringify(body),
        signal: o.signal,
      });
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      throw new CloudError("网络连接失败，请稍后重试");
    }
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => "");
      let detail = "";
      try { detail = String(JSON.parse(text)?.detail || ""); } catch { /* 非 JSON 响应 */ }
      if (resp.status === 401) {
        this.clearAuth();
        this.hooks.onAuthLost?.();
        throw new CloudError("登录已过期，请重新登录", 401, "unauthorized");
      }
      if (resp.status === 402) {
        this.hooks.onQuota?.();
        throw new CloudError("积分不足，请先在账户面板兑换额度", 402, "insufficient_quota");
      }
      if (resp.status === 413) throw new CloudError(detail || "输入内容超过该线路长度上限", 413);
      if (resp.status === 429) throw new CloudError(detail || "请求过于频繁，请稍后再试", 429);
      throw new CloudError(detail || "云端模型暂时不可用（" + resp.status + "）", resp.status);
    }

    let content = "";
    let finishReason = "";
    const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
    /** 流式工具调用累加槽：同一 index 的 name/id/arguments 分片拼起来 */
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let rawAll = "";
    let sawData = false;
    for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
      o.onActivity?.();
      const text = decoder.decode(chunk as Buffer, { stream: true });
      buf += text;
      rawAll += text;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        sawData = true;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let obj: any;
        try { obj = JSON.parse(data); } catch { continue; }
        if (obj?.error) {
          throw new CloudError(String(obj.error.message || "云端返回异常").slice(0, 160));
        }
        if (obj?.usage) {
          usage.prompt_tokens = Number(obj.usage.prompt_tokens) || 0;
          usage.completion_tokens = Number(obj.usage.completion_tokens) || 0;
        }
        const choice = obj?.choices?.[0];
        if (choice?.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice?.delta;
        if (!delta) continue;
        // 各家思考字段名不统一（reasoning_content / reasoning / thinking / thought），挨个认
        const think = delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? delta.thought;
        if (think) o.onReasoning(typeof think === "string" ? think : String((think as any)?.text || ""));
        if (delta.content) {
          const piece = String(delta.content);
          content += piece;
          o.onDelta(piece);
        }
        if (Array.isArray(delta.tool_calls)) collectToolCalls(delta.tool_calls, calls);
      }
    }
    // 服务端偶发返回整段 JSON（非 SSE）：同样解析，避免整轮被当成空回复
    if (!sawData && rawAll.trim()) {
      try {
        const full = JSON.parse(rawAll);
        if (full?.usage) {
          usage.prompt_tokens = Number(full.usage.prompt_tokens) || usage.prompt_tokens;
          usage.completion_tokens = Number(full.usage.completion_tokens) || usage.completion_tokens;
        }
        const choice = full?.choices?.[0];
        if (choice?.finish_reason) finishReason = String(choice.finish_reason);
        const msg = choice?.message;
        if (msg?.content) {
          content += String(msg.content);
          o.onDelta(String(msg.content));
        }
        const wholeThink = msg?.reasoning_content ?? msg?.reasoning ?? msg?.thinking ?? msg?.thought;
        if (wholeThink) o.onReasoning(typeof wholeThink === "string" ? wholeThink : String((wholeThink as any)?.text || ""));
        if (Array.isArray(msg?.tool_calls)) collectToolCalls(msg.tool_calls, calls);
      } catch { /* 不是 JSON：按空回复处理 */ }
    }
    const toolCalls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, c]) => c.name)
      .map(([i, c]) => ({ id: c.id || "cloud_" + i, name: c.name, args: c.args || "{}" }));
    if (!usage.prompt_tokens && !usage.completion_tokens) {
      usage.prompt_tokens = Math.ceil(JSON.stringify(o.messages).length / 4);
      usage.completion_tokens = Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4);
    }
    return { content, toolCalls, usage, finishReason };
  }
}

/** 累加流式 tool_calls 分片：name 可能分多次到达，arguments 一定需要拼接 */
function collectToolCalls(list: any[], calls: Map<number, { id: string; name: string; args: string }>): void {
  for (const tc of list) {
    if (!tc) continue;
    const i = typeof tc.index === "number" ? tc.index : 0;
    const slot = calls.get(i) || { id: "", name: "", args: "" };
    if (tc.id) slot.id = String(tc.id);
    const fn = tc.function || {};
    if (fn.name) {
      const n = String(fn.name);
      if (!slot.name) slot.name = n;
      else if (n.startsWith(slot.name)) slot.name = n;
      else if (!slot.name.includes(n)) slot.name += n;
    }
    if (fn.arguments) slot.args += String(fn.arguments);
    calls.set(i, slot);
  }
}
