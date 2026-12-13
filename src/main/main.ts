/** Electron 主进程入口 */
import { app, BrowserWindow, dialog, ipcMain, shell, Notification, Tray, Menu, nativeImage } from "electron";
import fs from "fs";
import path from "path";
import { loadConfig, saveConfig as persistConfig, userDataDir, effectiveWorkdir, type Config } from "./store";
import { ModelLibrary } from "./modelslib";
import { CloudAccount, CONSOLE_ORIGIN } from "./cloud";
import { openLoginWindow } from "./oauth";
import { Agent } from "./agent";
import { normalizeRoute } from "./llm";
import { seedSkills, longPath, dailyPath, memoryRoot, listSkills, readSkill, saveCustomSkill, deleteCustomSkill, safeSkillName } from "./memory";
import { listSessions, loadSession, saveSession } from "./sessions";
import { SKILL_CATEGORIES } from "./builtinSkills";
import type { CustomModelConf } from "./types";

// 自验专用：允许把 userData 指到临时目录，隔离真实用户配置
const userDataArg = process.argv.find((a) => a.startsWith("--user-data="));
if (userDataArg) {
  const dir = path.resolve(userDataArg.slice("--user-data=".length));
  try { fs.mkdirSync(dir, { recursive: true }); app.setPath("userData", dir); } catch { /* 忽略 */ }
}

// 自验模式不占用单实例锁，避免自动化环境中的锁文件权限影响界面测试。
const gotLock = process.argv.includes("--smoke") ? true : app.requestSingleInstanceLock();
/** 当前 Agent（退出前强制落盘用） */
/** 积分耗尽熔断：置位后立即终止所有在跑对话/清空队列，并阻断新的 AI 请求，直到充值后余额刷新为正 */
let quotaBlocked = false;
/** 界面语言（由渲染层同步，用于系统通知文案） */
let uiLang: "zh" | "en" = "zh";
/** 系统文件图标缓存：扩展名 → dataURL */
const fileIconCache = new Map<string, string>();
/** 系统托盘（右键：打开 / 退出） */
let tray: Tray | null = null;
/** 显式退出标志：点窗口关闭按钮只隐藏到托盘，只有托盘「退出」才真正退出 */
let quitting = false;
try { app.setAppUserModelId("com.zyqf.zywindaiagent"); } catch { /* 忽略 */ }
if (!gotLock) {
  app.quit();
} else {
  let win: BrowserWindow | null = null;
  let notifyRef: Notification | null = null;
  let lastNotifyAt = 0;
  let lastNotifyKind = "";
  /** Windows 右下角原生气泡：完成 / 异常 / 等待交互 */
  function notifyDesktop(kind: string, title: string, body: string): void {
    if (process.argv.includes("--smoke") || process.argv.includes("--smoke-task")) return;
    const now = Date.now();
    // 同类通知 1.5 秒内去重，避免连续提问刷屏
    if (kind === lastNotifyKind && now - lastNotifyAt < 1500) return;
    lastNotifyAt = now;
    lastNotifyKind = kind;
    if (!Notification.isSupported()) {
      try { win?.flashFrame(true); } catch { /* 忽略 */ }
      return;
    }
    const n = new Notification({ title, body: String(body || "").replace(/\s+/g, " ").slice(0, 120) });
    n.on("click", () => {
      if (!win || win.isDestroyed()) return;
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        win.flashFrame(false);
      } catch { /* 忽略 */ }
    });
    n.on("close", () => { if (notifyRef === n) notifyRef = null; });
    notifyRef = n;
    n.show();
  }
  function notifyForEvent(ev: any): void {
    const zh = uiLang === "zh";
    if (!ev) return;
    if (ev.type === "run_done") {
      if (ev.replyKey === "stopped") return;
      if (ev.replyKey === "modelFailed") {
        notifyDesktop("error", zh ? "任务异常中断" : "Task interrupted",
          (zh ? "模型调用失败：" : "Model call failed: ") + (ev.replyVars?.msg || ""));
        return;
      }
      const title = String(ev.title || "").trim();
      notifyDesktop("done", zh ? "任务完成" : "Task completed",
        zh ? (title ? `「${title}」任务已完成，点击进入主界面` : "任务已完成，点击进入主界面") : (title ? `"${title}" is complete. Click to open.` : "Task completed. Click to open."));
      return;
    }
    if (ev.type === "run_error") {
      notifyDesktop("error", zh ? "任务异常中断" : "Task interrupted", String(ev.msg || ""));
      return;
    }
    if (ev.type === "ask_request") {
      notifyDesktop("ask", zh ? "需要你回答一个问题" : "Your answer is needed", String(ev.question || ""));
      return;
    }
    if (ev.type === "confirm_request") {
      notifyDesktop("confirm", zh ? "需要你确认危险操作" : "Confirmation needed", String(ev.detail || ev.title || ""));
    }
  }
  let emit = (ev: any) => {
    try { notifyForEvent(ev); } catch { /* 通知失败不影响主流程 */ }
    // 充值/发放到账后余额刷新为正 → 自动解除积分熔断，恢复 AI 功能
    if (quotaBlocked && ev?.type === "cloud_account" && Number(ev?.account?.balancePoints || 0) > 0) {
      quotaBlocked = false;
    }
    if (win && !win.isDestroyed()) win.webContents.send("event", ev);
    // 云端模型每次任务结束刷新一次余额（服务端按 token 结算，前端只展示结果）
    if (ev?.type === "run_done" && cloud.loggedIn) {
      void cloud.refreshAccount()
        .then((account) => emit({ type: "cloud_account", account }))
        .catch(() => {});
    }
  };
  if (process.argv.includes("--smoke-task")) {
    const baseEmit = emit;
    emit = (ev: any) => {
      console.log("EVENT " + ev.type + " " + JSON.stringify(ev).slice(0, 300));
      if (ev.type === "run_done") {
        console.log("SMOKE_TASK_DONE " + JSON.stringify(ev.usage || {}));
        setTimeout(() => app.quit(), 1800);
      }
      baseEmit(ev);
    };
  }
  const cfg = loadConfig();
  // 未选择工作目录时回退到 文档\ZYWindAIAgent，不再默认选桌面/主目录
  const wd = effectiveWorkdir(cfg);
  try { fs.mkdirSync(wd, { recursive: true }); } catch { /* 忽略 */ }
  // 记忆目录：工作目录\.ZYWindAIAgent（工作目录确定后即创建）
  try { memoryRoot(wd); seedSkills(wd); } catch { /* 忽略 */ }
  // 迁移：旧版本曾把「桌面」当作默认工作目录写进会话 meta；统一视为「默认工作目录」
  try {
    const legacy = app.getPath("desktop").toLowerCase();
    const norm = (s: string) => String(s || "").replace(/[\\/]+$/, "").toLowerCase();
    for (const meta of listSessions(userDataDir())) {
      if (meta.workdir && norm(meta.workdir) === norm(legacy)) {
        const data = loadSession(userDataDir(), meta.id);
        if (data) { data.meta.workdir = ""; saveSession(userDataDir(), data); }
      }
    }
  } catch { /* 忽略 */ }

  const library = new ModelLibrary(() => {
    library.load(cfg);
    emit({ type: "models_updated" });
  });
  library.load(cfg);
  // 仅自验：--dev-models=<path> 显式传入本地模型清单；正式安装包不会带这个参数
  const devModelsArg = process.argv.find((x) => x.startsWith("--dev-models="));
  if (devModelsArg) {
    try {
      const p = path.resolve(devModelsArg.slice("--dev-models=".length));
      const data = JSON.parse(fs.readFileSync(p, "utf-8"));
      const list = (Array.isArray(data) ? data : data.models || []).filter((m: any) => m && m.id && m.name);
      library.setDevModels(list.map((m: any) => ({
        id: String(m.id),
        name: String(m.name),
        icon: m.icon || "",
        contextLength: Number(m.context_length) > 0 ? Math.floor(Number(m.context_length)) : null,
        routes: (m.routes || []).map(normalizeRoute),
        rawRoutes: m.routes || [],
      })));
    } catch (e: any) {
      console.log("DEV_MODELS_ERROR " + (e?.message || e));
    }
  }

  // 云端账户：本机只保留系统加密后的令牌；模型/倍率/余额全部动态读取
  let loginBusy = false;
  const cloud = new CloudAccount({
    onAuthLost: () => emit({ type: "cloud_auth_lost" }),
    onQuota: () => {
      // 积分耗尽：立刻熔断——停止当前对话、清空挂起队列、阻断后续所有 AI 调用，
      // 避免队列里的任务反复重试造成「白嫖」请求风暴；充值后余额刷新为正会自动解除。
      quotaBlocked = true;
      // 熔断：停掉所有 Agent（含后台会话）的在跑任务与挂起队列
      try { for (const x of new Set([...agentRegistry.values(), agent])) x.stop(); } catch { /* 忽略 */ }
      emit({ type: "cloud_quota" });
    },
    onModels: (list) => {
      library.setCloudModels(list);
      emit({ type: "models_updated" });
    },
  });
  /** 令牌解密依赖本机加密密钥，等 app ready 之后再读盘 */
  function bootstrapCloud(): void {
    cloud.load();
    if (cloud.loggedIn) {
      // 启动即读取云端最新模型清单与账户
      void cloud.refreshAll()
        .then((account) => emit({ type: "cloud_account", account }))
        .catch(() => { /* 网络异常时保持离线可用 */ });
    }
  }
  /** 云端模型清单每 2 小时静默刷新：服务端清单更新后，本地模型列表跟着更新 */
  function startCloudModelSync(): void {
    const timer = setInterval(() => {
      if (quotaBlocked || !cloud.loggedIn) return;
      void cloud.refreshAll()
        .then((account) => emit({ type: "cloud_account", account }))
        .catch(() => { /* 网络异常时保持现有清单 */ });
    }, 2 * 3600 * 1000);
    timer.unref();
  }

  /* ---------- 多 Agent 架构：每个会话一个 Agent 实例，任务后台继续跑 ----------
   * - agentRegistry：sessionId → Agent（会话落盘时登记；草稿 Agent 持久化后自动登记）
   * - agent 变量 = 当前「激活」的 Agent（界面正在看的会话）
   * - Agent 事件统一打标（sid=实例标识 / active=是否激活会话 / agentSession=会话 id），
   *   渲染层只全量处理激活会话的事件，后台会话只记录运行状态用于 tab 角标。 */
  let agentSeq = 0;
  const agentRegistry = new Map<string, Agent>();
  const agentTagMap = new WeakMap<Agent, string>();
  /** 当前「激活」的 Agent（界面正在看的会话）；任务运行中切换会话只换激活对象，任务继续在原 Agent 里跑 */
  let agent: Agent = null as any;
  function tagOf(x: Agent): string {
    let t = agentTagMap.get(x);
    if (!t) { t = "a" + (++agentSeq); agentTagMap.set(x, t); }
    return t;
  }
  function createAgent(startId?: string | null, asDraft = false): Agent {
    const ref: { cur: Agent | null } = { cur: null };
    const a = new Agent({
      emit: (ev) => {
        const cur = ref.cur;
        (ev as any).sid = cur ? tagOf(cur) : "";
        (ev as any).active = !!cur && cur === agent;
        (ev as any).agentSession = cur && !cur.draft ? cur.sessionId : "";
        // 草稿 Agent 第一次真正发消息后会落盘：这里把它登记进注册表
        if (cur && ev?.type === "session_changed" && ev.sessionId) agentRegistry.set(String(ev.sessionId), cur);
        emit(ev);
      },
      getWin: () => win,
      getConfig: () => cfg,
      library,
      cloud,
      baseDir: userDataDir(),
    }, startId, asDraft);
    ref.cur = a;
    if (!a.draft) agentRegistry.set(a.sessionId, a);
    return a;
  }
  function flushAllAgents(): void {
    const all = new Set<Agent>(agentRegistry.values());
    if (agent) all.add(agent);
    for (const x of all) { try { x.flushPersist(); } catch { /* 忽略 */ } }
  }
  agent = createAgent(undefined, false);
  agent.pruneCache();

  function readPreview(p: string): string {
    try {
      const buf = fs.readFileSync(p);
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
      catch { text = new TextDecoder("gbk").decode(buf); }
      return text.slice(0, 600) + (text.length > 600 ? "\n…[预览截断]" : "");
    } catch (e: any) {
      return "无法预览：" + e.message;
    }
  }

  /** 表单输入 → 自定义模型配置（用户不写 JSON，由这里生成结构） */
  function customFromInput(input: any): { entry: CustomModelConf | null; error: string } {
    const c = input || {};
    const kind: "local" | "cloud" = c.kind === "local" ? "local" : "cloud";
    const name = String(c.name || "").trim();
    const base_url = String(c.base_url || "").trim().replace(/\/+$/, "");
    let api_key = String(c.api_key || "").trim();
    const model_name = String(c.model_name || "").trim();
    // 本地 Ollama 不校验密钥：留空时用占位 key，保证 OpenAI 兼容请求仍能发出
    if (!api_key && kind === "local") api_key = "ollama";
    if (!name) return { entry: null, error: "请填写模型显示名称" };
    if (!/^https?:\/\//i.test(base_url)) return { entry: null, error: "API 地址需以 http:// 或 https:// 开头" };
    if (!api_key) return { entry: null, error: "请填写 API Key" };
    if (!model_name) return { entry: null, error: "请填写模型 ID" };
    const n = Number(c.context_length);
    // 图标只接受内置资源相对路径或本地上传图片的 data URL，避免写入任意字符串
    const iconRaw = String(c.icon || "").trim();
    const iconOk = /^(icons\/[a-z0-9._-]+\.svg|data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[a-z0-9+/=]+)$/i.test(iconRaw);
    const icon = iconOk ? iconRaw : (kind === "local" ? "icons/ollama.svg" : "icons/cube.svg");
    return {
      entry: {
        id: c.id ? String(c.id) : undefined,
        name, base_url, api_key, model_name,
        context_length: Number.isFinite(n) && n >= 1000 ? Math.floor(n) : null,
        kind, icon,
      },
      error: "",
    };
  }
  function applyCustomModels(): any[] {
    persistConfig(cfg);
    library.load(cfg);
    emit({ type: "models_updated" });
    return library.listView();
  }

  /** 是否必须先走 OOBE（自验模式跳过，便于自动化测界面） */
  function oobeNeeded(): boolean {
    if (process.argv.includes("--smoke") || process.argv.includes("--smoke-task")) return false;
    return !cloud.loggedIn;
  }

  ipcMain.handle("api", async (_e, method: string, args: any[]) => {
    const a = args || [];
    switch (method) {
      case "getState": {
        const st = agent.stateView();
        st.cloud = cloud.view();
        st.oobe = oobeNeeded();
        return st;
      }

      case "getContext":
        await agent.ensureLimit();
        return agent.contextView();

      case "compactNow":
        await agent.compactNow();
        return { ok: true, context: agent.contextView() };

      case "saveConfig": {
        const partial = a[0] || {};
        // 允许清空工作目录：清空 = 回退到默认目录，UI 显示「请选择工作目录」
        Object.assign(cfg, partial);
        if (partial.disableFC !== undefined) {
          agent.modeFC = partial.disableFC ? "json" : "native";
          // 用户手动取消「强制 JSON 协议」= 明确要求走原生调用：清掉自动降级留下的线路标记，
          // 否则勾选框关了、行为却还是文本协议，看着像开关坏了。
          if (!partial.disableFC) agent.clearFcMarks();
        }
        if (partial.workdir !== undefined) {
          const wd = effectiveWorkdir(cfg);
          try { fs.mkdirSync(wd, { recursive: true }); memoryRoot(wd); seedSkills(wd); } catch { /* 忽略 */ }
          agent.bindWorkdir(wd);
        }
        persistConfig(cfg);
        agent.pruneCache();
        return { ok: true };
      }

      case "setModel":
        agent.setModel(String(a[0]), Number(a[1]) || 0);
        return { ok: true };

      case "bgTaskList":
        return { ok: true, tasks: agent.bgList() };

      case "bgTaskOutput":
        return { ok: true, id: String(a[0] || ""), task: agent.bgList().find((t) => t.id === String(a[0] || "")) || null, output: agent.bgOutput(String(a[0] || "")) };

      case "bgTaskKill":
        return { ok: agent.bgKill(String(a[0] || "")) };

      case "setToolEnabled": {
        const name = String(a[0] || "");
        const enabled = !!a[1];
        cfg.disabledTools = (cfg.disabledTools || []).filter((x) => x !== name);
        if (!enabled) cfg.disabledTools.push(name);
        persistConfig(cfg);
        return { ok: true, tools: agent.stateView().tools };
      }

      case "send": {
        const text = String(a[0] || "").trim();
        if (!text) return { ok: false, error: "输入为空" };
        if (!cloud.loggedIn) return { ok: false, error: "请先登录云端账户" };
        // 积分耗尽熔断中：拒绝一切新消息，连同队列入口一起堵死，杜绝白嫖请求
        if (quotaBlocked) {
          emit({ type: "cloud_quota" });
          return { ok: false, error: "积分不足，请先在账户面板兑换额度后重试" };
        }
        // 任务执行中发来的消息不打断，挂起排队，当前任务结束后自动发送
        if (agent.running) return agent.enqueue(text, a[1]);
        agent.run(text, a[1]).catch((e: any) => emit({ type: "run_error", msg: e?.message || String(e) }));
        return { ok: true };
      }

      case "queueRemove": {
        return { ok: agent.removeQueueItem(Number(a[0])) };
      }

      case "queueReorder": {
        // 挂起任务拖动排序：把 from 位置的条目移到 to 位置
        return { ok: agent.reorderQueue(Number(a[0]), Number(a[1])) };
      }

      case "interject": {
        const text = String(a[0] || "").trim();
        if (!text) return { ok: false, error: "输入为空" };
        if (!cloud.loggedIn) return { ok: false, error: "请先登录云端账户" };
        if (quotaBlocked) return { ok: false, error: "积分不足，请先兑换额度" };
        // 插话不打断当前任务；若当前没有任务在跑，按普通消息发送
        if (!agent.running) {
          agent.run(text).catch((e: any) => emit({ type: "run_error", msg: e?.message || String(e) }));
          return { ok: true, sent: true };
        }
        return { ok: agent.interject(text), interjected: true };
      }

      case "stop":
        agent.stop();
        return { ok: true };

      case "askReply":
        return { ok: agent.replyAsk(String(a[0] || ""), a[1] || {}) };

      case "confirmReply":
        return { ok: agent.replyConfirm(String(a[0] || ""), !!a[1]) };

      case "newSession":
        // 运行中也可新建会话：新会话是新的 Agent 实例，原任务在后台继续
        if (agent.draft && !agent.running) {
          agent.newSession(); // 复用当前空闲草稿 Agent，避免点多次堆实例
        } else {
          agent = createAgent(null, true);
          agent.pruneCache();
        }
        agent.emitSession();
        persistConfig(cfg);
        return { ok: true };

      case "switchSession": {
        // 运行中也可切换：目标会话没有 Agent 就新建实例；原会话任务在后台继续跑
        const id = String(a[0] || "");
        let target = agentRegistry.get(id);
        if (!target) target = createAgent(id);
        if (target !== agent) {
          agent = target;
          // 注意：这里不再 persistConfig。构造/切换会把内存里的 workdir 跟到会话目录（工具、技能、
          // 产物路径都要用它），但「默认目录」是用户自己定的，不该被一次打开会话就改写落盘。
        }
        agent.emitSession(); // 以 active=true 的事件把目标会话状态推给渲染层
        return { ok: true };
      }

      case "renameSession":
        agent.renameSession(String(a[0] || ""), String(a[1] || ""));
        return { ok: true };

      case "deleteSession": {
        const id = String(a[0] || "");
        const t = agentRegistry.get(String(a[0] || ""));
        if (t?.running) return { ok: false, error: "该会话有任务正在执行，先停止再删除" };
        // 先摘掉注册表：否则被删会话的 Agent 会一直挂在映射里，之后再用同一 id 会复活旧数据
        agentRegistry.delete(id);
        const ok = agent.deleteSession(id);
        if (agent === t) {
          // 删掉的是当前会话：Agent 可能已接管另一个会话，保持「一个会话只有一个 Agent」，
          // 否则两个实例同时写同一个会话文件会导致对话分裂
          if (agent.draft) { /* 新草稿不登记 */ }
          else {
            const dup = agentRegistry.get(agent.sessionId);
            if (dup && dup !== agent) { agent = dup; agent.emitSession(); }
            else agentRegistry.set(agent.sessionId, agent);
          }
        }
        return { ok };
      }

      case "chooseWorkdir": {
        if (!win || win.isDestroyed()) return { ok: false };
        // a[0] = { bind?: boolean }：首页「新建任务」里选目录只改默认目录，不动已打开会话
        const opt: any = (a[0] && typeof a[0] === "object") ? a[0] : {};
        const bind = opt.bind !== false;
        const r = await dialog.showOpenDialog(win, {
          title: "选择工作目录",
          properties: ["openDirectory", "createDirectory"],
          defaultPath: cfg.workdir,
        });
        if (r.canceled || !r.filePaths[0]) return { ok: false };
        // 不绑定当前会话时：先把老会话现在实际用的目录钉住，避免它跟着全局默认值漂走
        if (!bind && !agent.draft) agent.pinWorkdir();
        cfg.workdir = r.filePaths[0];
        try {
          fs.mkdirSync(cfg.workdir, { recursive: true });
          memoryRoot(effectiveWorkdir(cfg)); seedSkills(effectiveWorkdir(cfg));
        } catch { /* 忽略 */ }
        // 草稿会话（还没发消息的新任务）才跟着走：它就是这次新建的任务
        if (bind || agent.draft) agent.bindWorkdir(cfg.workdir);
        persistConfig(cfg);
        return { ok: true, path: cfg.workdir, bound: bind || agent.draft };
      }

      case "setWorkdir": {
        const opt: any = (a[1] && typeof a[1] === "object") ? a[1] : {};
        const bind = opt.bind !== false;
        const p = String(a[0] || "").trim();
        if (!bind && !agent.draft) agent.pinWorkdir();
        cfg.workdir = p; // 允许清空：回退到默认工作目录
        const wd = effectiveWorkdir(cfg);
        try {
          fs.mkdirSync(wd, { recursive: true });
          memoryRoot(wd); seedSkills(wd);
        } catch { /* 忽略 */ }
        if (bind || agent.draft) agent.bindWorkdir(wd);
        persistConfig(cfg);
        return { ok: true };
      }

      case "openWorkdirFolder": {
        // 在文件管理器中打开指定工作目录（分组头一键打开用）；不传则用当前工作目录
        const p = a[0] ? String(a[0]) : effectiveWorkdir(cfg);
        try {
          if (fs.existsSync(p)) { await shell.openPath(p); return { ok: true }; }
        } catch { /* 忽略 */ }
        return { ok: false };
      }

      case "setAccessMode": {
        const mode = String(a[0] || "full");
        if (!["full", "workspace", "readonly"].includes(mode)) return { ok: false };
        cfg.accessMode = mode as Config["accessMode"];
        persistConfig(cfg);
        return { ok: true };
      }

      case "openSkill": {
        const name = String(a[0] || "");
        const p = path.join(memoryRoot(effectiveWorkdir(cfg)), "skills", safeSkillName(name) + ".md");
        if (fs.existsSync(p)) return { ok: !(await shell.openPath(p)) };
        // 内置技能没有实体文件，直接把正文返回给渲染层展示
        return { ok: false, builtin: true, content: readSkill(effectiveWorkdir(cfg), name) || "" };
      }

      case "getSkills":
        return { ok: true, skills: listSkills(effectiveWorkdir(cfg)), categories: SKILL_CATEGORIES };

      case "readSkill":
        return { ok: true, content: readSkill(effectiveWorkdir(cfg), String(a[0] || "")) || "" };

      case "saveSkill": {
        const input = a[0] || {};
        const r = saveCustomSkill(effectiveWorkdir(cfg), {
          name: String(input.name || ""),
          category: String(input.category || ""),
          desc: String(input.desc || ""),
          content: String(input.content || ""),
        });
        if (!r.ok) return r;
        seedSkills(effectiveWorkdir(cfg));
        emit({ type: "skills_updated" });
        return { ok: true, name: r.name, skills: listSkills(effectiveWorkdir(cfg)) };
      }

      case "deleteSkill": {
        const name = String(a[0] || "");
        const builtin = listSkills(effectiveWorkdir(cfg)).find((s) => s.name === name)?.builtin;
        if (builtin) return { ok: false, error: "内置技能不可删除" };
        const okDel = deleteCustomSkill(effectiveWorkdir(cfg), name);
        if (okDel) emit({ type: "skills_updated" });
        return { ok: okDel, skills: listSkills(effectiveWorkdir(cfg)) };
      }

      case "winMin":
        win?.minimize();
        return { ok: true };

      case "winMax":
        if (win?.isMaximized()) win.unmaximize(); else win?.maximize();
        return { ok: true };

      case "winClose":
        // 隐藏到托盘而不是退出；托盘右键菜单提供「退出竹影清风AI工作台」
        if (win && !win.isDestroyed()) win.hide();
        return { ok: true };

      case "setTitle":
        if (win && !win.isDestroyed()) win.setTitle(String(a[0] || "竹影清风AI工作台"));
        return { ok: true };

      case "setLang":
        uiLang = a[0] === "en" ? "en" : "zh";
        return { ok: true, lang: uiLang };

      case "refreshModels":
        library.load(cfg);
        emit({ type: "models_updated" });
        return { ok: true, models: library.listView() };

      case "testConnection": {
        const id = a[0] ? String(a[0]) : undefined;
        const routeIdx = a[1] !== undefined ? Number(a[1]) : undefined;
        const model = (id && library.getModel(id)) || library.currentRoute(cfg)?.model;
        const idx = routeIdx ?? (id ? 0 : library.currentRoute(cfg)?.routeIdx ?? 0);
        const route = model?.routes[Math.min(idx, model.routes.length - 1)];
        if (!route) return { ok: false, detail: "未找到模型线路" };
        if (model?.cloud) {
          if (!cloud.loggedIn) return { ok: false, detail: "未登录云端账户，请先登录" };
          const mult = model.multiplier ?? 1;
          return { ok: true, ms: 0, detail: `云端通道 · 倍率 ×${mult} · ${model.name}` };
        }
        const t0 = Date.now();
        try {
          const r = await fetch(route.baseUrl.replace(/\/+$/, "") + "/models", {
            headers: { Authorization: "Bearer " + route.apiKey },
            signal: AbortSignal.timeout(15000),
          });
          const body = await r.text();
          const count = (() => {
            try { return JSON.parse(body).data?.length ?? "?"; } catch { return "?"; }
          })();
          return { ok: r.ok, ms: Date.now() - t0, detail: `HTTP ${r.status} · 可用模型 ${count} 个 · ${route.label}` };
        } catch (e: any) {
          return { ok: false, ms: Date.now() - t0, detail: e?.message || String(e) };
        }
      }

      case "fetchProviderModels": {
        // 表单里点「读取模型列表」：按填入的地址和 Key 请求供应商 /models
        const baseUrl = String(a[0] || "").trim().replace(/\/+$/, "");
        const key = String(a[1] || "").trim();
        if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, detail: "API 地址需以 http:// 或 https:// 开头" };
        const t0 = Date.now();
        try {
          // 本地 Ollama 允许空 Key：空 Key 时不发 Authorization，避免个别网关拒绝空 Bearer
          const headers: Record<string, string> = {};
          if (key) headers.Authorization = "Bearer " + key;
          const r = await fetch(baseUrl + "/models", {
            headers,
            signal: AbortSignal.timeout(12000),
          });
          const text = await r.text();
          const ms = Date.now() - t0;
          if (!r.ok) return { ok: false, ms, detail: "HTTP " + r.status + " · " + text.slice(0, 120) };
          let ids: string[] = [];
          try {
            const j = JSON.parse(text);
            const arr = Array.isArray(j) ? j : j.data || [];
            ids = arr.map((x: any) => (typeof x === "string" ? x : x?.id)).filter((x: any) => !!x);
          } catch { /* 返回空列表，允许用户手填 */ }
          return { ok: true, ms, models: ids, detail: "HTTP 200 · 读到 " + ids.length + " 个模型" };
        } catch (e: any) {
          return { ok: false, ms: Date.now() - t0, detail: e?.message || String(e) };
        }
      }

      case "addCustomModel": {
        const { entry, error } = customFromInput(a[0]);
        if (!entry) return { ok: false, error };
        const id = "custom:" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        cfg.customModels = [...(cfg.customModels || []), { ...entry, id }];
        return { ok: true, id, models: applyCustomModels() };
      }

      case "updateCustomModel": {
        const id = String(a[0] || "");
        const { entry, error } = customFromInput(a[1]);
        if (!entry) return { ok: false, error };
        if (!(cfg.customModels || []).some((m) => m.id === id)) return { ok: false, error: "未找到该自定义模型" };
        cfg.customModels = cfg.customModels.map((m) => (m.id === id ? { ...entry, id } : m));
        return { ok: true, id, models: applyCustomModels() };
      }

      case "deleteCustomModel": {
        const id = String(a[0] || "");
        const before = (cfg.customModels || []).length;
        cfg.customModels = (cfg.customModels || []).filter((m) => m.id !== id);
        if (cfg.customModels.length === before) return { ok: false, error: "未找到该自定义模型" };
        return { ok: true, models: applyCustomModels() };
      }

      case "openPath":
        return { ok: !(await shell.openPath(String(a[0] || ""))) };

      case "openMemory":
        return { ok: !(await shell.openPath(a[0] === "daily" ? dailyPath(effectiveWorkdir(cfg)) : longPath(effectiveWorkdir(cfg)))) };

      case "previewFile":
        return { ok: true, text: readPreview(String(a[0] || "")) };

      case "fileIcon": {
        // 取系统按扩展名关联的真实文件图标（产物列表用）；结果按扩展名缓存
        const p = String(a[0] || "");
        const ext = path.extname(p).toLowerCase() || ".file";
        try {
          let url = fileIconCache.get(ext);
          if (!url) {
            // 文件存在时直接取；否则用临时占位名让系统仍按扩展名给图标
            let target = p;
            if (!fs.existsSync(target)) {
              target = path.join(app.getPath("temp"), "zywind_icon_probe" + ext);
              try { fs.writeFileSync(target, ""); } catch { /* 忽略 */ }
            }
            // large 取 48~256px 原始图标，渲染层再按容器缩放，避免 small(16px) 放大后模糊/锯齿
            const img = await app.getFileIcon(target, { size: "large" });
            url = img.toDataURL();
            fileIconCache.set(ext, url);
          }
          return { ok: true, url };
        } catch {
          return { ok: false };
        }
      }

      case "previewArtifact":
        return await agent.previewArtifact(String(a[0] || ""));

      /* ---------- 云端账户（统一登录 + 积分通道） ---------- */
      case "cloudState":
        return { ok: true, account: cloud.view() };

      /** OOBE：打开统一登录窗口，走 PKCE + 回环回调换取会话 */
      case "oobeLogin": {
        if (loginBusy) return { ok: false, error: "登录窗口已打开" };
        loginBusy = true;
        try {
          const out = await openLoginWindow(win);
          if (!out.ok || !out.code || !out.verifier) return { ok: false, error: out.error || "已取消登录" };
          const view = await cloud.exchangeDesktop(out.code, out.verifier);
          agent.ensureValidModel();
          emit({ type: "cloud_account", account: view });
          emit({ type: "models_updated" });
          emit({ type: "oobe_done", account: view });
          return { ok: true, account: view };
        } catch (e: any) {
          return { ok: false, error: e?.message || "登录失败" };
        } finally {
          loginBusy = false;
        }
      }

      /** 个人中心：凭桌面会话换一次性票据，浏览器打开后由服务端自动登录（票据不进日志） */
      case "openConsole": {
        if (!cloud.loggedIn) return { ok: false, error: "need_login" };
        try {
          const ticket = await cloud.consoleTicket();
          const target = String(a[0] || "/");
          const next = /^\/\?tab=purchase$/.test(target) ? target : "/";
          const url = CONSOLE_ORIGIN + "/desktop-login?ticket=" + encodeURIComponent(ticket) +
            "&next=" + encodeURIComponent(next);
          await shell.openExternal(url);
          return { ok: true, url: CONSOLE_ORIGIN + next };
        } catch (e: any) {
          return { ok: false, error: e?.message || "打开个人中心失败" };
        }
      }

      case "cloudLogout": {
        try { await cloud.logout(); } catch { /* 本地一定会退出 */ }
        agent.ensureValidModel();
        emit({ type: "models_updated" });
        emit({ type: "cloud_account", account: cloud.view() });
        emit({ type: "oobe_required" });
        return { ok: true, account: cloud.view() };
      }

      case "cloudRefresh": {
        try {
          // 手动刷新：重新读取云端最新模型清单与账户
          const view = await cloud.refreshAll();
          // 走统一事件：余额恢复为正时顺带解除积分熔断（否则充值后仍然发不出消息）
          emit({ type: "cloud_account", account: view });
          return { ok: true, account: view };
        } catch (e: any) {
          return { ok: false, error: e?.message || "刷新失败", account: cloud.view() };
        }
      }

      case "cloudRedeem": {
        const code = String(a[0] || "").trim();
        if (!code) return { ok: false, error: "请输入兑换码" };
        try {
          const r = await cloud.redeem(code);
          const account = cloud.view();
          emit({ type: "cloud_account", account });
          return { ok: true, ...r, account };
        } catch (e: any) {
          return { ok: false, error: e?.message || "兑换失败" };
        }
      }

      case "cloudUsage":
        try { return { ok: true, ...(await cloud.usage(Number(a[0]) || 1, Number(a[1]) || 20)) }; }
        catch (e: any) { return { ok: false, error: e?.message || "读取失败" }; }

      case "cloudLedger":
        try { return { ok: true, ...(await cloud.ledger(Number(a[0]) || 1, Number(a[1]) || 20)) }; }
        catch (e: any) { return { ok: false, error: e?.message || "读取失败" }; }

      case "cloudDevices":
        try { return { ok: true, devices: await cloud.devices() }; }
        catch (e: any) { return { ok: false, error: e?.message || "读取失败" }; }

      case "cloudOrders":
        try { return { ok: true, orders: await cloud.orders() }; }
        catch (e: any) { return { ok: false, error: e?.message || "读取失败" }; }

      case "cloudRevokeDevice":
        try {
          await cloud.revokeDevice(String(a[0] || ""));
          return { ok: true, devices: await cloud.devices().catch(() => []) };
        } catch (e: any) {
          return { ok: false, error: e?.message || "操作失败" };
        }

      default:
        return { ok: false, error: "未知 API：" + method };
    }
  });

  function createWindow(): void {
    win = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 960,
      minHeight: 640,
      frame: false,
      roundedCorners: true,
      // 任务栏图标：logo.ico 已由 copy-static 从 build/icon.ico（7 尺寸）同步过来
      icon: path.join(__dirname, "../renderer/logo.ico"),
      title: "竹影清风AI工作台",
      backgroundColor: "#f4f5fa",
      webPreferences: {
        preload: path.join(__dirname, "../preload/preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        // 最小化/遮挡时不节流渲染进程：后台任务与流式输出不能被系统压停
        backgroundThrottling: false,
      },
    });
    win.loadFile(path.join(__dirname, "../renderer/index.html"));
    win.on("closed", () => { win = null; });
    // 点关闭按钮 = 隐藏到托盘（与托盘菜单语义一致）；只有托盘「退出」才真正退出
    win.on("close", (e) => {
      if (quitting || process.argv.includes("--smoke") || process.argv.includes("--smoke-task")) return;
      e.preventDefault();
      try { win?.hide(); } catch { /* 忽略 */ }
    });
    if (process.argv.includes("--smoke")) {
      win.webContents.once("did-finish-load", () => {
        (async () => {
          try {
            const st = await agent.stateView();
            const dom = await win!.webContents.executeJavaScript(
              "({models:document.querySelectorAll('#modelSel option').length, todo:!!document.getElementById('todoList'), title:document.title, home:document.getElementById('homeView').classList.contains('show'), side:!!document.getElementById('convList'), tabs:document.querySelectorAll('#tabs .tab').length, langBtn:document.getElementById('btnLang')?.textContent, ctxDock:!!document.getElementById('ctxDock'), ctxDockInWrap:!!document.querySelector('.inwrap #ctxDock'), ctxPopInWrap:!!document.querySelector('.ctx-slot #ctxPop'), homeCtx:!!document.getElementById('ctxDockHome'), homeAttach:!!document.getElementById('homeAttachBtn'), homeChips:!!document.getElementById('homeAttChips'), inTools:!!document.querySelector('.inwrap .in-tools'), noHeader:!document.querySelector('#mainPane header'), userMenu:!!document.getElementById('userMenu'), attach:!!document.getElementById('attachBtn'),artifactPanel:!!document.getElementById('artifactPanel'),artifactList:!!document.getElementById('artifactList'),artifactMask:!!document.getElementById('artifactMask'),artifactPreview:!!document.getElementById('artifactPreviewBody'),sidePanels:document.querySelectorAll('#sideRight .s-panel').length,sideMore:document.querySelectorAll('#sideRight .s-more').length,skillsBack:!!document.getElementById('chipBox')&&!!document.getElementById('skillMore'),blackSend:(function(){var s=document.getElementById('send');return s?!!s.querySelector('.ic-stop'):false})()})"
            );
            console.log("SMOKE_OK models=" + st.models.length + " sessions=" + st.sessions.length +
              " oobe=" + oobeNeeded() + " ui=" + JSON.stringify(dom));
            console.log("VIEW_TOOL_OK " + st.tools.some((x: any) => x.name === "read_image"));
            // 访问限制自检：触发器带（低饱和）模式色、菜单项一律墨色、对话框里也能改
            const accProbe = await win!.webContents.executeJavaScript(`(function(){
              var s=document.getElementById('accessSel');
              var w=s.closest('.csel'); var b=w?w.querySelector('.csel-btn'):null;
              var cs=document.getElementById('chatAccessSel');
              var cw=cs?cs.closest('.csel'):null; var cb=cw?cw.querySelector('.csel-btn'):null;
              var out={btn:{},menu:{},menuNeutral:true,icon:{},chat:{present:!!(cs&&cb&&document.querySelector('.inwrap #chatAccessSel')),synced:true,color:''}};
              var syncOk=true;
              ['workspace','readonly','full'].forEach(function(v){
                s.value=v; s.dispatchEvent(new Event('change',{bubbles:true}));
                out.btn[v]=b?getComputedStyle(b).color:'';
                out.icon[v]=!!(b&&b.querySelector('.csel-acc svg'));
                if(cs&&cs.value!==v) syncOk=false;
              });
              out.chat.synced=!!cs&&syncOk&&cs.value==='full';
              out.chat.color=cb?getComputedStyle(cb).color:'';
              if(b){ b.click();
                document.querySelectorAll('.csel-menu .csel-item').forEach(function(it){
                  var c=getComputedStyle(it).color;
                  out.menu[it.textContent.trim()]=c;
                  if(it.dataset.mode) out.menuNeutral=false;
                });
                document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
              }
              return out;
            })()`);
            console.log("ACCESS_COLOR " + JSON.stringify(accProbe));
            // 上下文明细配色自检（五段色板必须与参考图一致）
            const ctxPalette = await win!.webContents.executeJavaScript(
              "Array.from(document.querySelectorAll('#ctxRows .cp-row .dot')).map(function(d){return getComputedStyle(d).backgroundColor;})"
            );
            console.log("CTX_PALETTE " + JSON.stringify(ctxPalette));
            // 上下文：探测上限 + 分项统计 + UI 浮层 + 一键压缩
            const ctxProbe = await win!.webContents.executeJavaScript(`(async () => {
              const c = await window.agent.invoke('getContext');
              document.getElementById('ctxDock').click();
              const opened = document.getElementById('ctxPop').classList.contains('show');
              const pct = document.getElementById('ctxPct').textContent;
              const rows = document.querySelectorAll('#ctxRows .cp-row').length;
              await window.agent.invoke('compactNow');
              return { max: c.max, source: c.limitSource, parts: c.parts.length, used: c.used, opened, pct, rows };
            })()`);
            console.log("CONTEXT_OK " + JSON.stringify(ctxProbe));
            const cloudProbe = await win!.webContents.executeJavaScript(`(async () => {
              document.getElementById('userBtn').click();
              const menu = document.getElementById('userMenu');
              const opened = menu.classList.contains('show');
              const panelShown = !!menu.querySelector('#cloudPanel') && !!menu.querySelector('#cloudPanel').offsetParent;
              const authShown = !document.getElementById('cloudAuth').hidden;
              const reloginBtn = !!document.getElementById('btnCloudRelogin');
              const consoleItem = !!document.getElementById('btnConsole');
              const buyItem = !!document.getElementById('btnBuy');
              const accountItems = !!menu.querySelector('#cl_balance') && !!menu.querySelector('#cl_usage') &&
                !!menu.querySelector('#cl_devices') && !!menu.querySelector('#cl_orders');
              const noBack = !document.getElementById('btnCloudBack');
              document.getElementById('btnCloudClose').click();
              const closed = !menu.classList.contains('show');
              document.getElementById('navModel').click();
              await new Promise((r) => setTimeout(r, 120));
              const cloudSection = !!document.getElementById('cloudList');
              const cloudNotice = (document.getElementById('cloudModelNotice') || {}).textContent || '';
              document.getElementById('modelBack').click();
              return { opened, panelShown, authShown, reloginBtn, consoleItem, buyItem, accountItems, noBack, closed, cloudSection, cloudNotice: cloudNotice.slice(0, 20) };
            })()`);
            console.log("CLOUD_UI_OK " + JSON.stringify(cloudProbe));
            if (process.argv.includes("--smoke-multi") && userDataArg) {
              const firstId = agent.sessionId;
              await win!.webContents.executeJavaScript("window.agent.invoke('newSession')");
              await new Promise((r) => setTimeout(r, 200));
              const multi = await win!.webContents.executeJavaScript(
                "({tabs:document.querySelectorAll('#tabs .tab').length, home:document.getElementById('homeView').classList.contains('show')})"
              );
              console.log("MULTI_OK " + JSON.stringify(multi));
              const secondId = agent.sessionId;
              agent.setModel(st.models[0]?.id || "mock", 0);
              agent.switchSession(firstId);
              const firstModel = agent.stateView().model;
              agent.switchSession(secondId);
              const secondModel = agent.stateView().model;
              console.log("MODEL_PER_SESSION " + JSON.stringify({ firstModel, secondModel }));
              const sw = await win!.webContents.executeJavaScript(`(async () => {
                const read = async () => (await window.agent.invoke('getState')).tools.find((t) => t.name === 'web_search').enabled;
                const before = await read();
                await window.agent.invoke('setToolEnabled', 'web_search', false);
                const off = await read();
                await window.agent.invoke('setToolEnabled', 'web_search', true);
                return { before, off };
              })()`);
              console.log("TOOLSWITCH_OK " + JSON.stringify(sw));
              const mp = await win!.webContents.executeJavaScript(`(async () => {
                document.getElementById('navModel').click();
                await new Promise((r) => setTimeout(r, 150));
                const shown = document.getElementById('modelView').classList.contains('show');
                const cloud = document.querySelectorAll('#cloudList .mcard').length;
                document.getElementById('btnAddModel').click();
                const formShown = document.getElementById('customMask').classList.contains('show');
                document.getElementById('f_name').value = '自验模型';
                document.getElementById('f_url').value = 'http://127.0.0.1:18765/v1';
                document.getElementById('f_key').value = 'sk-selfcheck';
                document.getElementById('f_model').value = 'mock-1';
                document.getElementById('f_name').dispatchEvent(new Event('input'));
                const preview = document.getElementById('f_json').textContent || '';
                document.getElementById('btnCustomSave').click();
                await new Promise((r) => setTimeout(r, 600));
                const customAfter = document.querySelectorAll('#customList .mcard').length;
                const testBtn = document.querySelector('#customList button[data-act="test"]');
                if (testBtn) testBtn.click();
                await new Promise((r) => setTimeout(r, 900));
                const tested = !!document.querySelector('#customList .mc-badge.ok, #customList .mc-badge.bad');
                window.confirm = () => true;
                const del = document.querySelector('#customList .mcard button[data-act="del"]');
                if (del) del.click();
                await new Promise((r) => setTimeout(r, 600));
                const customFinal = document.querySelectorAll('#customList .mcard').length;
                document.getElementById('modelBack').click();
                const backChat = document.getElementById('chatView').classList.contains('show') || document.getElementById('homeView').classList.contains('show');
                return { shown, cloud, testBtns: customAfter, tested, formShown, previewOk: preview.includes('base_url') && preview.includes('sk-sel'), customAfter, customFinal, backChat };
              })()`);
              console.log("MODEL_PAGE_OK " + JSON.stringify(mp));
              const tabClose = await win!.webContents.executeJavaScript(`(async () => {
                const before = { tabs: document.querySelectorAll('#tabs .tab').length, convs: document.querySelectorAll('#convList .conv').length };
                // 单窗口设计已移除多标签栏：没有标签时直接判定为「无线程分裂」
                const tabEl = document.querySelector('#tabs .tab:first-child .tx');
                if (!tabEl) return { before, after: before, noTabs: true };
                tabEl.click();
                await new Promise((r) => setTimeout(r, 180));
                const after = { tabs: document.querySelectorAll('#tabs .tab').length, convs: document.querySelectorAll('#convList .conv').length };
                return { before, after };
              })()`);
              console.log("TAB_CLOSE_OK " + JSON.stringify(tabClose));
            }
            if (process.argv.includes("--smoke-en")) {
              await win!.webContents.executeJavaScript("document.getElementById('btnLang').click()");
              await new Promise((r) => setTimeout(r, 250));
              const en = await win!.webContents.executeJavaScript(
                "({title:document.title, btn:document.getElementById('btnLang')?.textContent, send:document.getElementById('send')?.textContent, home:document.getElementById('homeInp')?.placeholder})"
              );
              console.log("I18N_EN " + JSON.stringify(en));
            }
          } catch (e: any) {
            console.log("SMOKE_ERROR " + (e?.message || e));
          }
            if (process.argv.includes("--smoke-task")) {
              setTimeout(async () => {
                const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
                await agent.run(
                  "记住：自验约定使用 ZYWindAIAgent 前缀。自验：建两个任务，写 smoke.txt 内容为 hello，然后总结",
                  [{ name: "自验图片.png", mime: "image/png", size: 68, dataUrl: tinyPng }],
                );
                await new Promise((r) => setTimeout(r, 400));
                try {
                  const memDir = memoryRoot(effectiveWorkdir(cfg));
                  const lp = longPath(effectiveWorkdir(cfg));
                  const dp = dailyPath(effectiveWorkdir(cfg));
                  const lt = fs.readFileSync(lp, "utf-8");
                  const dt = fs.readFileSync(dp, "utf-8");
                  console.log("MEMORY_OK " + JSON.stringify({
                    dir: path.basename(memDir) === ".ZYWindAIAgent",
                    longPath: lp.replace(/\\/g, "/").includes(".ZYWindAIAgent/memory/MEMORY.md"),
                    dailyPath: dp.replace(/\\/g, "/").includes(".ZYWindAIAgent/memory/daily/"),
                    convention: lt.includes("自验约定使用 ZYWindAIAgent 前缀"),
                    dailyTask: dt.includes("自验：建两个任务"),
                    dailyAction: dt.includes("动作：todo_write"),
                    skillSeed: fs.existsSync(path.join(memDir, "skills")),
                  }));
                } catch (e: any) { console.log("MEMORY_ERROR " + (e?.message || e)); }
                try {
                // 会话中途切线路 → 应出现「模型已从…更改为…」分割线
                await win!.webContents.executeJavaScript("window.agent.invoke('setModel','mock',1)");
                await new Promise((r) => setTimeout(r, 250));
                const ui = await win!.webContents.executeJavaScript(
                  "({turns:document.querySelectorAll('.turn').length, acts:document.querySelectorAll('.act').length, think:document.querySelectorAll('.act.think').length, foot:document.querySelectorAll('.turn .foot').length, answer:document.querySelectorAll('.answer').length, openThink:document.querySelectorAll('.act.think.open').length, addBadges:document.querySelectorAll('.act .badge.add').length, delBadges:document.querySelectorAll('.act .badge.del').length, exitBadges:document.querySelectorAll('.act .badge.exit-ok').length, errBoxes:document.querySelectorAll('.act-body .errbox').length, spinLeft:document.querySelectorAll('.turn .act .spin').length, artifactCards:document.querySelectorAll('#artifactList .artifact-card').length, turnArtifacts:document.querySelectorAll('.turn-artifacts .artifact-card').length, ansSeq:(function(){var t=[...document.querySelectorAll('.turn')].pop();if(!t)return null;var seq=[...t.querySelectorAll('.turn-body > *')].map(function(x){var c=x.className.split(' ')[0];return c==='proc'?'act':c});var firstA=-1,lastAct=-1;for(var i=0;i<seq.length;i++){if(seq[i]==='answer'&&firstA<0)firstA=i;if(seq[i]==='act')lastAct=i}var lastIsAns=false;for(var i=seq.length-1;i>=0;i--){if(seq[i]==='answer'){lastIsAns=true;break}if(seq[i]==='act')break}return {answers:seq.filter(function(c){return c==='answer'}).length,interleaved:firstA>=0&&lastAct>=0&&firstA<lastAct,ansLast:lastIsAns}})(), split:document.querySelectorAll('.model-split').length, splitTxt:(document.querySelector('.model-split')||{textContent:''}).textContent, proc:document.querySelectorAll('.turn .proc').length, procSum:(document.querySelector('.turn .proc .proc-sum')||{textContent:''}).textContent, procInner:document.querySelectorAll('.turn .proc .proc-body > .act').length})"
                );
                console.log("TURN_UI_OK " + JSON.stringify(ui));
              } catch (e: any) { console.log("TURN_UI_ERROR " + (e?.message || e)); }
            }, 800);
          } else {
            setTimeout(() => app.quit(), 300);
          }
        })();
      });
    }
  }

  /** 托盘诊断：把每一步结果写进 userData/diag-tray.log，出问题时用户可以直接发日志定位 */
  function trayDiag(lines: string[]): void {
    try {
      fs.mkdirSync(userDataDir(), { recursive: true });
      fs.appendFileSync(path.join(userDataDir(), "diag-tray.log"),
        "[" + new Date().toISOString() + "] " + lines.join(" | ") + "\n");
    } catch { /* 日志失败不影响主流程 */ }
  }

  /** 可执行文件路径含非 ASCII（中文）字符时，Windows 托盘注册会失败（本机实测 Electron 44/45 均复现）。
   *  首次运行弹窗提示用户把程序移到纯英文路径。 */
  function warnIfNonAsciiPath(): void {
    try {
      const exe = process.execPath || "";
      if (/^[\x00-\x7F]*$/.test(exe)) return;
      trayDiag(["nonAsciiPath=" + exe]);
      dialog.showMessageBox({
        type: "warning",
        title: "托盘图标无法显示",
        message: "程序当前位于含中文的路径，Windows 无法注册托盘图标。",
        detail: "请把整个程序目录移动或解压到纯英文路径（例如 D:\\ZYWindAIAgent\\）后再运行。托盘、后台驻留等一切功能不受其他影响。",
        buttons: ["知道了"],
      }).catch(() => { /* 忽略 */ });
    } catch { /* 忽略 */ }
  }

  /** 系统托盘：右键菜单「打开竹影清风AI工作台 / 退出竹影清风AI工作台」 */
  function createTray(): void {
    try {
      // 托盘图 = 程序图标（icon.png 缩放版，无额外底色）；logo.png（同一张图）仅作回退
      const trayPath = path.join(__dirname, "../renderer/tray-32.png");
      const iconPath = path.join(__dirname, "../renderer/logo.png");
      const first = fs.existsSync(trayPath) ? trayPath : iconPath;
      const diag: string[] = ["src=" + first, "exists=" + fs.existsSync(first)];
      let img = nativeImage.createEmpty();
      // 第一优先：读字节 + createFromBuffer（绕开 asar 路径解码的一切未知问题）
      try {
        const buf = fs.readFileSync(first);
        img = nativeImage.createFromBuffer(buf);
        diag.push("buffer=" + buf.length + "B decoded empty=" + img.isEmpty());
      } catch (e: any) { diag.push("bufferFail=" + (e?.message || e)); }
      // 第二优先：直接从路径解码
      if (img.isEmpty()) {
        try { img = nativeImage.createFromPath(first); diag.push("pathDecode empty=" + img.isEmpty()); }
        catch (e: any) { diag.push("pathDecodeFail=" + (e?.message || e)); }
      }
      // 不再缩到 16px：Windows 自己会按 DPI 缩放，缩太狠反而容易渲染成不可见
      const finalImg = img;
      if (img.isEmpty()) diag.push("ALL_DECODE_EMPTY");
      tray = new Tray(finalImg);
      tray.setToolTip("竹影清风AI工作台");
      const menu = Menu.buildFromTemplate([
        { label: "打开竹影清风AI工作台", click: () => {
          if (win && !win.isDestroyed()) { win.show(); win.focus(); }
          else createWindow();
        } },
        { type: "separator" },
        { label: "退出竹影清风AI工作台", click: () => { quitting = true; app.quit(); } },
      ]);
      tray.setContextMenu(menu);
      tray.on("click", () => {
        if (win && !win.isDestroyed()) { if (win.isVisible()) win.hide(); else { win.show(); win.focus(); } }
        else createWindow();
      });
      diag.push("trayCreated ok");
      trayDiag(diag);
      // Windows 偶发竞态：shell 未就绪时创建的托盘不显示图像，1.2s 后重设一次图像确保可见
      setTimeout(() => {
        try {
          if (tray && !finalImg.isEmpty()) { tray.setImage(finalImg); trayDiag(["re-setImage ok"]); }
        } catch (e: any) { trayDiag(["re-setImageFail=" + (e?.message || e)]); }
      }, 1200);
    } catch (e: any) {
      trayDiag(["TRAY_ERROR=" + (e?.message || e)]);
      console.log("TRAY_ERROR " + (e as any)?.message);
    }
  }

  app.whenReady().then(() => {
    bootstrapCloud(); createWindow(); createTray(); warnIfNonAsciiPath(); startCloudModelSync();
  });
  app.on("window-all-closed", () => { if (quitting) app.quit(); });
  app.on("before-quit", () => {
    flushAllAgents();
    try { tray?.destroy(); tray = null; } catch { /* 忽略 */ }
    library.dispose();
  });
  app.on("activate", () => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    else createWindow();
  });
}

