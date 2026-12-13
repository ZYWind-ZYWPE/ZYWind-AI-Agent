/** 渲染层：多会话 / 首页 / 事件流时间线 / 任务面板 / 设置 */
import { renderMarkdown, esc } from "./md.js";
import { highlightCode } from "./highlight.js";
import { t, getLang, applyStatic, toggleLang } from "./i18n.js";

declare global {
  interface Window {
    agent: {
      invoke(method: string, ...args: any[]): Promise<any>;
      onEvent(cb: (ev: any) => void): void;
      pathForFile(file: File): string;
    };
  }
}

const api = window.agent;
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const chat = $("chat") as HTMLDivElement;
const inp = $("inp") as HTMLTextAreaElement;
const homeInp = $("homeInp") as HTMLTextAreaElement;
const send = $("send") as HTMLButtonElement;
const modelSels = [$("modelSel"), $("homeModelSel")] as HTMLSelectElement[];

let cfg: any = {};
let models: any[] = [];
let cloud: any = { loggedIn: false };
let oobeOn = false;
let sessions: any[] = [];
let skillsList: any[] = [];
let toolsList: any[] = [];
let currentSessionId = "";
let currentRoute: { id: string; route: number } | null = null;
let lastMainView: "home" | "chat" = "home";
const modelStatus: Record<string, { state: "idle" | "testing" | "ok" | "bad"; ms?: number }> = {};
interface ArtifactRecord {
  id: string;
  turnIndex: number;
  kind: "artifact" | "change";
  path: string;
  name: string;
  ext: string;
  size: number;
  added?: number;
  removed?: number;
  mode?: "write" | "replace";
  source: string;
  createdAt: number;
}
let sessionArtifacts: ArtifactRecord[] = [];
let pendingTurnArtifacts: ArtifactRecord[] = [];
let currentTurnIndex = 0;
let previewingArtifact: ArtifactRecord | null = null;
let lastTasks: any[] = [];
let running = false;
/** 最近一次收到主进程事件的时间：用于「长时间静默」兜底提示，避免界面看起来完全卡死 */
let lastEvtAt = Date.now();
let slowNoticeShown = false;
/** 后台在跑任务的会话 id 集合（任务运行中切换会话后，tab 上继续显示运行角标） */
const bgRunning = new Set<string>();
/** 切换会话中：下一个 session_changed 事件按「切回目标会话」全量应用 */
let pendingSwitch = false;
let usageTurn = { pt: 0, ct: 0 };
let usageByTurn: Record<string, any> = {};
let elapsedByTurn: Record<string, number> = {};
let sessionSteps: any[] = [];
let sessionEvents: any[] = [];
let askState: { mode: "ask" | "confirm"; id: string; options: string[]; multiple: boolean; selected: Set<number> } | null = null;
let ctxInfo: any = null;
const CTX_COLORS: Record<string, string> = {
  system: "#6366F1", tools: "#10B981", history: "#F59E0B", skills: "#8B5CF6", memory: "#EC4899",
};
const CTX_KEYS: Record<string, string> = {
  system: "ctxPartSystem", tools: "ctxPartTools", history: "ctxPartHistory",
  skills: "ctxPartSkills", memory: "ctxPartMemory",
};

/* ---------- 图标（全部内联 SVG，不用 emoji） ----------
 * 统一规范：24 网格、纯描边、1.55 描边宽、圆头圆角。几何尽量简单（少用大矩形），
 * 这样在 14px 的过程行里只是“一个记号”，不会比正文更抢眼。
 */
const S = (body: string) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICON = {
  think: S('<path d="M9 18h6M10 21h4M8.5 15.5a6 6 0 1 1 7 0c-.7.5-1.1 1.3-1.2 2.5H9.7c-.1-1.2-.5-2-1.2-2.5z"/>'),
  run: S('<path d="M5 8l4 4-4 4M12.5 17H19"/>'),
  file: S('<path d="M7 3.5h6.5L18 8v12.5H7z"/><path d="M13.5 3.5V8H18"/>'),
  image: S('<path d="M6.5 4.5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z"/><circle cx="9" cy="9.5" r="1.3"/><path d="M5 17l4.5-4.5 3 3 2.5-2 4 4"/>'),
  write: S('<path d="M4 20l4.2-.9 9.6-9.6a2.1 2.1 0 0 0-3-3L5.2 16.1z"/><path d="M14 6.6l3 3"/>'),
  search: S('<circle cx="10.8" cy="10.8" r="5.6"/><path d="M15 15l4.5 4.5"/>'),
  skill: S('<path d="M4.5 5.5a2 2 0 0 1 2-2H11v17H6.5a2 2 0 0 0-2 2z"/><path d="M19.5 5.5a2 2 0 0 0-2-2H13v17h4.5a2 2 0 0 1 2 2z"/>'),
  memory: S('<circle cx="12" cy="12" r="3.2"/><path d="M12 4.5v2.4M12 17.1v2.4M4.5 12h2.4M17.1 12h2.4M6.7 6.7l1.7 1.7M15.6 15.6l1.7 1.7M17.3 6.7l-1.7 1.7M8.4 15.6l-1.7 1.7"/>'),
  todo: S('<path d="M4.5 6.2h3v3h-3z"/><path d="M10.5 7.7H20"/><path d="M4.5 14.8h3v3h-3z"/><path d="M10.5 16.3H20"/>'),
  artifact: S('<path d="M12 3.5l8 4.2v8.6l-8 4.2-8-4.2V7.7z"/><path d="M4 7.7l8 4.2 8-4.2M12 11.9v8.6"/>'),
  model: S('<path d="M7 4.5h10a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5H7A2.5 2.5 0 0 1 4.5 17V7A2.5 2.5 0 0 1 7 4.5z"/><path d="M9.5 2.5v2M14.5 2.5v2M9.5 19.5v2M14.5 19.5v2M2.5 9.5h2M2.5 14.5h2M19.5 9.5h2M19.5 14.5h2"/>'),
  tokens: S('<ellipse cx="12" cy="6.2" rx="7.5" ry="2.7"/><path d="M4.5 6.2v5.6c0 1.5 3.4 2.7 7.5 2.7s7.5-1.2 7.5-2.7V6.2"/><path d="M4.5 11.8v5.6c0 1.5 3.4 2.7 7.5 2.7s7.5-1.2 7.5-2.7v-5.6"/>'),
  clock: S('<circle cx="12" cy="12" r="8.2"/><path d="M12 7.6v4.6l3.2 2"/>'),
  speed: S('<path d="M4.5 17.5a8 8 0 1 1 15 0"/><path d="M12 13.8l3.6-4.3M4.5 17.5h15"/>'),
  steps: S('<path d="M10 13.2a4.6 4.6 0 0 0 6.4 0l1.8-1.8a4.6 4.6 0 0 0-6.4-6.4l-1 1"/><path d="M14 10.8a4.6 4.6 0 0 0-6.4 0l-1.8 1.8a4.6 4.6 0 0 0 6.4 6.4l1-1"/>'),
};

/* ---------- 一次对话（turn）状态 ---------- */
let curTurn: HTMLDivElement | null = null;
let curAnswer: HTMLDivElement | null = null;
let answerText = "";
/** 流里出现工具调用 JSON（还没解析执行）时停止上屏：卡片由 tool_start 事件立即展示，正文不留代码块 */
let suppressStream = false;
let curThinkAct: HTMLDivElement | null = null;
let thinkStart = 0;
let turnStart = 0;
let turnTimer = 0;
/** 计时暂停：模型弹提问/确认等用户回答期间不计入任务用时（否则"用时"比真实工时快得多） */
let turnPausedMs = 0;
let turnPausedAt = 0;
function resumeTurnClock(): void {
  if (turnPausedAt) { turnPausedMs += Date.now() - turnPausedAt; turnPausedAt = 0; }
}
function pauseTurnClock(): void {
  if (curTurn && running && !turnPausedAt) turnPausedAt = Date.now();
}
function curElapsed(): number {
  return Math.max(0, (turnPausedAt || Date.now()) - turnStart - turnPausedMs);
}
let stepsCount = 0;
let pendingToolActs: HTMLDivElement[] = [];
let renderPending = false;

function fmtDur(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60), s = total % 60;
  const zh = getLang() === "zh";
  if (m <= 0) return s + (zh ? " 秒" : "s");
  return zh ? `${m} 分 ${String(s).padStart(2, "0")} 秒` : `${m}m ${String(s).padStart(2, "0")}s`;
}
function nearBottom(): boolean { return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 160; }
function scrollEnd(): void { chat.scrollTop = chat.scrollHeight; }
function hideEmpty(): void { $("empty")?.remove(); }
function showView(v: "home" | "chat" | "model" | "skills" | "tools"): void {
  if (v !== "model" && v !== "skills" && v !== "tools") lastMainView = v;
  $("navModel").classList.toggle("active", v === "model");
  $("navTips").classList.toggle("active", v === "skills");
  $("homeView").classList.toggle("show", v === "home");
  $("chatView").classList.toggle("show", v === "chat");
  $("modelView").classList.toggle("show", v === "model");
  $("skillsView").classList.toggle("show", v === "skills");
  $("toolsView").classList.toggle("show", v === "tools");
  if (v === "model") renderModelPage();
  if (v === "skills") void renderSkillsPage();
  if (v === "tools") renderToolPanel();
}
function addSys(text: string, err = false): void {
  showView("chat");
  hideEmpty();
  // 同一句状态提示不重复堆：慢模型重试时以前会连刷好几行一模一样的字
  const last = chat.lastElementChild as HTMLElement | null;
  if (last && last.classList.contains("sysline") && last.textContent === text) return;
  const d = document.createElement("div");
  d.className = "sysline" + (err ? " err" : "");
  d.textContent = text;
  chat.appendChild(d);
  scrollEnd();
}
/* 会话中途切换模型：居中分割线提示 */
function addModelSplit(from: string, to: string): void {
  showView("chat");
  hideEmpty();
  const d = document.createElement("div");
  d.className = "model-split";
  const info = document.createElement("span");
  info.className = "ms-info";
  info.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8.2h.01M12 11.5v4.5"/></svg>';
  const txt = document.createElement("span");
  txt.textContent = t("modelChanged", { from, to });
  d.appendChild(info);
  d.appendChild(txt);
  if (curTurn && curTurn.parentElement === chat) chat.insertBefore(d, curTurn);
  else chat.appendChild(d);
  scrollEnd();
}
/* 上下文压缩：先显示“正在压缩…”，完成后原地改为“压缩完成” */
let compactLine: HTMLElement | null = null;
function compactSplit(done: boolean): void {
  if (!done) {
    showView("chat");
    hideEmpty();
    const d = document.createElement("div");
    d.className = "model-split compact-split";
    const info = document.createElement("span");
    info.className = "ms-info";
    info.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
    const txt = document.createElement("span");
    txt.className = "cs-text";
    txt.textContent = t("compactingNow");
    d.append(info, txt);
    chat.appendChild(d);
    compactLine = d;
    scrollEnd();
    return;
  }
  const line = compactLine;
  compactLine = null;
  if (line) {
    const txt = line.querySelector(".cs-text");
    if (txt) txt.textContent = t("compactDone");
    const info = line.querySelector(".ms-info");
    if (info) info.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';
    line.classList.add("done");
    scrollEnd();
    return;
  }
  showView("chat");
  hideEmpty();
  const d = document.createElement("div");
  d.className = "model-split compact-split done";
  const info = document.createElement("span");
  info.className = "ms-info";
  info.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';
  const txt = document.createElement("span");
  txt.className = "cs-text";
  txt.textContent = t("compactDone");
  d.append(info, txt);
  chat.appendChild(d);
  scrollEnd();
}
/**
 * 压缩没有真的发生（历史太短/被停止）时，把「正在压缩上下文…」那条线整条撤掉。
 * 以前这里会把它改成「压缩完成」，于是界面上留着一条「已压缩」，但历史一个字都没动。
 */
function compactSplitCancel(): void {
  if (compactLine) {
    compactLine.remove();
    compactLine = null;
  }
}
function setRunning(v: boolean): void {
  running = v;
  // 开始/停止合并为一个按钮：空闲=绿色发送箭头；运行中=橙色方块（点击=停止）
  send.classList.toggle("stop", v);
  const label = v ? t("stopTip") : t("send");
  send.title = label;
  send.setAttribute("aria-label", label);
  renderTabs(); // tab 上同步显示/移除停止方块
}
function emptyHtml(): string {
  return `<div id="empty"><div class="big">${t("appName")}</div><div class="hint">${t("emptyHint")}</div></div>`;
}

let queueTexts: string[] = [];
/** 挂起任务条：浅灰 chip + 右侧 插话/编辑/删除 三个 SVG 按钮 */
function renderQueue(): void {
  const bar = $("queueBar");
  if (!bar) return;
  bar.innerHTML = "";
  if (!queueTexts.length) { bar.classList.remove("show"); return; }
  bar.classList.add("show");
  queueTexts.forEach((txt, i) => {
    const chip = document.createElement("div");
    chip.className = "q-chip";
    // 拖动排序：拖到另一个 chip 上即交换顺序（queue_update 事件回显新顺序）
    chip.draggable = true;
    chip.addEventListener("dragstart", (e) => {
      chip.classList.add("dragging");
      try { e.dataTransfer?.setData("text/plain", String(i)); } catch { /* 忽略 */ }
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    });
    chip.addEventListener("dragend", () => chip.classList.remove("dragging"));
    chip.addEventListener("dragover", (e) => e.preventDefault());
    chip.addEventListener("drop", (e) => {
      e.preventDefault();
      const from = Number(e.dataTransfer?.getData("text/plain"));
      if (Number.isInteger(from) && from !== i) void api.invoke("queueReorder", from, i);
    });
    const s = document.createElement("span");
    s.className = "q-txt";
    s.textContent = txt;
    s.title = txt;
    chip.appendChild(s);
    // 插话：立即发给正在执行的任务，并从挂起队列移除
    const bIn = document.createElement("button");
    bIn.type = "button";
    bIn.className = "q-btn";
    bIn.title = t("interjectTip");
    bIn.setAttribute("aria-label", t("interject"));
    bIn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4c-1.2 0-2.4-.2-3.4-.6L3 21l1.7-4.2a8.4 8.4 0 1 1 16.3-5.3z"/><path d="M12 8v5"/><path d="M9.5 10.5h5"/></svg>';
    bIn.addEventListener("click", async () => {
      if (!running) { // 没有任务在跑：直接按普通消息发送
        await api.invoke("queueRemove", i);
        await api.invoke("send", txt);
        return;
      }
      await api.invoke("interject", txt);
      await api.invoke("queueRemove", i);
    });
    // 编辑：放回输入框修改
    const bEd = document.createElement("button");
    bEd.type = "button";
    bEd.className = "q-btn";
    bEd.title = t("queueEditTip");
    bEd.setAttribute("aria-label", t("queueEditTip"));
    bEd.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
    bEd.addEventListener("click", async () => {
      await api.invoke("queueRemove", i);
      inp.value = txt;
      inp.style.height = "auto";
      inp.style.height = Math.min(inp.scrollHeight, 130) + "px";
      inp.focus();
      scheduleSaveDrafts();
    });
    // 删除
    const bDel = document.createElement("button");
    bDel.type = "button";
    bDel.className = "q-btn q-del";
    bDel.title = t("queueDeleteTip");
    bDel.setAttribute("aria-label", t("queueDeleteTip"));
    bDel.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
    bDel.addEventListener("click", async () => {
      await api.invoke("queueRemove", i);
    });
    chip.append(bIn, bEd, bDel);
    bar.appendChild(chip);
  });
}

/* ---------- 推理等级调节器：默认/关闭/Low/Medium/High/Max ---------- */
const EFFORT_LEVELS: string[] = ["default", "off", "low", "medium", "high", "max"];
const EFFORT_STOPS: number[] = [0, 17, 34, 56, 79, 100]; // 滑块中心位置（%）
const EFFORT_META: Record<string, { fill: string; cls: string; n: number; dur: number }> = {
  default: { fill: "none", cls: "", n: 0, dur: 0 },
  off: { fill: "linear-gradient(90deg,#2f6bf7,#4f6cf7)", cls: "g1", n: 4, dur: 3.6 },
  low: { fill: "linear-gradient(90deg,#3b6ef6,#6f63f5)", cls: "g2", n: 10, dur: 2.8 },
  medium: { fill: "linear-gradient(90deg,#4b5cf0,#a855f7)", cls: "g3", n: 18, dur: 2.0 },
  high: { fill: "linear-gradient(90deg,#3a22b0,#a855f7)", cls: "g4", n: 28, dur: 1.35 },
  max: { fill: "linear-gradient(90deg,#2a1385,#b45cf7)", cls: "g5", n: 40, dur: 0.9 },
};
let effortIdx = 0;
/** 拖动中的连续位置（%）；null 表示未在拖动，渲染走档位吸附 */
let effortDragPct: number | null = null;
function effortCap(lvl: string): string {
  return "effort" + lvl.charAt(0).toUpperCase() + lvl.slice(1);
}
function renderEffort(): void {
  const lvl = EFFORT_LEVELS[effortIdx];
  const m = EFFORT_META[lvl];
  const fill = $("efFill") as HTMLElement;
  const thumb = $("efThumb") as HTMLElement;
  const val = $("efVal") as HTMLElement;
  const sparks = $("efSparks") as HTMLElement;
  if (!fill || !thumb || !val || !sparks) return;
  // 拖动中：thumb/fill 跟手连续移动（带阻尼吸附）；松手后：吸附到档位（CSS 过渡回弹）
  const dragging = effortDragPct !== null;
  const pos = dragging ? effortDragPct! : EFFORT_STOPS[effortIdx];
  thumb.style.left = pos + "%";
  fill.style.width = effortIdx === 0 && !dragging ? "0%" : pos + "%";
  fill.style.background = m.fill === "none" ? "transparent" : m.fill;
  val.textContent = t(effortCap(lvl));
  val.className = "ef-val " + m.cls;
  document.querySelectorAll("#efTrack .ef-ticks i").forEach((el, i) => {
    const tick = el as HTMLElement;
    tick.style.left = EFFORT_STOPS[i] + "%";
    tick.classList.toggle("on", effortIdx > 0 && EFFORT_STOPS[i] <= EFFORT_STOPS[effortIdx] && EFFORT_STOPS[i] > 0);
  });
  // 亮晶晶：数量随档位增多，流速随档位加快；每个按错峰节奏一闪一闪
  sparks.innerHTML = "";
  for (let k = 0; k < m.n; k++) {
    const d = document.createElement("i");
    d.style.setProperty("--dur", (m.dur * (0.8 + Math.random() * 0.5)).toFixed(2) + "s");
    d.style.setProperty("--del", (-Math.random() * m.dur * 1.6).toFixed(2) + "s");
    d.style.setProperty("--tw", (0.7 + Math.random() * 0.9).toFixed(2) + "s");
    d.style.setProperty("--twdel", (-Math.random() * 1.6).toFixed(2) + "s");
    d.style.top = (14 + Math.random() * 72) + "%";
    const sz = (1.6 + Math.random() * 2.2).toFixed(1);
    d.style.width = sz + "px";
    d.style.height = sz + "px";
    d.style.marginTop = (-Number(sz) / 2) + "px";
    sparks.appendChild(d);
  }
}
function effortFromEvent(e: PointerEvent): void {
  const tr = $("efTrack") as HTMLElement;
  if (!tr) return;
  const rect = tr.getBoundingClientRect();
  const pct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
  // 连续跟手 + 阻尼吸附：靠近档位点位时被磁性拉近，越近吸得越紧
  let best = 0;
  let bd = 1e9;
  EFFORT_STOPS.forEach((s, i) => { const d = Math.abs(s - pct); if (d < bd) { bd = d; best = i; } });
  const SNAP = 9; // 吸附半径（%）
  let pulled = pct;
  if (bd < SNAP) {
    const f = 1 - bd / SNAP; // 0→1，越近吸力越强
    pulled = EFFORT_STOPS[best] + (pct - EFFORT_STOPS[best]) * (1 - f * 0.85);
  }
  effortDragPct = pulled;
  if (best !== effortIdx) effortIdx = best; // 档位/亮晶晶/文案实时预览
  renderEffort();
}
(function initEffortSlider(): void {
  const tr = $("efTrack") as HTMLElement;
  if (!tr) return;
  let dragging = false;
  tr.addEventListener("pointerdown", (e) => {
    dragging = true;
    tr.classList.add("dragging");
    try { tr.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    ($("efThumb") as HTMLElement)?.classList.add("grabbing");
    effortFromEvent(e);
  });
  tr.addEventListener("pointermove", (e) => { if (dragging) effortFromEvent(e); });
  const done = () => {
    if (!dragging) return;
    dragging = false;
    effortDragPct = null;
    tr.classList.remove("dragging");
    ($("efThumb") as HTMLElement)?.classList.remove("grabbing");
    renderEffort(); // 松手吸附：thumb/fill 带阻尼回弹到最近档位
    void api.invoke("saveConfig", { reasoningEffort: EFFORT_LEVELS[effortIdx] });
  };
  tr.addEventListener("pointerup", done);
  tr.addEventListener("pointercancel", done);
})();

/** 插话不同于普通消息：用一条淡色引导条显示，不占用用户气泡 */function addInterject(text: string): void {
  showView("chat");
  const e = $("empty");
  if (e) e.remove();
  const d = document.createElement("div");
  d.className = "interject-line";
  const b = document.createElement("b");
  b.textContent = t("interjectTag");
  const s = document.createElement("span");
  s.textContent = text;
  d.append(b, s);
  chat.appendChild(d);
  scrollEnd();
}

/* ---------- 提问 / 危险确认：替换输入框的面板 ---------- */
function showAskPanel(open: boolean): void {
  const panel = $("askPanel");
  const wrap = $("inwrap");
  panel.hidden = !open;
  wrap.style.display = open ? "none" : "";
}
function renderAskOptions(): void {
  if (!askState || askState.mode !== "ask") return;
  const box = $("apOpts");
  box.innerHTML = "";
  askState.options.forEach((opt, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ap-opt" + (askState!.selected.has(i) ? " on" : "");
    const k = document.createElement("span");
    k.className = "ap-key";
    k.textContent = String.fromCharCode(65 + i);
    const s = document.createElement("span");
    s.textContent = opt;
    b.append(k, s);
    b.addEventListener("click", () => {
      if (!askState) return;
      if (askState.multiple) {
        if (askState.selected.has(i)) askState.selected.delete(i);
        else askState.selected.add(i);
      } else {
        askState.selected.clear();
        askState.selected.add(i);
      }
      renderAskOptions();
    });
    box.appendChild(b);
  });
  const custom = ($("apCustom") as HTMLTextAreaElement).value.trim();
  ($("apSend") as HTMLButtonElement).disabled = !askState.selected.size && !custom;
}
function openAskRequest(e: any): void {
  showView("chat");
  askState = { mode: "ask", id: String(e.id || ""), options: Array.isArray(e.options) ? e.options : [], multiple: !!e.multiple, selected: new Set() };
  $("apTitle").textContent = t("askPanelTitle");
  $("apIcon").textContent = "?";
  $("apQuestion").textContent = String(e.question || "");
  $("apDetail").style.display = "none";
  $("apOpts").style.display = "";
  ($("apCustom").parentElement as HTMLElement).style.display = "";
  $("apSend").style.display = "";
  $("apDeny").style.display = "none";
  $("apAllow").style.display = "none";
  ($("apCustom") as HTMLTextAreaElement).value = "";
  renderAskOptions();
  showAskPanel(true);
  ($("apCustom") as HTMLTextAreaElement).focus();
}
function openConfirmRequest(e: any): void {
  showView("chat");
  askState = { mode: "confirm", id: String(e.id || ""), options: [], multiple: false, selected: new Set() };
  $("apTitle").textContent = String(e.title || t("confirmPanelTitle"));
  $("apIcon").textContent = "!";
  $("apQuestion").textContent = "";
  const det = $("apDetail");
  det.textContent = String(e.detail || "");
  det.style.display = "";
  $("apOpts").style.display = "none";
  ($("apCustom").parentElement as HTMLElement).style.display = "none";
  $("apSend").style.display = "none";
  $("apDeny").style.display = "";
  $("apAllow").style.display = "";
  showAskPanel(true);
}
function closeAskPanel(): void {
  askState = null;
  showAskPanel(false);
}
function submitAsk(): void {
  if (!askState || askState.mode !== "ask") return;
  const custom = ($("apCustom") as HTMLTextAreaElement).value.trim();
  if (!askState.selected.size && !custom) return;
  const id = askState.id;
  const selected = Array.from(askState.selected).sort((a, b) => a - b);
  closeAskPanel();
  void api.invoke("askReply", id, { selected, custom });
}
function replyConfirm(ok: boolean): void {
  if (!askState || askState.mode !== "confirm") return;
  const id = askState.id;
  closeAskPanel();
  void api.invoke("confirmReply", id, ok);
}
$("apSend").addEventListener("click", submitAsk);
$("apAllow").addEventListener("click", () => replyConfirm(true));
$("apDeny").addEventListener("click", () => replyConfirm(false));
$("apStop").addEventListener("click", () => { closeAskPanel(); void api.invoke("stop"); });
($("apCustom") as HTMLTextAreaElement).addEventListener("input", renderAskOptions);
($("apCustom") as HTMLTextAreaElement).addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !(e as any).isComposing) { e.preventDefault(); submitAsk(); }
});

/* ---------- 对话中的提问/确认步骤卡片（默认折叠） ---------- */
function stepTitle(step: any): string {
  return step.kind === "confirm" ? String(step.title || t("confirmPanelTitle")) : t("askPanelTitle");
}
function stepStatusText(step: any): string {
  return t("step_" + String(step.status || "pending"));
}
function buildStepCard(step: any, open = false): HTMLDivElement {
  const d = document.createElement("div");
  d.className = "step-card" + (step.status === "pending" ? " pending" : "") + (open ? " open" : "");
  d.dataset.stepId = String(step.id || "");
  const head = document.createElement("div");
  head.className = "sc-head";
  head.innerHTML = '<span class="sc-ic"></span><span class="sc-title"></span><span class="sc-badge"></span><span class="sc-chev">⌄</span>';
  (head.querySelector(".sc-ic") as HTMLElement).textContent = step.kind === "confirm" ? "!" : "?";
  (head.querySelector(".sc-title") as HTMLElement).textContent = stepTitle(step);
  (head.querySelector(".sc-badge") as HTMLElement).textContent = stepStatusText(step);
  head.addEventListener("click", () => d.classList.toggle("open"));
  const body = document.createElement("div");
  body.className = "sc-body";
  const q = document.createElement("div");
  q.className = "sc-q";
  q.textContent = String(step.question || "");
  body.appendChild(q);
  if (Array.isArray(step.options) && step.options.length) {
    const list = document.createElement("div");
    list.className = "sc-opts";
    step.options.forEach((opt: string, i: number) => {
      const s = document.createElement("div");
      s.className = "sc-opt";
      s.textContent = `${String.fromCharCode(65 + i)}. ${opt}`;
      list.appendChild(s);
    });
    body.appendChild(list);
  }
  const ans = document.createElement("div");
  ans.className = "sc-answer";
  ans.textContent = step.kind === "confirm" ? stepStatusText(step) : String(step.answer || "");
  ans.style.display = step.answer || step.kind === "confirm" ? "" : "none";
  body.appendChild(ans);
  d.append(head, body);
  return d;
}
function appendStepCard(step: any, open = false): void {
  showView("chat");
  const card = buildStepCard(step, open);
  const body = curTurn ? curTurn.querySelector(".turn-body") as HTMLElement : null;
  (body || chat).appendChild(card);
  scrollEnd();
}
function updateStepCard(step: any): void {
  const el = chat.querySelector(`.step-card[data-step-id="${CSS.escape(String(step.id || ""))}"]`) as HTMLElement | null;
  if (!el) { appendStepCard(step, false); return; }
  el.classList.toggle("pending", step.status === "pending");
  const badge = el.querySelector(".sc-badge") as HTMLElement;
  if (badge) badge.textContent = stepStatusText(step);
  const ans = el.querySelector(".sc-answer") as HTMLElement;
  if (ans) {
    ans.textContent = step.kind === "confirm" ? stepStatusText(step) : String(step.answer || "");
    ans.style.display = step.answer || step.kind === "confirm" ? "" : "none";
  }
}


function paintContext(info: any): void {
  if (!info) return;
  ctxInfo = info;
  const pct = Math.min(100, Math.max(0, Number(info.pct) || 0));
  const R = 14, C = 2 * Math.PI * R;
  // 常态中灰（与浅灰轨道同系的圆环配色）；仅高占用时用警示色（70%+ 橙、90%+ 红）
  const color = pct >= 90 ? "var(--bad)" : pct >= 70 ? "var(--warn)" : "#a6adb3";
  document.querySelectorAll<SVGCircleElement>(".ctx-ring").forEach((ring) => {
    ring.setAttribute("stroke-dasharray", C.toFixed(2));
    ring.setAttribute("stroke-dashoffset", (C * (1 - pct / 100)).toFixed(2));
    ring.style.stroke = color;
  });
  document.querySelectorAll<HTMLElement>(".ctx-num").forEach((rt) => {
    rt.textContent = String(Math.round(pct));
    rt.style.fill = color;
  });
  const dockTitle = `${t("ctxTitle")} ${pct.toFixed(1)}% · ${info.usedText || ""}/${info.maxText || ""}`;
  document.querySelectorAll<HTMLElement>(".ctx-dock").forEach((dock) => { dock.title = dockTitle; });

  $("ctxPct").textContent = pct.toFixed(1) + "%";
  $("ctxUsed").textContent = t("ctxUsed") + " " + (info.usedText || "") + " / " + (info.maxText || "") +
    (info.estimated ? " · " + t("estTag") : " · " + t("calibTag"));
  const bar = $("ctxBar");
  bar.innerHTML = "";
  (info.parts || []).forEach((p: any) => {
    const i = document.createElement("i");
    i.style.width = (p.tokens / (info.max || 1) * 100).toFixed(2) + "%";
    i.style.background = CTX_COLORS[p.key] || "#9aa69f";
    i.title = t(CTX_KEYS[p.key] || p.key) + " " + p.pct.toFixed(1) + "%";
    bar.appendChild(i);
  });
  const rows = $("ctxRows");
  rows.innerHTML = "";
  (info.parts || []).forEach((p: any) => {
    const d = document.createElement("div");
    d.className = "cp-row";
    d.innerHTML = '<span class="dot"></span><span class="nm"></span><span class="pct"></span>';
    (d.querySelector(".dot") as HTMLElement).style.background = CTX_COLORS[p.key] || "#9aa69f";
    (d.querySelector(".nm") as HTMLElement).textContent = t(CTX_KEYS[p.key] || p.key);
    (d.querySelector(".pct") as HTMLElement).textContent = p.pct.toFixed(1) + "%";
    rows.appendChild(d);
  });
  $("ctxSrc").textContent = t(info.limitSource === "json" ? "ctxSourceJson"
    : info.limitSource === "provider" ? "ctxSourceProvider" : "ctxSourceFallback");
}
async function refreshContext(): Promise<void> {
  try { paintContext(await api.invoke("getContext")); } catch { /* 忽略 */ }
}

function updateWorkdirLabel(): void {
  const el = $("btnChooseWd").querySelector("span") as HTMLElement;
  // 未选择 = 默认工作目录（实际目录由主进程回退到 文档\ZYWindAIAgent）
  el.textContent = cfg.workdir
    ? (cfg.workdir.length > 32 ? "…" + cfg.workdir.slice(-30) : cfg.workdir)
    : t("workdirDefault");
  ($("c_wd") as HTMLInputElement).value = cfg.workdir || "";
}

/* ---------- 模型管理页 ---------- */
function fmtCtx(n: number): string {
  if (!n || n < 1000) return "—";
  return n >= 1000000 ? (n / 1000000).toFixed(1) + "M" : Math.round(n / 1000) + "K";
}
function avatarText(name: string): string {
  const s = String(name || "").trim();
  if (/[\u4e00-\u9fa5]/.test(s)) return s.slice(0, 2);
  return s.split(/[\s\-_]+/).filter(Boolean).map((x) => x[0]).join("").slice(0, 3).toUpperCase() || "AI";
}
/** 自定义模型统一图标：立方体 */
/* 自定义模型默认图标：浅灰底 + 黑色立方体（图片加载失败时的兜底也用它） */
const ICON_OLLAMA = "icons/ollama.svg";
const ICON_CUBE = "icons/cube.svg";
const SVG_CUBE_LIGHT = '<svg viewBox="0 0 48 48" width="34" height="34" aria-hidden="true"><rect width="48" height="48" rx="13" fill="#eceef0"/><g fill="none" stroke="#141414" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M24 9.5l11 6.2v13.6l-11 6.2-11-6.2V15.7l11-6.2z"/><path d="M24 35.5V22.3M24 22.3l11-6.6M24 22.3L13 15.7"/></g></svg>';
function findModelCard(id: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>(".mcard")].find((d) => d.dataset.id === id) || null;
}
function statusBadgeHtml(id: string): string {
  const st = modelStatus[id];
  if (!st || st.state === "idle") return `<span class="mc-badge idle">${t("badgeUntested")}</span>`;
  if (st.state === "testing") return `<span class="mc-badge idle">${t("badgeTesting")}</span>`;
  if (st.state === "ok") return `<span class="mc-badge ok">${t("badgeOk", { ms: st.ms ?? 0 })}</span>`;
  return `<span class="mc-badge bad">${t("badgeFail")}</span>`;
}
/** 云端模型卡片：与模型广场 1:1 —— 每条线路一张独立卡片（高速 / 普通），真实图标 + 真实线路文案 */
const SVG_CROWN = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 18h16M6 18v-6l6-4 6 4v6M9 18v-4h6v4"/></svg>';
function healthBarHtml(h: any): string {
  h = h || {};
  const has = h.status !== null && h.status !== undefined;
  const pct = has ? Math.max(0, Math.min(100, Number(h.status))) : 0;
  const cls = !has ? "" : pct >= 80 ? "hb-ok" : pct >= 40 ? "hb-mid" : "hb-bad";
  const lat = h.latencyMs !== null && h.latencyMs !== undefined ? (Number(h.latencyMs) / 1000).toFixed(2) + "s" : "—";
  const tps = h.tps !== null && h.tps !== undefined ? Number(h.tps).toFixed(1) + "t/s" : "—";
  return '<div class="health-bar"><span>状态</span>' +
    '<span class="hb-sig ' + cls + '"><i style="height:6px"></i><i style="height:9px"></i><i style="height:12px"></i></span>' +
    '<span class="sep"></span><span>延迟</span><b class="' + (has ? "" : "na") + '">' + lat + "</b>" +
    '<span class="sep"></span><span>吞吐</span><b class="' + (has ? "" : "na") + '">' + tps + "</b></div>";
}
function cloudCardHtml(m: any): DocumentFragment {
  const frag = document.createDocumentFragment();
  const rate = (v: number): string => String(Math.round(Number(v || 0) * 100) / 100);
  const mult = Number(m.multiplier || 1);
  const inR = rate(mult * Number(m.inWeight ?? 1));
  const outR = rate(mult * Number(m.outWeight ?? 1));
  // 与模型广场一致：展示全部线路，每条线路一张独立卡片（高速 + 普通）
  const routes: any[] = Array.isArray(m.routes) && m.routes.length
    ? m.routes
    : [{ fast: false, locked: false, health: null }];
  routes.forEach((route: any, ri: number) => {
    const isCur = currentRoute?.id === m.id && Number(currentRoute?.route) === ri;
    const fast = !!route.fast;
    const locked = !!route.locked;
    const desc = fast
      ? (locked
        ? "高速线路为 Pro / Ultra 会员专享，升级会员即可使用；实际消耗 = 真实 token × 上方倍率，实时从余额扣除。"
        : "高速专属通道，优先调度、延迟更低；实际消耗 = 真实 token × 上方倍率，实时从余额扣除。")
      : "普通线路所有人可用；实际消耗 = 真实 token × 上方倍率，实时从余额扣除。";
    const badges = fast
      ? '<span class="fast-badge">' + SVG_BOLT + "高速线路</span>" +
        (locked ? '<span class="vip-badge">' + SVG_LOCK + "会员专享</span>" : "")
      : '<span class="std-badge">普通线路</span>';
    const icon = String(m.icon || "");
    const d = document.createElement("div");
    d.className = "mcard cm" + (isCur ? " current" : "");
    d.dataset.id = m.id + "#" + ri;
    d.innerHTML =
      '<div class="mcard-top"><div class="mcard-logo">' +
      (icon ? '<img src="' + esc(icon) + '" alt="" loading="lazy">' : esc(avatarText(m.name))) +
      '</div><div class="mcard-id"><b>' + esc(m.name) + "</b>" + badges + "</div>" +
      '<div class="mcard-act"></div></div>' +
      '<p class="mcard-desc">' + esc(desc) + "</p>" +
      '<div class="mcard-price num">输入 ' + inR + "×<small>输出 " + outR + "×</small></div>" +
      '<div class="mcard-meta"><span>积分 / 千 token（输入 · 输出）</span><span>' +
      (fast ? "高速线路" : "普通线路") + "</span></div>" +
      '<div class="mcard-foot">' + healthBarHtml(route.health) + "</div>" +
      '<div class="mc-result"></div>';
    // 图标加载失败时回退为模型名首字，避免出现破图
    const logoBox = d.querySelector(".mcard-logo") as HTMLElement | null;
    const logoImg = logoBox?.querySelector("img") as HTMLImageElement | null;
    if (logoBox && logoImg) {
      logoImg.addEventListener("error", () => { logoBox.textContent = avatarText(m.name); });
    }
    const acts = d.querySelector(".mcard-act") as HTMLElement;
    const mk = (label: string, danger = false): HTMLButtonElement => {
      const b = document.createElement("button");
      b.textContent = label;
      if (danger) b.className = "danger";
      acts.appendChild(b);
      return b;
    };
    mk(t("opTest")).addEventListener("click", async () => {
      modelStatus[m.id] = { state: "testing" };
      renderModelPage();
      const r = await api.invoke("testConnection", m.id, ri);
      modelStatus[m.id] = r.ok ? { state: "ok", ms: r.ms } : { state: "bad" };
      renderModelPage();
      const res = d.querySelector(".mc-result") as HTMLElement;
      if (res) {
        res.textContent = (r.detail || "") + (r.ms !== undefined ? " · " + r.ms + "ms" : "");
        res.classList.add("show");
      }
    });
    const use = mk(t("opUse"));
    if (locked) {
      use.disabled = true;
      use.title = t("fastLockedTip");
    }
    use.addEventListener("click", async () => {
      await api.invoke("setModel", m.id, ri);
      currentRoute = { id: m.id, route: ri };
      syncModelSelectors(currentRoute);
      renderModelPage();
    });
    frag.appendChild(d);
  });
  return frag;
}
function modelCardHtml(m: any): HTMLElement {
  const isCur = currentRoute?.id === m.id;
  const d = document.createElement("div");
  d.className = "mcard" + (isCur ? " current" : "");
  d.dataset.id = m.id;
  d.innerHTML =
    '<div class="mc-top"><div class="mc-avatar"></div><div class="mc-info">' +
    '<div class="mc-name"></div><div class="mc-meta"></div></div><div class="mc-badges"></div></div>' +
    '<div class="mc-routes"></div><div class="mc-acts"></div><div class="mc-result"></div>';
  const avatar = d.querySelector(".mc-avatar") as HTMLElement;
  const iconSrc = String(m.icon || "");
  if (iconSrc) {
    avatar.innerHTML = '<img src="' + esc(iconSrc) + '" alt="" loading="lazy">';
    const img = avatar.querySelector("img") as HTMLImageElement | null;
    if (img) img.addEventListener("error", () => { avatar.innerHTML = SVG_CUBE_LIGHT; });
  } else {
    avatar.innerHTML = SVG_CUBE_LIGHT;
  }
  (d.querySelector(".mc-name") as HTMLElement).textContent = m.name;
  (d.querySelector(".mc-meta") as HTMLElement).textContent =
    t("routeCount", { n: m.routes?.length || 0 }) + " · " + t("ctxCap", { n: fmtCtx(m.contextLength) }) +
    (m.cloud ? " · " + t("cloudMultiplier", { n: m.multiplier ?? 1 }) : "");
  const badges = d.querySelector(".mc-badges") as HTMLElement;
  if (isCur) badges.innerHTML = `<span class="mc-badge cur">${t("badgeCurrent")}</span>`;
  badges.insertAdjacentHTML("beforeend", statusBadgeHtml(m.id));
  (d.querySelector(".mc-routes") as HTMLElement).textContent =
    (m.routes || []).map((r: any) => r.label).join(" · ");

  const acts = d.querySelector(".mc-acts") as HTMLElement;
  const mk = (act: string, label: string, danger = false): HTMLButtonElement => {
    const b = document.createElement("button");
    b.dataset.act = act;
    b.textContent = label;
    if (danger) b.className = "danger";
    acts.appendChild(b);
    return b;
  };
  mk("test", t("opTest")).addEventListener("click", async () => {
    modelStatus[m.id] = { state: "testing" };
    renderModelPage();
    const r = await api.invoke("testConnection", m.id, 0);
    modelStatus[m.id] = r.ok ? { state: "ok", ms: r.ms } : { state: "bad" };
    renderModelPage();
    const card = findModelCard(m.id);
    const res = card?.querySelector(".mc-result") as HTMLElement | undefined;
    if (res) {
      res.textContent = (r.detail || "") + (r.ms !== undefined ? " · " + r.ms + "ms" : "");
      res.classList.add("show");
    }
  });
  mk("use", t("opUse")).addEventListener("click", async () => {
    await api.invoke("setModel", m.id, 0);
    currentRoute = { id: m.id, route: 0 };
    syncModelSelectors(currentRoute);
    renderModelPage();
  });
  if (m.custom) {
    mk("edit", t("opEdit")).addEventListener("click", () => openCustomForm(m.id));
    mk("del", t("opDelete"), true).addEventListener("click", async () => {
      if (!window.confirm(t("confirmDelete"))) return;
      const r = await api.invoke("deleteCustomModel", m.id);
      if (r?.ok) { delete modelStatus[m.id]; await refreshState(); }
    });
  }
  return d;
}
function renderModelPage(): void {
  const cu = $("customList");
  if (!cu) return;
  cu.innerHTML = "";
  const custom = models.filter((m) => m.custom);
  const cloudList = models.filter((m) => m.cloud);
  custom.forEach((m) => cu.appendChild(modelCardHtml(m)));
  if (!custom.length) cu.innerHTML = `<div class="empty-card">${t("noCustom")}</div>`;
  const cl = $("cloudList");
  if (cl) {
    cl.innerHTML = "";
    cloudList.forEach((m) => cl.appendChild(cloudCardHtml(m)));
    if (!cloudList.length) {
      cl.innerHTML = `<div class="empty-card">${cloud.loggedIn ? t("noBuiltin") : t("cloudNeedLogin")}</div>`;
    }
  }
  const notice = $("cloudModelNotice");
  if (notice) notice.textContent = cloud.loggedIn ? "" : t("cloudNeedLogin");
  $("customCnt").textContent = t("modelCount", { n: custom.length });
  const cc = $("cloudCnt");
  if (cc) cc.textContent = cloud.loggedIn ? t("modelCount", { n: cloudList.length }) : "";
  const libNotice = $("libNotice");
  if (libNotice) libNotice.textContent = cloud.loggedIn ? t("cloudModelsDynamic") : t("cloudNeedLogin");
}

/* ---------- 技能库页 ---------- */
let skillCategories: any[] = [];

function setSkMsg(text: string, err = false): void {
  const el = $("sk_msg");
  if (!el) return;
  el.textContent = text;
  el.className = err ? "err" : (text ? "ok" : "");
}

function fillSkillCats(): void {
  const sel = $("sk_cat") as HTMLSelectElement;
  if (!sel) return;
  const want = skillCategories.map((c) => c.key).join("|");
  if (sel.dataset.filled === want) return;
  sel.innerHTML = "";
  skillCategories.forEach((c) => {
    const o = document.createElement("option");
    o.value = c.key;
    o.textContent = c.label;
    sel.appendChild(o);
  });
  sel.dataset.filled = want;
}

function skillCard(s: any): HTMLElement {
  const d = document.createElement("div");
  d.className = "sk-card";
  const top = document.createElement("div");
  top.className = "sk-card-top";
  const nm = document.createElement("div");
  nm.className = "sk-card-name";
  nm.textContent = s.name;
  const badge = document.createElement("span");
  badge.className = "sk-badge" + (s.builtin ? " builtin" : "");
  badge.textContent = s.builtin ? t("skillBuiltin") : t("skillCustom");
  top.append(nm, badge);
  if (!s.builtin) {
    const del = document.createElement("button");
    del.className = "sk-del";
    del.title = t("skillDelete");
    del.textContent = "×";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      const r = await api.invoke("deleteSkill", s.name);
      if (r?.ok) {
        skillsList = r.skills || [];
        setSkMsg(t("skillDeleted", { name: s.name }), false);
        void renderSkillsPage();
        void refreshState();
      } else setSkMsg(r?.error || t("skillSaveFail"), true);
    });
    top.appendChild(del);
  }
  const desc = document.createElement("div");
  desc.className = "sk-card-desc";
  desc.textContent = s.desc || "";
  const body = document.createElement("div");
  body.className = "sk-card-body";
  d.append(top, desc, body);
  d.addEventListener("click", async () => {
    const opened = d.classList.toggle("open");
    if (opened && !body.dataset.loaded) {
      body.textContent = t("loading");
      const r = await api.invoke("readSkill", s.name);
      body.textContent = r?.content || t("noTextOutput");
      body.dataset.loaded = "1";
    }
  });
  return d;
}

async function renderSkillsPage(): Promise<void> {
  const r = await api.invoke("getSkills");
  if (r?.categories) skillCategories = r.categories;
  if (r?.skills) skillsList = r.skills;
  fillSkillCats();
  const box = $("skillsGroups");
  if (!box) return;
  box.innerHTML = "";
  const groups = new Map<string, any[]>();
  skillsList.forEach((s: any) => {
    const k = s.category || "自定义";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(s);
  });
  const order = skillCategories.map((c) => c.key);
  const keys = [
    ...order.filter((k) => groups.has(k)),
    ...[...groups.keys()].filter((k) => !order.includes(k)),
  ];
  keys.forEach((k) => {
    const meta = skillCategories.find((c) => c.key === k);
    const sec = document.createElement("section");
    sec.className = "sk-group";
    const head = document.createElement("div");
    head.className = "sk-group-head";
    const h3 = document.createElement("h3");
    h3.textContent = meta?.label || k;
    const sp = document.createElement("span");
    sp.textContent = meta?.hint || "";
    head.append(h3, sp);
    const grid = document.createElement("div");
    grid.className = "sk-grid";
    groups.get(k)!.forEach((s) => grid.appendChild(skillCard(s)));
    sec.append(head, grid);
    box.appendChild(sec);
  });
  if (!keys.length) box.innerHTML = `<div class="empty-card">${t("noSkills")}</div>`;
}

/* ---------- 标签页：x 只关闭标签，不删除对话 ---------- */
function loadTabs(): string[] {
  try { const a = JSON.parse(localStorage.getItem("zywindaiagent_tabs") || "[]"); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
let openTabs: string[] = loadTabs();
function saveTabs(): void { localStorage.setItem("zywindaiagent_tabs", JSON.stringify(openTabs)); }
function ensureTab(id: string): void {
  if (!id) return;
  if (!openTabs.includes(id)) { openTabs.push(id); if (openTabs.length > 30) openTabs.shift(); saveTabs(); }
}
function closeTab(id: string): void {
  openTabs = openTabs.filter((x) => x !== id);
  saveTabs();
  renderTabs();
  if (id === currentSessionId) {
    const next = openTabs.find((x) => sessions.some((s) => s.id === x));
    if (next) void switchToSession(next);
    else { currentSessionId = ""; showView("home"); }
  }
}
/** 会话按工作目录分组：目录名作组头，默认目录显示「默认工作目录」，组头可一键打开文件夹 */
function renderSessions(): void {
  const box = $("convList");
  box.innerHTML = "";
  if (!sessions.length) {
    const d = document.createElement("div");
    d.className = "conv";
    d.textContent = t("newChatTitle");
    box.appendChild(d);
    return;
  }
  // 按 workdir 聚合：键必须规范化，否则同一目录会因空值/大小写/分隔符差异拆成多个组
  // （默认目录、空值、文档\ZYWindAIAgent 一律归入同一个「默认工作目录」组）
  const groupKey = (wd: string): string => {
    const isDefault = !wd || wd === "文档/ZYWindAIAgent" || /[\\/]ZYWindAIAgent$/i.test(wd);
    if (isDefault) return "__default__";
    return wd.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  };
  const groups = new Map<string, { key: string; list: any[] }>();
  sessions.forEach((s: any) => {
    const wd = String(s.workdir || "");
    const key = groupKey(wd);
    if (!groups.has(key)) groups.set(key, { key, list: [] });
    groups.get(key)!.list.push(s);
  });
  groups.forEach(({ key, list }) => {
    const wd = key === "__default__" ? "" : (list[0]?.workdir || "");
    const group = document.createElement("div");
    group.className = "conv-group";
    const isDefault = key === "__default__";
    const head = document.createElement("div");
    head.className = "conv-ghead";
    head.title = wd || t("defaultWorkdir");
    head.innerHTML =
      '<svg class="gico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h6l2 2h10v10H3z"/></svg>' +
      '<span class="gname"></span>';
    (head.querySelector(".gname") as HTMLElement).textContent = isDefault ? t("defaultWorkdir") : (wd.split(/[\\/]/).filter(Boolean).pop() || wd);
    // 一键在文件夹中打开工作目录
    const open = document.createElement("button");
    open.className = "gopen";
    open.title = t("openWorkdir");
    open.setAttribute("aria-label", t("openWorkdir"));
    open.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h6l2 2h10v10H3z"/></svg>';
    open.addEventListener("click", async (e) => {
      e.stopPropagation();
      const r = await api.invoke("openWorkdirFolder", wd);
      if (r && r.ok === false) addSys(t("failed"));
    });
    head.appendChild(open);
    group.appendChild(head);
    const body = document.createElement("div");
    body.className = "conv-gbody";
    list.forEach((s: any) => {
      const d = document.createElement("div");
      d.className = "conv" + (s.id === currentSessionId ? " active" : "");
      const span = document.createElement("span");
      span.className = "ct";
      span.textContent = s.title || t("newChatTitle");
      d.appendChild(span);
      d.addEventListener("click", async () => {
        ensureTab(s.id);
        renderTabs();
        await switchToSession(s.id);
      });
      const del = document.createElement("button");
      del.className = "conv-del";
      del.title = t("deleteConv");
      del.setAttribute("aria-label", t("deleteConv"));
      del.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/></svg>';
      del.addEventListener("click", async (e) => {
        e.stopPropagation();
        const title = s.title || t("newChatTitle");
        if (!window.confirm(t("deleteConvConfirm", { title }))) return;
        const r = await api.invoke("deleteSession", s.id);
        if (!r?.ok) addSys(r?.error || t("failed"));
      });
      d.appendChild(del);
      body.appendChild(d);
    });
    group.appendChild(body);
    box.appendChild(group);
  });
}
function renderTabs(): void {
  const box = $("tabs");
  box.innerHTML = "";
  openTabs.forEach((id) => {
    const s = sessions.find((x) => x.id === id);
    if (!s) return;
    const d = document.createElement("div");
    d.className = "tab" + (id === currentSessionId ? " active" : "");
    // 后台在跑的会话：只在标签栏用停止方块体现，不再额外显示圆点
    // 运行中：tab 左侧显示红色方块，点击停止该任务
    if (id === currentSessionId && running) {
      const ts = document.createElement("button");
      ts.className = "ts";
      ts.title = t("stopTip");
      ts.setAttribute("aria-label", t("stopTip"));
      ts.innerHTML = '<svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true"><rect x="2" y="2" width="10" height="10" rx="2.4" fill="#e03131"/></svg>';
      ts.addEventListener("click", (e) => { e.stopPropagation(); void api.invoke("stop"); });
      d.appendChild(ts);
    }
    const tt = document.createElement("span");
    tt.className = "tt";
    tt.textContent = s.title || t("newChatTitle");
    const tx = document.createElement("button");
    tx.className = "tx";
    tx.textContent = "×";
    tx.title = t("closeTab");
    d.appendChild(tt);
    if (id === currentSessionId) {
      const te = document.createElement("button");
      te.className = "te";
      te.title = t("editTitle");
      te.setAttribute("aria-label", t("editTitle"));
      te.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
      te.addEventListener("click", (e) => { e.stopPropagation(); beginTitleEdit(id, tt); });
      d.appendChild(te);
    }
    d.appendChild(tx);
    d.addEventListener("click", () => void switchToSession(id));
    tx.addEventListener("click", (e) => { e.stopPropagation(); closeTab(id); });
    box.appendChild(d);
  });
}
/** 顶部标签标题行内编辑：回车/失焦保存，Esc 取消 */
function beginTitleEdit(id: string, tt: HTMLElement): void {
  if (document.querySelector(".t-edit-inp")) return;
  const cur = (sessions.find((s: any) => s.id === id)?.title) || "";
  const box = document.createElement("input");
  box.className = "t-edit-inp";
  box.value = cur;
  box.maxLength = 60;
  tt.replaceWith(box);
  box.focus();
  box.select();
  let done = false;
  const finish = (save: boolean): void => {
    if (done) return;
    done = true;
    const v = box.value.trim();
    if (save && v && v !== cur) {
      void api.invoke("renameSession", id, v).then(() => renderTabs());
    } else {
      renderTabs();
    }
  };
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  box.addEventListener("blur", () => finish(true));
  box.addEventListener("click", (e) => e.stopPropagation());
  box.addEventListener("mousedown", (e) => e.stopPropagation());
}
/** 切换会话（任务运行中也允许：原任务转入后台继续跑，tab 显示运行角标） */
async function switchToSession(id: string): Promise<void> {
  if (!id || id === currentSessionId) return;
  if (running && currentSessionId) {
    bgRunning.add(currentSessionId);
    clearInterval(turnTimer);
    turnTimer = 0;
    curTurn = null;
    running = false;
    send.classList.remove("stop");
  }
  pendingSwitch = true;
  try {
    await api.invoke("switchSession", id);
  } catch {
    pendingSwitch = false;
  }
}
function applySessionState(e: any): void {
  const inModelPage = $("modelView").classList.contains("show");
  // 只有真的换了会话才收起残留的提问/确认面板（删除别的会话、改名等不应打断当前面板）
  if (String(e.sessionId || "") !== currentSessionId) closeAskPanel();
  currentSessionId = e.sessionId || "";
  sessions = e.sessions || [];
  currentRoute = e.currentRoute || e.model || null;
  openTabs = openTabs.filter((id) => sessions.some((s) => s.id === id));
  ensureTab(currentSessionId);
  saveTabs();
  renderSessions();
  renderTabs();
  sessionArtifacts = Array.isArray(e.artifacts) ? e.artifacts : [];
  sessionSteps = Array.isArray(e.steps) ? e.steps : [];
  sessionEvents = Array.isArray(e.events) ? e.events : [];
  usageByTurn = e.usageByTurn && typeof e.usageByTurn === "object" ? e.usageByTurn : {};
  elapsedByTurn = e.elapsedByTurn && typeof e.elapsedByTurn === "object" ? e.elapsedByTurn : {};
  queueTexts = Array.isArray(e.queue) ? e.queue : [];
  renderQueue();
  renderArtifactSidebar();
  renderHistory(e.history || []);
  renderTasks(e.tasks || []);
  syncModelSelectors(currentRoute);
  showView(inModelPage ? "model" : (e.history || []).length ? "chat" : "home");
  if (e.history?.length && !inModelPage) scrollEnd();
  restoreDrafts();
}

/* ---------- turn 构建 ---------- */
/* ---------- 回合折叠状态：按会话记在本地，重启后保留 ---------- */
function foldKey(): string { return "zywind_fold_" + (currentSessionId || "new"); }
function foldedTurns(): number[] {
  try {
    const a = JSON.parse(localStorage.getItem(foldKey()) || "[]");
    return Array.isArray(a) ? a.map(Number).filter((n) => Number.isFinite(n)) : [];
  } catch { return []; }
}
function saveFold(turnIndex: number, collapsed: boolean): void {
  let arr = foldedTurns();
  const has = arr.includes(turnIndex);
  if (collapsed && !has) arr.push(turnIndex);
  if (!collapsed && has) arr = arr.filter((x) => x !== turnIndex);
  try { localStorage.setItem(foldKey(), JSON.stringify(arr)); } catch { /* 忽略 */ }
}
function makeTurn(done: boolean, turnIndex = -1): HTMLDivElement {
  const d = document.createElement("div");
  d.className = "turn";
  d.dataset.turnIndex = String(turnIndex);
  d.innerHTML =
    '<div class="turn-head"><span class="ts-status" data-lang-key="' + (done ? "turnDone" : "turnRunning") + '"></span>' +
    '<span class="ts-time"></span><span class="sp"></span><span class="chev">⌄</span></div>' +
    '<div class="turn-body"></div><div class="turn-artifacts"></div>';
  ((d.querySelector(".ts-status") as HTMLElement)).textContent = t(done ? "turnDone" : "turnRunning");
  (d.querySelector(".ts-time") as HTMLElement).textContent = done ? "" : t("elapsed") + " " + fmtDur(0);
  if (done && turnIndex >= 0 && foldedTurns().includes(turnIndex)) d.classList.add("collapsed");
  (d.querySelector(".turn-head") as HTMLElement).addEventListener("click", () => {
    d.classList.toggle("collapsed");
    if (turnIndex >= 0) saveFold(turnIndex, d.classList.contains("collapsed"));
  });
  return d;
}
function startTurn(startedAt?: number): void {
  void startedAt; // 基准一律取事件到达时刻（主进程时钟与渲染层同机，到达即开始）
  lastEvtAt = Date.now();
  slowNoticeShown = false;
  suppressStream = false;
  // 上一回合若因事件丢失没走到 run_done，先补收尾，避免残留「执行中」假状态与错乱计时
  if (curTurn) {
    clearInterval(turnTimer);
    const st = curTurn.querySelector(".ts-status") as HTMLElement;
    if (st) { st.dataset.langKey = "turnDone"; st.textContent = t("turnDone"); }
    const tm = curTurn.querySelector(".ts-time") as HTMLElement;
    if (tm) tm.textContent = t("elapsed") + " " + fmtDur(curElapsed());
    curTurn = null;
  }
  hideEmpty();
  showView("chat");
  curTurn = makeTurn(false, currentTurnIndex);
  chat.appendChild(curTurn);
  curAnswer = null;
  answerText = "";
  curThinkAct = null;
  pendingToolActs = [];
  pendingTurnArtifacts = [];
  // 计时基准 = 渲染层收到 run_start 的时刻（与用户看到的"执行中"起点一致，秒表与真实时间严格同步）
  turnStart = Date.now();
  turnPausedMs = 0;
  turnPausedAt = 0;
  stepsCount = 0;
  usageTurn = { pt: 0, ct: 0 };
  clearInterval(turnTimer);
  turnTimer = window.setInterval(() => {
    if (!curTurn) return;
    (curTurn.querySelector(".ts-time") as HTMLElement).textContent = t("elapsed") + " " + fmtDur(curElapsed());
  }, 100);
  scrollEnd();
}
function actMeta(name: string, args: any): { icon: string; labelKey: string; target: string } {
  const base = (v: any) => String(v || "").split(/[\\/]/).pop() || String(v || "");
  switch (name) {
    case "pwsh": return { icon: ICON.run, labelKey: "actRun", target: String(args.command || "").split("\n")[0].slice(0, 70) };
    case "read": return { icon: ICON.file, labelKey: "actRead", target: base(args.file_path) };
    case "read_image": return { icon: ICON.image, labelKey: "actViewImage", target: base(args.file_path) };
    case "write": return { icon: ICON.write, labelKey: "actWrite", target: base(args.file_path) };
    case "edit": return { icon: ICON.write, labelKey: "actWriteReplace", target: base(args.file_path) };
    case "apply_patch": return { icon: ICON.write, labelKey: "actPatch", target: "" };
    case "glob": return { icon: ICON.search, labelKey: "actGlob", target: String(args.pattern || "") };
    case "grep": return { icon: ICON.search, labelKey: "actGrep", target: String(args.pattern || "") };
    case "web_search": return { icon: ICON.search, labelKey: "actSearchTool", target: String(args.query || "").slice(0, 70) };
    case "web_fetch": return { icon: ICON.search, labelKey: "actFetch", target: String(args.url || "").slice(0, 70) };
    case "job_list":
    case "job_output":
    case "job_kill": return { icon: ICON.run, labelKey: "actJob", target: String(args.job_id || "") };
    case "skill": {
      const a = String(args.action || "list");
      if (a === "save") return { icon: ICON.skill, labelKey: "actSkillSave", target: String(args.name || "") };
      if (a === "load") return { icon: ICON.skill, labelKey: "actSkill", target: String(args.name || "") };
      return { icon: ICON.skill, labelKey: "actSkillSearch", target: "" };
    }
    case "todo_write": return { icon: ICON.todo, labelKey: "actTodo", target: (Array.isArray(args.todos) ? args.todos.length : 0) + " " + t("statSteps") };
    case "ask_user_question": return { icon: ICON.steps, labelKey: "actAsk", target: "" };
    case "present": return { icon: ICON.file, labelKey: "actPresent", target: (Array.isArray(args.files) ? args.files.length : 0) + " " + t("statSteps") };
    case "office_edit": return { icon: ICON.write, labelKey: "actOffice", target: base(args.path) };
    case "ppt_create":
    case "ppt_add_slide": return { icon: ICON.write, labelKey: "actPpt", target: base(args.path) };
    case "doc_create": return { icon: ICON.write, labelKey: "actDoc", target: base(args.path) };
    case "xlsx_create": return { icon: ICON.write, labelKey: "actSheet", target: base(args.path) };
    default: return { icon: ICON.steps, labelKey: "actArtifact", target: name };
  }
}
function addAct(icon: string, labelKey: string, target: string, live: boolean): HTMLDivElement {
  if (!curTurn) curTurn = makeTurn(true, currentTurnIndex), chat.appendChild(curTurn);
  // 关键：动作行插入前先封段——已流出的回答停在时间线原位（模型说话 → 动作 → 再说话 按真实先后交错），
  // 之后的流式文字另起一个回答块排在动作行之后，不再把前面的话堆到整轮末尾
  sealAnswer();
  const body = curTurn.querySelector(".turn-body") as HTMLElement;
  const d = document.createElement("div");
  d.className = "act" + (live ? " open" : "");
  d.innerHTML =
    '<div class="act-head">' + icon +
    '<span class="act-name" data-lang-key="' + labelKey + '"></span>' +
    '<span class="act-target"></span><span class="sp"></span>' +
    (live ? '<span class="spin"></span>' : '') + '<span class="chev">›</span></div>' +
    '<div class="act-body"></div>';
  (d.querySelector(".act-name") as HTMLElement).textContent = t(labelKey);
  (d.querySelector(".act-target") as HTMLElement).textContent = target;
  (d.querySelector(".act-head") as HTMLElement).addEventListener("click", () => d.classList.toggle("open"));
  body.appendChild(d);
  scrollEnd();
  return d;
}
function setActArgs(d: HTMLDivElement, args: any): void {
  let pretty = "";
  try { pretty = JSON.stringify(args, null, 2); } catch { pretty = String(args ?? ""); }
  const body = d.querySelector(".act-body") as HTMLElement;
  body.innerHTML = '<div class="lbl">' + t("callArgs") + '</div><pre class="args"></pre>';
  (body.querySelector(".args") as HTMLElement).textContent = pretty;
}
function actBadge(head: HTMLElement, text: string, cls: string): void {
  const b = document.createElement("span");
  b.className = "badge " + cls;
  b.textContent = text;
  // 顺序：写文件 +147 -122 —— 徽标加在尾部空白前（状态文字已不再显示）
  head.querySelector(".sp")?.before(b);
}
function actSection(labelKey: string, value: string, cls = "pre"): HTMLElement {
  const wrap = document.createElement("div");
  const l = document.createElement("div");
  l.className = "sec-lbl";
  l.textContent = t(labelKey);
  const v = document.createElement("pre");
  v.className = cls;
  v.textContent = value || "(空)";
  wrap.append(l, v);
  return wrap;
}
function fillAct(d: HTMLDivElement | null, ok: boolean, preview: string, live = true, meta?: any): void {
  if (!d) return;
  const head = d.querySelector(".act-head") as HTMLElement;
  head.querySelector(".spin")?.remove();
  if (meta?.kind === "edit" && live) {
    actBadge(head, "+" + (meta.added || 0), "add");
    actBadge(head, "-" + (meta.removed || 0), "del");
  } else if (meta?.kind === "command" && live) {
    actBadge(head, "exit " + meta.exitCode, meta.exitCode === 0 ? "exit-ok" : "err");
  }
  if (!ok) d.classList.add("has-error");
  const body = d.querySelector(".act-body") as HTMLElement;

  if (meta?.kind === "edit") {
    const info = document.createElement("div");
    info.className = "no-prev";
    info.textContent = (meta.mode === "replace" ? t("actWriteReplace") : t("actWrite")) +
      " · " + (meta.path || "") + "  +" + (meta.added || 0) + " / -" + (meta.removed || 0);
    body.appendChild(info);
    const sec = document.createElement("div");
    sec.className = "sec-lbl";
    sec.textContent = meta.mode === "replace" ? t("replaceDetail") : t("writeDetail");
    const pre = document.createElement("pre");
    pre.className = "diffln";
    pre.textContent = meta.detail || preview;
    body.append(sec, pre);
  } else if (meta?.kind === "command") {
    body.appendChild(actSection("execCommand", meta.command || "", "cmdline"));
    if (meta.stdinBytes !== undefined) {
      body.appendChild(actSection("stdIn", t("stdInMeta", { bytes: meta.stdinBytes, lines: meta.stdinLines || 0 })));
    }
    body.appendChild(actSection("exitCode", String(meta.exitCode)));
    body.appendChild(actSection("execResult", preview));
  } else {
    const lbl = document.createElement("div");
    lbl.className = "lbl";
    lbl.textContent = t("execResult");
    const pre = document.createElement("pre");
    pre.textContent = preview || "";
    body.append(lbl, pre);
  }
  if (meta?.error || (!ok && preview)) {
    const err = document.createElement("div");
    err.className = "errbox";
    err.textContent = (meta?.error ? meta.error + (meta.hint ? "\n" + meta.hint : "") : preview);
    body.appendChild(err);
  }
  // 结束后一律自动收起：成功和失败都一样。
  // 之前失败的命令会一直展开，一次报错就在对话里留一大块红框，往上翻全是屏障。
  if (live) d.classList.remove("open");
}
function closeThink(): void {
  if (!curThinkAct) return;
  (curThinkAct.querySelector(".act-target") as HTMLElement).textContent = fmtDur(Date.now() - thinkStart);
  curThinkAct.querySelector(".spin")?.remove();
  curThinkAct.classList.remove("open");
  curThinkAct = null;
}
function thinkAppend(txt: string): void {
  if (!curThinkAct) {
    // 空增量（个别上游会先发一个空 reasoning）不要开出一个「深度思考 0ms」的假进度条
    if (!String(txt || "").trim()) return;
    curThinkAct = addAct(ICON.think, "actThink", "思考中…", true);
    curThinkAct.classList.add("think");
    (curThinkAct.querySelector(".act-body") as HTMLElement).textContent = "";
    thinkStart = Date.now();
  }
  const body = curThinkAct.querySelector(".act-body") as HTMLElement;
  body.textContent += txt;
  if (nearBottom()) scrollEnd();
}
function scheduleAnswer(): void {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    if (!curAnswer) return;
    const keep = nearBottom();
    curAnswer.innerHTML = renderMarkdown(answerText);
    if (keep) scrollEnd();
  });
}
/** 封段：把当前正在流式的回答定稿在原位并结束该段，之后的文字另起新回答块 */
function sealAnswer(): void {
  if (renderPending && curAnswer) {
    renderPending = false;
    curAnswer.innerHTML = renderMarkdown(answerText);
  }
  curAnswer = null;
  answerText = "";
}
function ensureAnswer(): void {
  if (curAnswer || !curTurn) return;
  // AI 又开口说话了：前面这一串思考/工具调用立刻收成一行摘要（默认收起，点一下展开）。
  // 位置就在这里：既不会把正在看的动作卡片提前藏掉，又保证「两段 AI 正文之间」的过程是折叠的。
  foldActs(curTurn);
  curAnswer = document.createElement("div");
  curAnswer.className = "answer";
  (curTurn.querySelector(".turn-body") as HTMLElement).appendChild(curAnswer);
}
/** 找到流式正文里工具调用 JSON 的起点（返回 -1 表示没有） */
function findToolJsonStart(s: string): number {
  const pats = [
    /<\s*tool_?call/i,
    /@@TOOL/,
    /```(?:json|JSON)?[^\n]*\n\s*\[\s*\{/,
    /\[\s*\{\s*"(?:tool|tool_name|toolName)"\s*:/,
    /^\s*\{\s*"(?:tool|tool_name|toolName)"\s*:/m,
  ];
  for (const re of pats) {
    const m = re.exec(s);
    if (m) return m.index;
  }
  return -1;
}
function appendAnswer(txt: string): void {
  if (!curTurn) startTurn();
  ensureAnswer();
  if (suppressStream) { answerText = ""; return; }
  answerText += txt;
  const cut = findToolJsonStart(answerText);
  if (cut >= 0) {
    // 工具调用已经开始输出：立刻停流，保留调用前的说明文字，代码块不上屏
    const keep = answerText.slice(0, cut).trim();
    answerText = keep;
    suppressStream = true;
    renderPending = false;
    if (curAnswer) curAnswer.innerHTML = keep ? renderMarkdown(keep) : "";
    if (keep) scrollEnd();
    return;
  }
  scheduleAnswer();
}
function currentModelLabel(): string {
  const v = modelSels[0].value;
  const [id, route] = v.split("||");
  const m = models.find((x: any) => x.id === id);
  if (!m) return v ? id : "—";
  const r = m.routes?.[Number(route) || 0] || m.routes?.[0];
  if (!r) return m.name;
  // 云端统一模型只显示「高速线路 / 普通线路」，不再出现线路1 / 线路2
  if (m.cloud) return `${m.name} · ${r.fast ? "高速线路" : "普通线路"}`;
  return r.label ? `${m.name} · ${r.label}` : m.name;
}
function footItem(icon: string, text: string): HTMLSpanElement {
  const s = document.createElement("span");
  s.innerHTML = icon;
  s.appendChild(document.createTextNode(text));
  return s;
}
function renderFoot(body: HTMLElement): void {
  const f = document.createElement("div");
  f.className = "foot";
  const secs = Math.max(0.1, curElapsed() / 1000);
  const total = usageTurn.pt + usageTurn.ct;
  f.appendChild(footItem(ICON.model, currentModelLabel()));
  if (total) f.appendChild(footItem(ICON.tokens, total.toLocaleString() + " tokens"));
  f.appendChild(footItem(ICON.clock, fmtDur(curElapsed())));
  if (usageTurn.ct) f.appendChild(footItem(ICON.speed, (usageTurn.ct / secs).toFixed(2) + " t/s"));
  f.appendChild(footItem(ICON.steps, stepsCount + " " + t("statSteps")));
  body.appendChild(f);
}
function finishTurn(reply: string): void {
  if (!curTurn) startTurn();
  closeThink();
  clearInterval(turnTimer);
  resumeTurnClock();
  const status = curTurn!.querySelector(".ts-status") as HTMLElement;
  status.dataset.langKey = "turnDone";
  status.textContent = t("turnDone");
  (curTurn!.querySelector(".ts-time") as HTMLElement).textContent = t("elapsed") + " " + fmtDur(curElapsed());
  ensureAnswer();
  const text = answerText || reply || t("noTextOutput");
  curAnswer!.innerHTML = renderMarkdown(text);
  appendTurnArtifacts(curTurn!, pendingTurnArtifacts);
  renderFoot(curTurn!.querySelector(".turn-body") as HTMLElement);
  const done = curTurn!;
  foldActs(done);
  curTurn = null;
  curAnswer = null;
  answerText = "";
  pendingTurnArtifacts = [];
  scrollEnd();
}

/**
 * 过程折叠：一段回答与下一段回答之间的「思考 + 工具调用」全部收进一行摘要。
 * 形状：AI 正文 → [思考了 3 次 · 调用了 5 次工具  ⌄] → AI 正文
 * 默认收起，点一次展开完整记录（展开状态记在 DOM 上，不写 localStorage：重新生成时会重排）。
 * 流式过程中不折叠（否则正看的工具卡片会突然消失），回合结束与历史回放时统一折叠。
 */
function foldActs(turn: HTMLElement | null): void {
  if (!turn) return;
  const body = turn.querySelector(".turn-body") as HTMLElement | null;
  if (!body) return;
  const kids = Array.from(body.children) as HTMLElement[];
  let group: HTMLElement[] = [];
  const flushGroup = (): void => {
    if (!group.length) return;
    const think = group.filter((x) => x.classList.contains("think")).length;
    const tools = group.length - think;
    const failed = group.filter((x) => x.classList.contains("has-error")).length;
    const parts: string[] = [];
    if (think) parts.push(t("procThink", { n: String(think) }));
    if (tools) parts.push(t("procTools", { n: String(tools) }));
    if (failed) parts.push(t("procFailed", { n: String(failed) }));
    const box = document.createElement("div");
    box.className = "proc";
    box.innerHTML = '<div class="proc-head"><span class="proc-sum"></span><span class="sp"></span><span class="proc-chev">›</span></div><div class="proc-body"></div>';
    (box.querySelector(".proc-sum") as HTMLElement).textContent = parts.join(" · ");
    const inner = box.querySelector(".proc-body") as HTMLElement;
    group[0].parentElement!.insertBefore(box, group[0]);
    group.forEach((el) => inner.appendChild(el));
    group = [];
  };
  kids.forEach((el) => {
    if (el.classList.contains("act")) group.push(el);
    else flushGroup();
  });
  flushGroup();
  body.querySelectorAll<HTMLElement>(".proc-head").forEach((h) => {
    if (h.dataset.bound) return;
    h.dataset.bound = "1";
    h.addEventListener("click", () => h.parentElement!.classList.toggle("open"));
  });
}

/* ---------- 产物与变更：回合卡片 + 右侧栏 + 多格式预览 ---------- */
const IMG_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".avif"];
function fmtSize(n: number): string {
  const size = Number(n || 0);
  return size < 1024 ? size + " B" : size < 1048576 ? (size / 1024).toFixed(1) + " KB" : (size / 1048576).toFixed(1) + " MB";
}
function localFileUrl(file: string): string {
  const normalized = String(file || "").replace(/\\/g, "/");
  return "file:///" + normalized.split("/").map((part, i) => i === 0 ? part : encodeURIComponent(part)).join("/");
}
function artifactPathLabel(p: string): string {
  const root = String(cfg.workdir || "").replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = String(p || "").replace(/\\/g, "/");
  return root && normalized.toLowerCase().startsWith(root.toLowerCase() + "/") ? normalized.slice(root.length + 1) : normalized;
}
function mergeArtifact(list: ArtifactRecord[], record: ArtifactRecord): ArtifactRecord[] {
  const idx = list.findIndex((x) => x.turnIndex === record.turnIndex && x.path === record.path);
  if (idx < 0) return [...list, record];
  const next = list.slice();
  next[idx] = {
    ...next[idx], ...record,
    added: record.added ?? next[idx].added,
    removed: record.removed ?? next[idx].removed,
    mode: record.mode ?? next[idx].mode,
    createdAt: next[idx].createdAt || record.createdAt,
  };
  return next;
}
function normalizeArtifact(ev: any): ArtifactRecord {
  if (ev?.artifact) return { ...ev.artifact } as ArtifactRecord;
  const p = String(ev?.path || "");
  return {
    id: String(ev?.id || `${ev?.turnIndex ?? currentTurnIndex}:${p}`),
    turnIndex: Number(ev?.turnIndex ?? currentTurnIndex),
    kind: ev?.kind === "change" ? "change" : "artifact",
    path: p,
    name: String(ev?.name || p.split(/[\\/]/).pop() || p),
    ext: String(ev?.ext || ""),
    size: Number(ev?.size || 0),
    added: ev?.added === undefined ? undefined : Number(ev.added),
    removed: ev?.removed === undefined ? undefined : Number(ev.removed),
    mode: ev?.mode === "write" || ev?.mode === "replace" ? ev.mode : undefined,
    source: String(ev?.source || "tool"),
    createdAt: Number(ev?.createdAt || Date.now()),
  };
}
function artifactCard(record: ArtifactRecord, compact = false): HTMLElement {
  const card = document.createElement("div");
  card.className = "artifact-card" + (compact ? " compact" : "");
  card.tabIndex = 0;
  card.title = record.path;

  const thumb = document.createElement("div");
  thumb.className = "artifact-thumb";
  if (IMG_EXT.includes(String(record.ext || "").toLowerCase())) {
    const img = document.createElement("img");
    img.src = localFileUrl(record.path);
    img.alt = record.name;
    img.onerror = () => { thumb.innerHTML = ICON.image; };
    thumb.appendChild(img);
  } else {
    // 按系统文件关联显示真实图标；请求失败时回退到内置图标
    thumb.innerHTML = record.kind === "change" ? ICON.write : ICON.artifact;
    void api.invoke("fileIcon", record.path).then((r: any) => {
      if (!r?.ok || !r.url) return;
      const img = document.createElement("img");
      img.src = r.url;
      img.alt = "";
      thumb.replaceChildren(img);
    }).catch(() => { /* 保留内置图标 */ });
  }

  const info = document.createElement("div");
  info.className = "artifact-info";
  const name = document.createElement("b");
  name.textContent = record.name;
  const path = document.createElement("small");
  path.textContent = artifactPathLabel(record.path);
  const meta = document.createElement("div");
  meta.className = "artifact-meta";
  const kind = document.createElement("span");
  kind.className = "artifact-kind " + record.kind;
  kind.textContent = record.kind === "change" ? t("artifactChange") : t("artifactProduct");
  const size = document.createElement("span");
  size.textContent = fmtSize(record.size);
  meta.append(kind, size);
  info.append(name, path, meta);
  if (record.added !== undefined || record.removed !== undefined) {
    // 增减单独占一行：侧栏窄卡片里 meta 横向挤不下时会把 +96 / -0 拆散串行
    const diffRow = document.createElement("div");
    diffRow.className = "artifact-diff-row";
    const add = document.createElement("b");
    add.className = "diff-add";
    add.textContent = "+" + (record.added || 0);
    const sep = document.createElement("i");
    sep.textContent = " / ";
    const del = document.createElement("b");
    del.className = "diff-del";
    del.textContent = "-" + (record.removed || 0);
    diffRow.append(add, sep, del);
    info.appendChild(diffRow);
  }

  const action = document.createElement("button");
  action.className = "artifact-open";
  action.textContent = t("preview");
  action.addEventListener("click", (e) => { e.stopPropagation(); void openArtifactPreview(record); });
  card.append(thumb, info, action);
  card.addEventListener("click", () => void openArtifactPreview(record));
  card.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void openArtifactPreview(record); }
  });
  return card;
}
function renderArtifactSidebar(): void {
  const box = $("artifactList");
  if (!box) return;
  box.innerHTML = "";
  const list = sessionArtifacts.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  $("artifactCnt").textContent = String(list.length);
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "artifact-empty";
    empty.textContent = t("artifactEmpty");
    box.appendChild(empty);
    return;
  }
  list.forEach((record) => box.appendChild(artifactCard(record, true)));
  // 超出显示范围才显示「展开全部」
  requestAnimationFrame(() => {
    const more = $("artifactMore") as HTMLButtonElement | null;
    if (more) more.hidden = list.length < 4 && box.scrollHeight <= box.clientHeight + 4;
  });
}
function appendTurnArtifacts(turn: HTMLElement, records: ArtifactRecord[]): void {
  const box = turn.querySelector(".turn-artifacts") as HTMLElement | null;
  if (!box) return;
  box.innerHTML = "";
  const turnIndex = Number(turn.dataset.turnIndex ?? -1);
  const list = records.filter((x) => x.turnIndex === turnIndex);
  if (!list.length) { box.remove(); return; }
  const head = document.createElement("div");
  head.className = "artifact-section-head";
  head.innerHTML = `<span>${t("artifactSection")}</span><span class="cnt">${list.length}</span>`;
  const grid = document.createElement("div");
  grid.className = "artifact-grid";
  list.forEach((record) => grid.appendChild(artifactCard(record)));
  box.append(head, grid);
}
function registerArtifact(ev: any): void {
  const record = normalizeArtifact(ev);
  if (!record.path) return;
  sessionArtifacts = mergeArtifact(sessionArtifacts, record);
  if (record.turnIndex === currentTurnIndex) {
    pendingTurnArtifacts = mergeArtifact(pendingTurnArtifacts, record);
  }
  renderArtifactSidebar();
}

/* ---------- 后台任务面板 ---------- */
let bgTasks: any[] = [];
const SVG_TERM = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 9l3.5 3L7 15M12.5 15H17"/></svg>';
function updateBgTask(task: any): void {
  if (!task?.id) return;
  const i = bgTasks.findIndex((x) => x.id === task.id);
  if (i >= 0) bgTasks[i] = { ...bgTasks[i], ...task };
  else bgTasks.unshift(task);
  bgTasks.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  renderBgPanel();
}
function bgStatusText(s: string): string {
  return s === "running" ? "执行中" : s === "done" ? "完成" : s === "timeout" ? "已终止" : "失败";
}
function renderBgPanel(): void {
  const list = $("bgList");
  if (!list) return;
  const running = bgTasks.filter((x) => x.status === "running").length;
  $("bgCnt").textContent = bgTasks.length ? (running ? `${running} 个执行中 · ${bgTasks.length}` : String(bgTasks.length)) : "";
  $("bgEmpty").hidden = bgTasks.length > 0;
  list.innerHTML = "";
  bgTasks.slice(0, 6).forEach((task) => {
    const row = document.createElement("div");
    row.className = "bg-row" + (task.status === "running" ? " running" : task.status === "failed" ? " failed" : "");
    row.title = task.command;
    row.innerHTML = `<span class="bg-ic">${SVG_TERM}</span><span class="bg-cmd"></span>` +
      `<span class="bg-st ${task.status}">${bgStatusText(task.status)}</span>`;
    (row.querySelector(".bg-cmd") as HTMLElement).textContent = task.command;
    row.addEventListener("click", () => void openBgOutput(task.id));
    list.appendChild(row);
  });
  const more = $("bgMore") as HTMLButtonElement;
  more.hidden = bgTasks.length <= 6;
  more.onclick = () => openBgListModal();
}
async function openBgOutput(id: string): Promise<void> {
  try {
    const r = await api.invoke("bgTaskOutput", id);
    const task = r?.task || {};
    openBgModal(
      task.command || id,
      (r?.output || "(暂无输出)").trim() + (task.status === "running" ? "\n\n[任务仍在执行中，输出会持续增长；结束后系统会自动通知 Agent 继续]" : ""),
      task,
    );
  } catch { /* 忽略 */ }
}
function openBgModal(cmd: string, output: string, task: any): void {
  // 复用通用遮罩样式，动态创建轻量弹窗；不阻塞其它操作
  document.getElementById("bgOutMask")?.remove();
  const mask = document.createElement("div");
  mask.className = "mask show";
  mask.id = "bgOutMask";
  mask.innerHTML =
    '<div class="modal" style="width:min(760px,92vw)">' +
    '<div style="display:flex;align-items:center;gap:10px;margin-bottom:4px">' +
    '<span class="bg-st ' + (task.status || "running") + '">' + bgStatusText(task.status || "running") + '</span>' +
    '<h3 style="margin:0;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono);font-size:13px"></h3>' +
    '<div style="display:flex;gap:8px">' +
    (task.status === "running" ? '<button class="hbtn sm" id="bgKillBtn">终止任务</button>' : "") +
    '<button class="hbtn sm ghost" id="bgCopyBtn">复制输出</button>' +
    '<button class="hbtn sm ghost" id="bgCloseBtn">关闭</button></div></div>' +
    '<div class="bg-out"></div></div>';
  (mask.querySelector("h3") as HTMLElement).textContent = cmd;
  (mask.querySelector(".bg-out") as HTMLElement).textContent = output;
  mask.addEventListener("click", (e) => { if (e.target === mask) mask.remove(); });
  document.body.appendChild(mask);
  const close = () => mask.remove();
  mask.querySelector("#bgCloseBtn")?.addEventListener("click", close);
  mask.querySelector("#bgCopyBtn")?.addEventListener("click", () => {
    void navigator.clipboard.writeText(output).catch(() => { /* 忽略 */ });
  });
  mask.querySelector("#bgKillBtn")?.addEventListener("click", async () => {
    await api.invoke("bgTaskKill", task.id);
    close();
  });
}

/* ---------- 「展开全部」弹窗：三个面板共用的通用列表弹窗 ---------- */
function openListModal(title: string, fill: (body: HTMLElement) => void): void {
  document.getElementById("sideMoreMask")?.remove();
  const mask = document.createElement("div");
  mask.className = "mask show";
  mask.id = "sideMoreMask";
  mask.innerHTML =
    '<div class="modal" style="width:min(640px,92vw)">' +
    '<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px">' +
    '<h3 style="margin:0;flex:1"></h3>' +
    '<button class="hbtn sm ghost" id="smCloseBtn">关闭</button></div>' +
    '<div class="sm-body" style="max-height:62vh;overflow-y:auto"></div></div>';
  (mask.querySelector("h3") as HTMLElement).textContent = title;
  fill(mask.querySelector(".sm-body") as HTMLElement);
  mask.addEventListener("click", (e) => { if (e.target === mask) mask.remove(); });
  mask.querySelector("#smCloseBtn")?.addEventListener("click", () => mask.remove());
  document.body.appendChild(mask);
}
function openTodoModal(): void {
  openListModal(t("taskList") + `（${lastTasks.length}）`, (body) => {
    if (!lastTasks.length) {
      const d = document.createElement("div");
      d.className = "bg-empty";
      d.textContent = t("taskEmpty");
      body.appendChild(d);
      return;
    }
    lastTasks.forEach((x: any) => {
      const d = document.createElement("div");
      d.className = "todo " + x.status;
      d.style.fontSize = "13.5px";
      d.innerHTML = `<span class="box">${x.status === "done" ? '<i class="ck"></i>' : x.status === "doing" ? "<i></i>" : ""}</span><span class="txt"></span>`;
      (d.querySelector(".txt") as HTMLElement).textContent = x.title;
      body.appendChild(d);
    });
  });
}
function openArtifactModal(): void {
  openListModal(t("artifactSection") + `（${sessionArtifacts.length}）`, (body) => {
    const list = sessionArtifacts.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!list.length) {
      const d = document.createElement("div");
      d.className = "bg-empty";
      d.textContent = t("artifactEmpty");
      body.appendChild(d);
      return;
    }
    list.forEach((record) => body.appendChild(artifactCard(record, true)));
  });
}
function openBgListModal(): void {
  openListModal("后台任务" + `（${bgTasks.length}）`, (body) => {
    if (!bgTasks.length) {
      const d = document.createElement("div");
      d.className = "bg-empty";
      d.textContent = "暂无后台任务；让 AI 用 pwsh 后台模式跑长命令，这里会实时显示进度";
      body.appendChild(d);
      return;
    }
    bgTasks.forEach((task) => {
      const row = document.createElement("div");
      row.className = "bg-row" + (task.status === "running" ? " running" : task.status === "failed" ? " failed" : "");
      row.title = task.command;
      row.innerHTML = `<span class="bg-ic">${SVG_TERM}</span><span class="bg-cmd"></span>` +
        `<span class="bg-st ${task.status}">${bgStatusText(task.status)}</span>`;
      (row.querySelector(".bg-cmd") as HTMLElement).textContent = task.command;
      row.addEventListener("click", () => { document.getElementById("sideMoreMask")?.remove(); void openBgOutput(task.id); });
      body.appendChild(row);
    });
  });
}

function sandboxPreview(html: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.className = "artifact-frame";
  frame.setAttribute("sandbox", "");
  const csp = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:;";
  frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><style>
    html,body{margin:0;padding:18px;background:#fff;color:#26312c;font:13px/1.6 'Segoe UI','Microsoft YaHei',sans-serif}
    h1,h2,h3{margin:8px 0 10px} table{border-collapse:collapse;width:100%;font-size:12px}
    th,td{border:1px solid #dfe7e2;padding:6px 8px;text-align:left;vertical-align:top} th{background:#f1f7f4}
    pre{white-space:pre-wrap;word-break:break-word;background:#f6f8f7;padding:10px;border-radius:8px}
    img{max-width:100%;height:auto}.slide{page-break-after:always;border-bottom:1px solid #dfe7e2;padding:10px 0}
  </style></head><body>${html}</body></html>`;
  return frame;
}
async function openArtifactPreview(record: ArtifactRecord): Promise<void> {
  previewingArtifact = record;
  const mask = $("artifactMask");
  mask.classList.add("show");
  $("artifactPreviewTitle").textContent = record.name;
  $("artifactPreviewMeta").textContent = `${artifactPathLabel(record.path)} · ${fmtSize(record.size)} · ${record.kind === "change" ? t("artifactChange") : t("artifactProduct")}`;
  const body = $("artifactPreviewBody");
  body.innerHTML = `<div class="preview-loading">${t("previewLoading")}</div>`;
  try {
    const result = await api.invoke("previewArtifact", record.path);
    body.innerHTML = "";
    if (!result?.ok) {
      const err = document.createElement("div");
      err.className = "preview-error";
      err.textContent = result?.error || t("previewFailed");
      body.appendChild(err);
      return;
    }
    const kind = String(result.kind || "text");
    if (kind === "image") {
      const img = document.createElement("img");
      img.className = "preview-image";
      img.src = String(result.dataUrl || "");
      img.alt = record.name;
      body.appendChild(img);
    } else if (kind === "pdf") {
      const frame = document.createElement("iframe");
      frame.className = "artifact-frame pdf";
      frame.src = String(result.dataUrl || "");
      body.appendChild(frame);
    } else if (kind === "media") {
      const media = document.createElement(String(result.mime || "").startsWith("audio/") ? "audio" : "video");
      media.className = "preview-media";
      media.controls = true;
      media.src = String(result.dataUrl || "");
      body.appendChild(media);
    } else if (kind === "code") {
      const pre = document.createElement("pre");
      pre.className = "artifact-code";
      const code = document.createElement("code");
      if (result.html) code.innerHTML = String(result.html);
      else code.innerHTML = highlightCode(String(result.text || ""));
      pre.appendChild(code);
      body.appendChild(pre);
    } else if (kind === "markdown") {
      const md = document.createElement("div");
      md.className = "artifact-markdown answer";
      md.innerHTML = renderMarkdown(String(result.text || ""));
      body.appendChild(md);
    } else if (kind === "html" || kind === "table" || kind === "slides" || kind === "archive") {
      body.appendChild(sandboxPreview(String(result.html || result.text || "")));
    } else {
      const pre = document.createElement("pre");
      pre.className = "artifact-code plain";
      pre.textContent = String(result.text || t("noTextOutput"));
      body.appendChild(pre);
    }
    if (result.truncated) {
      const note = document.createElement("div");
      note.className = "preview-note";
      note.textContent = t("previewTruncated");
      body.appendChild(note);
    }
  } catch (e: any) {
    body.innerHTML = "";
    const err = document.createElement("div");
    err.className = "preview-error";
    err.textContent = e?.message || String(e);
    body.appendChild(err);
  }
}
$("btnArtifactClose")?.addEventListener("click", () => $("artifactMask").classList.remove("show"));
$("artifactMask")?.addEventListener("click", (e) => {
  if (e.target === $("artifactMask")) $("artifactMask").classList.remove("show");
});
$("btnArtifactOpen")?.addEventListener("click", () => {
  if (previewingArtifact) void api.invoke("openPath", previewingArtifact.path);
});

/* ---------- 历史回放 ---------- */
function renderHistory(hist: any[]): void {
  clearInterval(turnTimer);
  curTurn = null; curAnswer = null; curThinkAct = null; answerText = ""; pendingToolActs = [];
  chat.innerHTML = emptyHtml();
  let turn: HTMLDivElement | null = null;
  let historyTurnIndex = -1;
  const pending: HTMLDivElement[] = [];
  const ensureTurn = (): HTMLDivElement => {
    if (!turn) { turn = makeTurn(true, historyTurnIndex); curTurn = turn; chat.appendChild(turn); }
    return turn;
  };
  const flush = (): void => {
    if (!turn) return;
    const body = turn.querySelector(".turn-body") as HTMLElement;
    appendTurnArtifacts(turn, sessionArtifacts);
    const steps = body.querySelectorAll(".act").length;
    const used = usageByTurn[String(historyTurnIndex)];
    const ms = Number(elapsedByTurn[String(historyTurnIndex)] || 0);
    if (steps || ms || (used && (used.prompt_tokens || used.completion_tokens))) {
      const f = document.createElement("div");
      f.className = "foot";
      if (used && (used.prompt_tokens || used.completion_tokens)) {
        f.appendChild(footItem(ICON.tokens, (Number(used.prompt_tokens || 0) + Number(used.completion_tokens || 0)).toLocaleString() + " tokens"));
      }
      if (ms) f.appendChild(footItem(ICON.clock, fmtDur(ms)));
      if (ms && Number(used?.completion_tokens || 0)) {
        f.appendChild(footItem(ICON.speed, (Number(used.completion_tokens) / Math.max(0.1, ms / 1000)).toFixed(2) + " t/s"));
      }
      if (steps) f.appendChild(footItem(ICON.steps, steps + " " + t("statSteps")));
      body.appendChild(f);
    }
    // 历史回放同样折叠：每次打开会话都和刚跑完时一个样子
    foldActs(turn);
    turn = null; curTurn = null;
  };
  // 回合归属：所有消息（含工具结果）都带 turnIndex。切回合前先按旧号收尾，
  // 否则上一轮的 token / 耗时会记到下一轮，工具结果也会脱离原回合。
  const syncTurn = (idx: any): void => {
    if (typeof idx !== "number") { ensureTurn(); return; }
    if (turn && Number(turn.dataset.turnIndex) !== idx) flush();
    historyTurnIndex = idx;
    ensureTurn();
  };
  hist.forEach((m) => {
    // 系统内部注入的催促提醒：不显示成用户发言，也不拆回合（兼容旧数据里没有 hidden 标记的）
    if (m.hidden || (m.role === "user" && String(m.content || "").startsWith("【系统提醒】"))) {
      if (typeof m.turnIndex === "number") historyTurnIndex = m.turnIndex;
      return;
    }
    // JSON 协议模式下工具返回以 user 角色写给模型，重启回放必须还原成工具动作行。
    // 否则会被当成用户发言：拆出新的「已完成」块 + "[工具 xxx 返回]" 假气泡。
    if (m.role === "user" && m.toolResult) {
      syncTurn(m.turnIndex);
      let targs: any = {};
      try { targs = JSON.parse(String(m.toolArgs || "{}")); } catch { /* 忽略 */ }
      const tmeta = actMeta(String(m.toolName || "tool"), targs);
      const td = addAct(tmeta.icon, tmeta.labelKey, tmeta.target, false);
      setActArgs(td, targs);
      fillAct(td, true, String(m.content || ""), false);
      return;
    }
    if (m.role === "user") {
      flush();
      // 后台任务完成的系统通知：回放时同样显示为系统行，不伪装成用户发言
      if (String(m.content || "").startsWith("[后台任务完成]")) {
        if (typeof m.turnIndex === "number") historyTurnIndex = m.turnIndex;
        const d = document.createElement("div");
        d.className = "sysline";
        d.textContent = "后台任务完成，Agent 已自动继续";
        d.title = String(m.content || "");
        d.style.cursor = "default";
        chat.appendChild(d);
        return;
      }
      // 压缩摘要只是背景资料，不再当成一条用户消息展示，避免被误认为 AI 在说“用户想要…”
      if (String(m.content || "").startsWith("[历史对话摘要")) {
        if (typeof m.turnIndex === "number") historyTurnIndex = m.turnIndex;
        const d = document.createElement("div");
        d.className = "model-split compact-split done";
        d.title = String(m.content || "").slice(0, 500);
        d.innerHTML = '<span class="ms-info"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></span>';
        const s = document.createElement("span");
        s.className = "cs-text";
        s.textContent = t("contextSummaryNotice");
        d.appendChild(s);
        chat.appendChild(d);
        return;
      }
      if (typeof m.turnIndex === "number") historyTurnIndex = m.turnIndex;
      else historyTurnIndex++;
      turn = makeTurn(true, historyTurnIndex);
      curTurn = turn;
      chat.appendChild(turn);
      addUser(m.content, m.attachments);
      // addUser 会追加到 chat 末尾，把 turn 移到它后面
      chat.appendChild(turn);
    } else if (m.role === "assistant") {
      syncTurn(m.turnIndex);
      const replayText = sanitizeReplayText(m.content);
      // 旧版本把模型回声的工具结果整段存成了助手消息：按工具动作行折叠，不再当成正文铺开
      const echo = /^\[工具\s+([^\]\n]+)\s+返回\]/.exec(replayText);
      if (echo) {
        const emeta = actMeta(echo[1], {});
        const ed = addAct(emeta.icon, emeta.labelKey, emeta.target, false);
        fillAct(ed, true, replayText, false);
        return;
      }
      // 思考过程：折叠动作块，重启后也能回看
      if (m.reasoning) {
        const th = addAct(ICON.think, "actThink", "", false);
        th.classList.add("think");
        (th.querySelector(".act-body") as HTMLElement).textContent = String(m.reasoning);
      }
      // 助手消息的正文是在它的工具调用之前说出的：先落一段回答，再放动作行，保持真实先后
      if (replayText) {
        const a = document.createElement("div");
        a.className = "answer";
        a.innerHTML = renderMarkdown(replayText);
        ensureTurn().querySelector(".turn-body")!.appendChild(a);
      }
      (m.tool_calls || []).forEach((tc: any) => {
        let args: any = {};
        try { args = JSON.parse(tc.args || "{}"); } catch { /* 忽略 */ }
        const meta = actMeta(tc.name, args);
        const d = addAct(meta.icon, meta.labelKey, meta.target, false);
        setActArgs(d, args);
        pending.push(d);
      });
    } else if (m.role === "tool") {
      syncTurn(m.turnIndex);
      const d = pending.shift();
      if (d) fillAct(d, true, m.content || "", false);
      else {
        // 历史里动作行缺失（压缩/旧版本数据）时兜底渲染，保证工具结果不丢
        const fb = addAct(ICON.steps, "actArtifact", "", false);
        fillAct(fb, true, String(m.content || ""), false);
      }
    }
  });
  flush();
  (sessionEvents || []).forEach(renderHistoryEvent);
  (sessionSteps || []).forEach(renderHistoryStep);
  scrollEnd();
}
/** 回放时的正文清洗：去掉残留的工具协议标记与裸工具名噪声 */
function sanitizeReplayText(v: any): string {
  return String(v || "")
    .replace(/<tool[_-]?call[^>]*>[\s\S]*?<\/\s*tool[_-]?call\s*>/gi, "")
    .replace(/<\/?\s*tool[_-]?call[^>]*>/gi, "")
    .replace(/```json[ \t]*\r?\n?[ \t]*\[\s*\][ \t]*\r?\n?```/gi, "")
    .replace(/@@TOOL\{[\s\S]*?\}@@/g, "")
    .replace(/\{\s*(?:read|write|edit|apply_patch|glob|grep|pwsh|job_list|job_output|job_kill|todo_write|ask_user_question|web_search|web_fetch|read_image|present|skill|office_edit|ppt_create|ppt_add_slide|doc_create|xlsx_create)\s*\}/g, "")
    // 模型自造的「[系统消息] 请严格使用 JSON…」不是回答，别在回放里当成 AI 说的话
    .split(/\r?\n/)
    .filter((ln) => !/^[\s>*_`#-]*\[\s*系统(消息|提示|提示词)?\s*\]/.test(ln))
    .join("\n")
    .trim();
}
/** 历史恢复：模型切换 / 压缩 / 系统提示 */
function renderHistoryEvent(ev: any): void {
  if (!ev) return;
  const info = '<span class="ms-info"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8.2h.01M12 11.5v4.5"/></svg></span>';
  const check = '<span class="ms-info"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></span>';
  let el: HTMLElement;
  if (ev.kind === "model") {
    el = document.createElement("div");
    el.className = "model-split";
    el.innerHTML = info;
    const txt = document.createElement("span");
    txt.textContent = t("modelChanged", { from: ev.from || "", to: ev.to || "" });
    el.appendChild(txt);
  } else if (ev.kind === "compact") {
    el = document.createElement("div");
    el.className = "model-split compact-split done";
    el.innerHTML = check;
    const txt = document.createElement("span");
    txt.className = "cs-text";
    txt.textContent = t("compactDone");
    el.appendChild(txt);
  } else {
    el = document.createElement("div");
    el.className = "sysline" + (ev.key === "modelFailed" ? " err" : "");
    el.textContent = t(String(ev.key || ""), ev.vars || {});
  }
  const turn = chat.querySelector(`.turn[data-turn-index="${Number(ev.turnIndex)}"]`);
  if (!turn) { chat.appendChild(el); return; }
  if (ev.kind === "sys") turn.insertAdjacentElement("afterend", el);
  else chat.insertBefore(el, turn);
}
/** 历史恢复：提问/确认步骤卡片 */
function renderHistoryStep(st: any): void {
  if (!st) return;
  const card = buildStepCard(st, false);
  const turn = chat.querySelector(`.turn[data-turn-index="${Number(st.turnIndex)}"]`);
  const body = turn ? turn.querySelector(".turn-body") as HTMLElement : null;
  const foot = body ? body.querySelector(".foot") as HTMLElement | null : null;
  if (body && foot) body.insertBefore(card, foot);
  else (body || chat).appendChild(card);
}
function addUser(text: string, atts?: any[]): void {
  hideEmpty();
  // 后台任务完成的系统通知：不伪装成用户发言，用居中系统行显示，正文折叠进悬停提示
  if (typeof text === "string" && text.startsWith("[后台任务完成]")) {
    const d = document.createElement("div");
    d.className = "sysline";
    d.textContent = "后台任务完成，Agent 已自动继续";
    d.title = text;
    d.style.cursor = "default";
    chat.appendChild(d);
    scrollEnd();
    return;
  }
  const d = document.createElement("div");
  d.className = "msg user";
  const b = document.createElement("div");
  b.className = "bubble";
  b.textContent = text;
  if (atts && atts.length) {
    const l = document.createElement("div");
    l.className = "attlist";
    atts.forEach((a) => {
      const s = document.createElement("span");
      s.textContent = (a.image ? "图片 · " : "") + a.name;
      l.appendChild(s);
    });
    b.appendChild(l);
  }
  d.appendChild(b);
  chat.appendChild(d);
  scrollEnd();
}

/* ---------- 任务面板 ---------- */
function renderTasks(tasks: any[]): void {
  lastTasks = tasks || [];
  const box = $("todoList");
  box.innerHTML = "";
  if (!lastTasks.length) {
    box.innerHTML = `<div id="todoEmpty">${t("taskEmpty")}</div>`;
  } else {
    lastTasks.forEach((x: any) => {
      const d = document.createElement("div");
      d.className = "todo " + x.status;
      d.innerHTML = `<span class="box">${x.status === "done" ? '<i class="ck"></i>' : x.status === "doing" ? "<i></i>" : ""}</span><span class="txt"></span>`;
      (d.querySelector(".txt") as HTMLElement).textContent = x.title;
      box.appendChild(d);
    });
  }
  const done = lastTasks.filter((x: any) => x.status === "done").length;
  $("progTxt").textContent = done + "/" + lastTasks.length;
  // 超出显示范围才显示「展开全部」
  requestAnimationFrame(() => {
    const more = $("todoMore") as HTMLButtonElement | null;
    if (more) more.hidden = box.scrollHeight <= box.clientHeight + 4 || !lastTasks.length;
  });
}

/* ---------- 模型选择器 ---------- */
function fillModels(select: HTMLSelectElement, current: { id: string; route: number } | null): void {
  select.innerHTML = "";
  if (!models.length) {
    const o = document.createElement("option");
    o.textContent = t("noModels");
    select.appendChild(o);
    return;
  }
  // 唯一模型列表 = 每个模型一条卡片；但线路全部列出来，用户自己选：
  // 高速线路 + 普通线路都给，只有高速线路对非会员/Lite/过期会员加「锁头 + 不可点」。
  // 会员既能选高速也能选普通。本地下标 i 与服务端真实线路下标一一对应，直接用它回传。
  models.forEach((m: any) => {
    const rs: any[] = (m.routes || []).length ? m.routes : [{}];
    rs.forEach((r: any, i: number) => {
      const realIdx = Number(r.idx ?? i) || 0;
      const fast = !!r.fast;
      const o = document.createElement("option");
      o.value = m.id + "||" + realIdx;
      o.textContent = m.name + " · " + (fast ? "高速线路" : "普通线路") +
        (m.cloud && m.multiplier ? " · ×" + m.multiplier : "");
      // 富渲染元数据：自绘菜单按这些字段画锁头 / 高速胶囊 / 会员专享标签 / 线路名 / 右侧倍率
      o.dataset.mname = m.name;
      o.dataset.icon = String(m.icon || "");
      o.dataset.line = fast ? "高速线路" : "普通线路";
      if (fast) o.dataset.fast = "1";
      if (m.cloud && m.multiplier) o.dataset.mul = String(m.multiplier);
      // 只有高速线路因非会员而锁定；普通线路永远可选。服务端另有 403 纵深校验。
      if (r.locked || (fast && !(cloud as any)?.fastUnlocked && m.cloud)) {
        o.disabled = true;
        o.dataset.locked = "1";
      }
      select.appendChild(o);
    });
  });
  if (current) {
    const v = current.id + "||" + current.route;
    if ([...select.options].some((o) => o.value === v)) select.value = v;
  }
}
function syncModelSelectors(current: { id: string; route: number } | null): void {
  modelSels.forEach((sel) => fillModels(sel, current));
  syncFastButtons();
}

/* ---------- 高速通道：会员状态变化后重建模型列表（服务端决定线路，客户端只管锁定） ---------- */
/** 会员开通/过期后：重新拉取云端模型清单，让服务端按新会员态下发对应线路 */
function refreshModelLocks(): void {
  const cur = modelSels[0]?.value || "";
  const keep = cur ? { id: cur.split("||")[0], route: Number(cur.split("||")[1]) || 0 } : null;
  modelSels.forEach((sel) => fillModels(sel, keep));
  // 解锁/锁定态变化后，若原选中项被锁掉，回退到第一个可选模型
  const sel = modelSels[0];
  if (sel && sel.selectedOptions[0]?.disabled) {
    const opts = Array.from(sel.options);
    const curId = keep?.id;
    // 会员过期：优先回退到「同模型的普通线路」，不把用户甩到别的模型
    const sameModel = opts.find((o) => !o.disabled && o.value.split("||")[0] === curId);
    const first = sameModel || opts.find((o) => !o.disabled && o.value && o.textContent !== t("noModels"));
    if (first) {
      sel.value = first.value;
      currentRoute = { id: first.value.split("||")[0], route: Number(first.value.split("||")[1]) || 0 };
      modelSels.forEach((s) => { if (s !== sel) s.value = first.value; });
      void api.invoke("setModel", currentRoute.id, currentRoute.route);
    }
  }
}
/** 兼容原有事件钩子：只做锁定同步，不再有闪电按钮 */
function syncFastButtons(): void { refreshModelLocks(); }

/* ---------- 静默兜底：运行中长时间没有任何事件，必须给用户明确反馈（可手动停止） ---------- */
setInterval(() => {
  if (!running || !curTurn || slowNoticeShown) return;
  if (Date.now() - lastEvtAt < 90000) return;
  slowNoticeShown = true;
  addSys(t("modelSlowNotice"));
}, 5000);

/* ---------- 事件 ---------- */
window.agent.onEvent((e: any) => {
  lastEvtAt = Date.now();
  // 后台会话事件：只维护运行角标与会话列表，不全量渲染（当前界面属于另一个会话）
  if (e && e.sid && e.active === false) {
    switch (e.type) {
      case "run_start":
      case "run_done":
      case "run_error":
        if (e.agentSession) {
          if (e.type === "run_start") bgRunning.add(String(e.agentSession));
          else bgRunning.delete(String(e.agentSession));
          renderTabs();
        }
        break;
      case "session_changed":
        sessions = e.sessions || sessions;
        renderSessions();
        renderTabs();
        break;
    }
    return;
  }
  switch (e.type) {
    case "session_changed":
      // 刚完成会话切换（含切回在跑的会话）：全量应用目标会话状态
      if (pendingSwitch) {
        pendingSwitch = false;
        setRunning(!!e.running);
        applySessionState(e);
        // 运行中切回：接着主进程真正在跑的回合号继续，避免新回合号错位/被折叠状态串到别的回合
        if (typeof e.activeTurnIndex === "number" && e.activeTurnIndex >= 0) currentTurnIndex = e.activeTurnIndex;
        if (running) startTurn(); // 目标会话任务在跑：重建活动回合接住后续流式事件
        if (currentSessionId) bgRunning.delete(currentSessionId);
        renderTabs();
        break;
      }
      setRunning(!!e.running);
      // 运行中 Agent 会自动生成标题；此时只刷新会话列表，不重绘对话时间线
      if (running) {
        // 草稿会话发出第一条消息后才真正落盘：这里同步真实会话 id，否则侧栏/标签不高亮、后台角标也会对不上
        if (e.sessionId && e.sessionId !== currentSessionId) {
          const was = currentSessionId;
          currentSessionId = String(e.sessionId);
          // 草稿期间运行角标记在 "" 上，落盘后迁移到真实会话 id，否则标签一直转圈/残留
          if (bgRunning.delete(was)) bgRunning.add(currentSessionId);
          ensureTab(currentSessionId);
          saveTabs();
        }
        sessions = e.sessions || [];
        renderSessions();
        renderTabs();
      } else applySessionState(e);
      break;
    case "run_start":
      setRunning(true);
      // 草稿会话此时还没有真实 id（""），落盘后由 session_changed 迁移角标
      bgRunning.add(currentSessionId);
      currentTurnIndex = Number(e.turnIndex ?? currentTurnIndex);
      // 后台任务完成后的「系统续跑」不是用户发言：显示成系统行（与历史回放保持一致）
      if (String(e.user || "").startsWith("[后台任务完成]")) {
        const bd = document.createElement("div");
        bd.className = "sysline";
        bd.textContent = "后台任务完成，Agent 已自动继续";
        bd.title = String(e.user || "");
        chat.appendChild(bd);
      } else {
        addUser(e.user, e.attachments);
      }
      // 防重放：同一回合已在跑就不重置计时（否则秒表会跳回/错乱）
      if (!(curTurn && running && String(currentTurnIndex) === curTurn.dataset.turnIndex)) startTurn();
      if (e.tasks) renderTasks(e.tasks);
      break;
    case "delta": appendAnswer(e.text); break;
    // 一步结束：用主进程给的权威正文校正这一步的显示，并解除「协议块截断」状态。
    // 之前 suppressStream 一旦因为正文里的 ```json 调用块置位就再不复位，之后每一步的文字都被丢掉，
    // 界面上只剩工具卡片、回答停在半句话 —— 对话看起来就像被截断了。
    case "step_end": {
      // 只用权威正文覆盖「已经有内容的这一段」：纯工具步骤不能凭空造一个空 answer 块，
      // 否则 DOM 里会夹进空段，回答与动作的交错顺序就乱了（折叠也会多出空组）。
      if (typeof e.text === "string") {
        const txt = e.text.trim();
        if (txt) {
          if (!curTurn) startTurn();
          ensureAnswer();
          answerText = e.text;
          renderPending = false;
          if (curAnswer) curAnswer.innerHTML = renderMarkdown(e.text);
        } else if (curAnswer) {
          answerText = "";
          renderPending = false;
          curAnswer.innerHTML = "";
        }
      }
      suppressStream = false;
      break;
    }
    // 失败的模型尝试被丢弃：重试前清空当前回答与思考块，避免两段内容拼在一起
    case "answer_reset":
      answerText = "";
      suppressStream = false;
      renderPending = false;
      if (curAnswer) curAnswer.innerHTML = "";
      closeThink();
      break;
    case "think": thinkAppend(e.text); break;
    case "tool_start": {
      closeThink();
      // ask_user_question 在对话里用专门的提问步骤卡片展示，不再显示成普通工具动作行
      if (e.name === "ask_user_question") {
        pendingToolActs.push(null as any);
        break;
      }
      let args: any = {};
      try { args = JSON.parse(JSON.stringify(e.args || {})); } catch { /* 忽略 */ }
      const meta = actMeta(e.name, args);
      const d = addAct(meta.icon, meta.labelKey, meta.target, true);
      setActArgs(d, args);
      pendingToolActs.push(d);
      stepsCount++;
      break;
    }
    case "tool_result": fillAct(pendingToolActs.shift() || null, e.ok, e.preview, true, e.meta); break;
    case "workdir_changed":
      // 切换会话自动切目录：同步左侧目录标签与设置页输入框
      cfg.workdir = String(e.workdir || "");
      updateWorkdirLabel();
      break;
    case "artifact": registerArtifact(e); break;
    case "task_update": renderTasks(e.tasks); break;
    case "usage":
      usageTurn.pt += e.pt || 0;
      usageTurn.ct += e.ct || 0;
      break;
    case "status":
      // 慢模型提示里的秒数取当前设置，别写死 60
      if (e.key === "slowModel") addSys(t(e.key, { sec: String(cfg.idleTimeoutSec || 180) }));
      else addSys(e.key ? t(e.key, e.vars) : e.text);
      break;
    case "context_update": paintContext(e.context); break;
    case "compact_start": compactSplit(false); break;
    case "compact_skip":
      // 没有真正压缩：撤掉「正在压缩上下文…」，不要留下「已压缩」的假提示
      compactSplitCancel();
      break;
    case "compacted":
      // applied === false 是旧版主进程的「空压缩」回报：一并忽略
      if (e.applied === false) { compactSplitCancel(); break; }
      compactSplit(true);
      if (e.context) paintContext(e.context);
      break;
    case "models_updated":
      void refreshState();
      if (!$("modelView").classList.contains("show")) addSys(t("modelsUpdated"));
      break;
    case "memory_update": addSys(t("memoryUpdated")); break;
    case "skills_updated":
      if ($("skillsView").classList.contains("show")) void renderSkillsPage();
      void refreshState();
      break;
    case "daily_memory_updated": break;
    case "model_changed": addModelSplit(e.from, e.to); break;
    case "queue_update":
      queueTexts = Array.isArray(e.queue) ? e.queue : [];
      renderQueue();
      break;
    case "interject": addInterject(String(e.text || "")); break;
    case "bg_task": updateBgTask(e.task); break;
    case "ask_request":
      pauseTurnClock();
      openAskRequest(e);
      appendStepCard({ id: e.id, kind: "ask", title: t("askPanelTitle"), question: e.question, options: e.options || [], multiple: !!e.multiple, status: "pending", turnIndex: e.turnIndex }, false);
      break;
    case "confirm_request":
      pauseTurnClock();
      openConfirmRequest(e);
      appendStepCard({ id: e.id, kind: "confirm", title: e.title, question: e.detail, options: [], status: "pending", turnIndex: e.turnIndex }, false);
      break;
    case "step_update":
      // 用户已回答：恢复任务计时（提问/确认等待期间不计入用时）
      if (e.step && e.step.status !== "pending") resumeTurnClock();
      if (askState && askState.id === e.step?.id && e.step?.status !== "pending") closeAskPanel();
      updateStepCard(e.step);
      break;
    case "cache_pruned":
      sessions = Array.isArray(e.sessions) ? e.sessions : sessions;
      openTabs = openTabs.filter((id) => sessions.some((s: any) => s.id === id));
      renderSessions();
      renderTabs();
      if (!running) addSys(t("cachePruned", { n: (e.removed || []).length }));
      break;
    case "run_done": {
      closeAskPanel();
      bgRunning.delete(currentSessionId);
      (e.artifacts || []).forEach((record: any) => registerArtifact(record));
      const reply = e.replyKey ? t(e.replyKey, e.replyVars) : e.reply;
      // 已有正文时保留正文，把「停止/失败/截断/未完成」的收尾提示单独补一行，
      // 否则失败原因会被半截回答吞掉，用户以为任务正常完成了
      const hadText = !!answerText.trim();
      finishTurn(hadText ? "" : (reply || ""));
      // 只有「系统收尾提示」（停止/失败/截断/未完成）才额外补一行；正常回复就是正文本身，不重复
      if (hadText && e.replyKey && reply) addSys(reply, e.replyKey === "modelFailed" || e.replyKey === "stalled");
      setRunning(false);
      void refreshContext();
      break;
    }
    case "run_error": closeAskPanel(); finishTurn(e.msg || ""); setRunning(false); break;
    case "cloud_account":
      cloud = e.account || cloud;
      renderCloudPill();
      syncFastButtons();
      if ($("userMenu").classList.contains("show") && cloud.loggedIn) renderCloudPanel();
      break;
    case "oobe_done":
      cloud = e.account || cloud;
      setOobe(false);
      void refreshState();
      break;
    case "oobe_required":
      cloud = e.account || { loggedIn: false };
      setOobe(true, t("cloudAuthLost"));
      break;
    case "cloud_auth_lost":
      cloud = { loggedIn: false };
      renderCloudPill();
      syncFastButtons();
      addSys(t("cloudAuthLost"), true);
      setOobe(true, t("cloudAuthLost"));
      break;
    case "cloud_quota":
      addSys(t("cloudQuota"), true);
      openCloud();
      break;
  }
});

/* ---------- 附件：曲别针 / 拖入 / 粘贴 ---------- */
interface AttInput { name: string; mime: string; size: number; path?: string; dataUrl?: string }
let pendingAtts: AttInput[] = [];

/* ---------- 输入草稿 + 待发送附件：按会话存在本地，切换/重启都不丢 ---------- */
function draftKey(): string { return "zywind_draft_" + (currentSessionId || "new"); }
function attsKey(): string { return "zywind_atts_" + (currentSessionId || "new"); }
let draftTimer = 0;
function saveDrafts(): void {
  try {
    localStorage.setItem(draftKey(), inp.value);
    localStorage.setItem("zywind_draft_home", homeInp.value);
  } catch { /* 忽略 */ }
  try {
    localStorage.setItem(attsKey(), JSON.stringify(pendingAtts));
  } catch {
    // 剪贴板图片的 dataUrl 过大时退化为只存文件信息
    try { localStorage.setItem(attsKey(), JSON.stringify(pendingAtts.map((a) => ({ ...a, dataUrl: undefined })))); } catch { /* 忽略 */ }
  }
}
function scheduleSaveDrafts(): void {
  clearTimeout(draftTimer);
  draftTimer = window.setTimeout(saveDrafts, 300);
}
function resizeBox(box: HTMLTextAreaElement, max: number): void {
  box.style.height = "auto";
  if (box.value) box.style.height = Math.min(box.scrollHeight, max) + "px";
}
function restoreDrafts(): void {
  try { inp.value = localStorage.getItem(draftKey()) || ""; } catch { inp.value = ""; }
  resizeBox(inp, 200);
  try { homeInp.value = localStorage.getItem("zywind_draft_home") || ""; } catch { homeInp.value = ""; }
  resizeBox(homeInp, 180);
  try {
    const a = JSON.parse(localStorage.getItem(attsKey()) || "[]");
    pendingAtts = Array.isArray(a) ? a.filter((x: any) => x && x.name) : [];
  } catch { pendingAtts = []; }
  renderAttChips();
}

function isImg(name: string, mime: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) || /^image\//i.test(mime || "");
}

function renderAttChips(): void {
  // 首页与对话输入栏各有一份附件标签区，内容保持一致
  const build = (box: HTMLElement): void => {
    box.innerHTML = "";
    pendingAtts.forEach((a, i) => {
      const d = document.createElement("div");
      d.className = "att-chip";
      const ic = document.createElement("span");
      ic.innerHTML = isImg(a.name, a.mime) ? ICON.image : ICON.file;
      const nm = document.createElement("span");
      nm.className = "nm"; nm.textContent = a.name;
      const sz = document.createElement("span");
      sz.className = "sz"; sz.textContent = fmtSize(a.size);
      const x = document.createElement("button");
      x.className = "x"; x.textContent = "×"; x.title = "移除";
      x.addEventListener("click", () => { pendingAtts.splice(i, 1); renderAttChips(); scheduleSaveDrafts(); });
      d.append(ic, nm, sz, x);
      box.appendChild(d);
    });
  };
  build($("attChips"));
  const hb = document.getElementById("homeAttChips");
  if (hb) build(hb);
}

function fileToAtt(file: File, done: (a: AttInput | null) => void): void {
  if (file.size > 25 * 1024 * 1024) {
    addSys(t("attachTooLarge") + file.name, true);
    done(null);
    return;
  }
  const p = api.pathForFile(file);
  const base: AttInput = { name: file.name || "附件", mime: file.type || "application/octet-stream", size: file.size, path: p };
  if (p) { done(base); return; }
  // 剪贴板里的图片没有本地路径：读成 data URL，由主进程落到 .ZYWindAIAgent/uploads
  const fr = new FileReader();
  fr.onload = () => done({ ...base, dataUrl: String(fr.result || "") });
  fr.onerror = () => done(null);
  fr.readAsDataURL(file);
}

function addFiles(files: FileList | File[] | null): void {
  if (!files || !files.length) return;
  let left = files.length;
  for (const f of Array.from(files)) {
    fileToAtt(f, (a) => {
      if (a) pendingAtts.push(a);
      if (--left === 0) {
        renderAttChips();
        saveDrafts();
        // 仅对话页内追加系统提示行；首页添加附件只显示 chip，不跳页
        if (pendingAtts.length && lastMainView === "chat") addSys(t("attachAdded") + pendingAtts.length);
      }
    });
  }
}

$("attachBtn").addEventListener("click", () => ($("fileInput") as HTMLInputElement).click());
$("homeAttachBtn").addEventListener("click", () => ($("fileInput") as HTMLInputElement).click());
($("fileInput") as HTMLInputElement).addEventListener("change", (e) => {
  const el = e.target as HTMLInputElement;
  addFiles(el.files);
  el.value = "";
});
document.addEventListener("paste", (e) => {
  const files = Array.from(e.clipboardData?.items || [])
    .filter((it) => it.kind === "file")
    .map((it) => it.getAsFile())
    .filter((f): f is File => !!f);
  if (files.length) { e.preventDefault(); addFiles(files); }
});
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  e.preventDefault(); dragDepth++; $("dropMask").classList.add("show");
});
window.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
});
window.addEventListener("dragleave", (e) => {
  e.preventDefault();
  if (--dragDepth <= 0) { dragDepth = 0; $("dropMask").classList.remove("show"); }
});
window.addEventListener("drop", (e) => {
  e.preventDefault(); dragDepth = 0;
  $("dropMask").classList.remove("show");
  addFiles(e.dataTransfer?.files || null);
});

/* ---------- 发送 ---------- */
async function onSend(fromHome = false): Promise<void> {
  // 运行中发送 = 挂起排队（主进程 enqueue），不打断当前任务；停止用停止按钮或 Esc
  const box = fromHome ? homeInp : inp;
  const atts = pendingAtts.slice();
  const text = box.value.trim() || (atts.length ? "请查看我上传的附件" : "");
  if (!text) return;
  box.value = "";
  box.style.height = "auto";
  pendingAtts = [];
  renderAttChips();
  saveDrafts();
  if (fromHome) {
    if (!currentSessionId) await api.invoke("newSession");
    // 首页选择的模型必须落到本次对话：新会话默认模型会覆盖首页选择，这里显式应用
    const hv = ($("homeModelSel") as HTMLSelectElement).value;
    if (hv && hv.includes("||")) {
      const [hid, hroute] = hv.split("||");
      await api.invoke("setModel", hid, Number(hroute));
      modelSels.forEach((s) => { if (s.querySelector(`option[value="${CSS.escape(hv)}"]`)) s.value = hv; });
    }
  }
  showView("chat");
  let r: any = null;
  try { r = await api.invoke("send", text, atts); }
  catch (e: any) { r = { ok: false, error: e?.message || String(e) }; }
  // 发送被拒绝（积分不足 / 未登录 / 输入为空）时不能把用户刚打的内容吞掉：提示原因并还原输入
  if (r && r.ok === false) {
    addSys(String(r.error || "发送失败"));
    const target = fromHome ? homeInp : inp;
    if (!target.value.trim()) { target.value = text; target.style.height = "auto"; }
    if (atts.length) { pendingAtts = atts; renderAttChips(); }
    saveDrafts();
    if (fromHome) showView("home");
  }
}
$("homeSend").addEventListener("click", () => void onSend(true));
// 合并按钮：空闲点击=发送；运行中点击=停止当前任务
send.addEventListener("click", () => {
  if (running) { void api.invoke("stop"); return; }
  void onSend();
});
homeInp.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void onSend(true); }
});
homeInp.addEventListener("input", () => {
  homeInp.style.height = "auto";
  homeInp.style.height = Math.min(homeInp.scrollHeight, 180) + "px";
  scheduleSaveDrafts();
});
inp.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void onSend(); }
});
inp.addEventListener("input", () => {
  inp.style.height = "auto";
  inp.style.height = Math.min(inp.scrollHeight, 130) + "px";
  scheduleSaveDrafts();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && running) void api.invoke("stop");
  if (e.ctrlKey && e.key.toLowerCase() === "n") { e.preventDefault(); void api.invoke("newSession"); }
});

/* ---------- 上下文浮层交互 ---------- */
function ctxDockClick(e: Event): void {
  // 详情浮层是全局唯一一份：点哪个圆环就搬到哪个圆环上方弹出
  const slot = (e.currentTarget as HTMLElement).closest(".ctx-slot") as HTMLElement;
  const pop = $("ctxPop");
  if (slot && pop.parentElement !== slot) slot.appendChild(pop);
  pop.classList.toggle("show");
  if (pop.classList.contains("show")) void refreshContext();
}
$("ctxDock").addEventListener("click", ctxDockClick);
$("ctxClose").addEventListener("click", () => $("ctxPop").classList.remove("show"));
$("ctxCompact").addEventListener("click", async () => {
  const btn = $("ctxCompact") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = t("ctxCompacting");
  try {
    const r = await api.invoke("compactNow");
    if (r?.context) paintContext(r.context);
  } finally {
    btn.disabled = false;
    btn.textContent = t("ctxCompact");
  }
});

/* ---------- 自定义模型表单（用户填字段，程序生成 JSON） ---------- */
/** 当前表单类型：本地 Ollama 渠道 / 云端 API；图标可以是内置资源路径或上传图片的 data URL */
let formKind: "local" | "cloud" = "cloud";
let formIcon = ICON_CUBE;

function defaultIcon(kind: "local" | "cloud"): string {
  return kind === "local" ? ICON_OLLAMA : ICON_CUBE;
}
function renderIconPreview(): void {
  const box = $("f_iconPrev");
  if (!box) return;
  box.innerHTML = formIcon ? '<img src="' + esc(formIcon) + '" alt="">' : SVG_CUBE_LIGHT;
}
function formConfig(): any {
  const n = Number(($("f_ctx") as HTMLInputElement).value);
  return {
    id: ($("f_id") as HTMLInputElement).value || undefined,
    name: ($("f_name") as HTMLInputElement).value.trim(),
    base_url: ($("f_url") as HTMLInputElement).value.trim(),
    api_key: ($("f_key") as HTMLInputElement).value.trim(),
    model_name: ($("f_model") as HTMLInputElement).value.trim(),
    context_length: Number.isFinite(n) && n >= 1000 ? Math.floor(n) : null,
    kind: formKind,
    icon: formIcon || defaultIcon(formKind),
  };
}
function updateJsonPreview(): void {
  const c = formConfig();
  const shown: any = {
    name: c.name || "",
    base_url: c.base_url || "",
    api_key: c.api_key ? c.api_key.slice(0, 6) + "…" : "",
    model_name: c.model_name || "",
  };
  if (c.context_length) shown.context_length = c.context_length;
  shown.kind = c.kind;
  shown.icon = String(c.icon).startsWith("data:") ? t("iconCustomTag") : c.icon;
  $("f_json").textContent = JSON.stringify(shown, null, 2);
}
function openCustomForm(id?: string, kind?: "local" | "cloud"): void {
  const conf: any = id ? (cfg.customModels || []).find((x: any) => x.id === id) : null;
  formKind = conf ? (conf.kind === "local" ? "local" : "cloud") : (kind === "local" ? "local" : "cloud");
  const local = formKind === "local";
  formIcon = String(conf?.icon || defaultIcon(formKind));
  ($("f_id") as HTMLInputElement).value = conf?.id || "";
  ($("f_name") as HTMLInputElement).value = conf?.name || (local ? t("localModelName") : "");
  ($("f_url") as HTMLInputElement).value = conf?.base_url || (local ? "http://127.0.0.1:11434/v1" : "");
  ($("f_key") as HTMLInputElement).value = conf?.api_key || (local ? "ollama" : "");
  ($("f_model") as HTMLInputElement).value = conf?.model_name || "";
  ($("f_ctx") as HTMLInputElement).value = conf?.context_length ? String(conf.context_length) : "";
  ($("f_modelList") as HTMLDataListElement).innerHTML = "";
  $("fetchResult").textContent = "";
  $("fetchResult").className = "";
  $("customTitle").textContent = t(conf ? "editCustomModel" : (local ? "addLocalModel" : "addCloudModel"));
  $("customFormSub").textContent = t(local ? "localFormSub" : "customFormSub");
  // 本地 Ollama：地址、Key 都是固定默认值，表单里直接整块隐藏（值仍保留并照常保存）
  $("f_urlField").style.display = local ? "none" : "";
  $("f_keyField").style.display = local ? "none" : "";
  renderIconPreview();
  updateJsonPreview();
  $("customMask").classList.add("show");
  ($("f_name") as HTMLInputElement).focus();
}
[$("f_name"), $("f_url"), $("f_key"), $("f_model"), $("f_ctx")].forEach((el) => {
  el.addEventListener("input", updateJsonPreview);
});
/* 图标：本地上传图片转 data URL 存进配置；恢复默认按当前渠道回退到 Ollama / 立方体 */
$("btnPickIcon").addEventListener("click", () => ($("f_iconFile") as HTMLInputElement).click());
$("f_iconFile").addEventListener("change", () => {
  const input = $("f_iconFile") as HTMLInputElement;
  const f = input.files?.[0];
  input.value = "";
  if (!f) return;
  if (f.size > 256 * 1024) {
    $("fetchResult").textContent = t("iconTooLarge");
    $("fetchResult").className = "err";
    return;
  }
  const rd = new FileReader();
  rd.onload = () => {
    formIcon = String(rd.result || "");
    renderIconPreview();
    updateJsonPreview();
  };
  rd.readAsDataURL(f);
});
$("btnResetIcon").addEventListener("click", () => {
  formIcon = defaultIcon(formKind);
  renderIconPreview();
  updateJsonPreview();
});
$("btnFetchModels").addEventListener("click", async () => {
  const url = ($("f_url") as HTMLInputElement).value.trim();
  if (!/^https?:\/\//i.test(url)) { $("fetchResult").textContent = t("needFields"); $("fetchResult").className = "err"; return; }
  $("fetchResult").textContent = t("testing");
  $("fetchResult").className = "";
  const r = await api.invoke("fetchProviderModels", url, ($("f_key") as HTMLInputElement).value.trim());
  const dl = $("f_modelList") as HTMLDataListElement;
  dl.innerHTML = "";
  (r?.models || []).forEach((id: string) => {
    const o = document.createElement("option");
    o.value = id;
    dl.appendChild(o);
  });
  $("fetchResult").className = r?.ok ? "" : "err";
  $("fetchResult").textContent = r?.ok
    ? t(r.models?.length ? "fetchedModels" : "fetchedNone", { n: (r.models || []).length }) + " · " + (r.detail || "")
    : (r?.detail || t("badgeFail"));
});
$("btnCustomTest").addEventListener("click", async () => {
  const url = ($("f_url") as HTMLInputElement).value.trim();
  const key = ($("f_key") as HTMLInputElement).value.trim();
  if (!/^https?:\/\//i.test(url) || (!key && formKind !== "local")) {
    $("fetchResult").textContent = t("needFields");
    $("fetchResult").className = "err";
    return;
  }
  $("fetchResult").textContent = t("badgeTesting");
  $("fetchResult").className = "";
  const r = await api.invoke("fetchProviderModels", url, key);
  $("fetchResult").className = r?.ok ? "" : "err";
  $("fetchResult").textContent = (r?.detail || "") + (r?.ms !== undefined ? " · " + r.ms + "ms" : "");
});
$("btnCustomSave").addEventListener("click", async () => {
  const c = formConfig();
  if (!c.name || !c.base_url || !c.model_name || (formKind !== "local" && !c.api_key)) {
    $("fetchResult").textContent = t(formKind === "local" ? "needFieldsLocal" : "needFields");
    $("fetchResult").className = "err";
    return;
  }
  const r = c.id
    ? await api.invoke("updateCustomModel", c.id, c)
    : await api.invoke("addCustomModel", c);
  if (!r?.ok) {
    $("fetchResult").textContent = t("saveFailed", { msg: r?.error || "" });
    $("fetchResult").className = "err";
    return;
  }
  $("customMask").classList.remove("show");
  await refreshState();
});
$("btnCustomCancel").addEventListener("click", () => $("customMask").classList.remove("show"));

/* ---------- 左侧导航 ---------- */
$("navNew").addEventListener("click", () => void api.invoke("newSession"));
$("navModel").addEventListener("click", () => {
  $("navModel").classList.add("active");
  showView("model");
});
$("modelBack").addEventListener("click", () => {
  $("navModel").classList.remove("active");
  showView(lastMainView);
});
$("btnAddLocal").addEventListener("click", () => openCustomForm(undefined, "local"));
$("btnAddModel").addEventListener("click", () => openCustomForm(undefined, "cloud"));
$("btnGotoModels").addEventListener("click", () => {
  $("setMask").classList.remove("show");
  $("navModel").classList.add("active");
  showView("model");
});
$("navSearch").addEventListener("click", () => {
  ($("searchInp") as HTMLInputElement).value = "";
  renderSearchResults("");
  $("searchMask").classList.add("show");
  ($("searchInp") as HTMLInputElement).focus();
});
$("btnSearchClose").addEventListener("click", () => $("searchMask").classList.remove("show"));
$("searchInp").addEventListener("input", () => renderSearchResults(($("searchInp") as HTMLInputElement).value));
function renderSearchResults(q: string): void {
  const box = $("searchResults");
  box.innerHTML = "";
  sessions.filter((s: any) => !q || String(s.title || "").toLowerCase().includes(q.toLowerCase()))
    .forEach((s: any) => {
      const d = document.createElement("div");
      d.className = "sresult";
      d.textContent = s.title || t("newChatTitle");
      d.innerHTML += `<small>${new Date(s.updatedAt || Date.now()).toLocaleString()}</small>`;
      d.addEventListener("click", async () => {
        ensureTab(s.id); renderTabs();
        await switchToSession(s.id);
        $("searchMask").classList.remove("show");
      });
      box.appendChild(d);
    });
  if (!box.children.length) box.innerHTML = `<div class="no-prev">${t("noTextOutput")}</div>`;
}
$("navTips").addEventListener("click", () => showView("skills"));
$("skillsBack").addEventListener("click", () => showView(lastMainView));
$("sk_upload").addEventListener("click", () => ($("sk_file") as HTMLInputElement).click());
$("sk_file").addEventListener("change", async () => {
  const input = $("sk_file") as HTMLInputElement;
  const f = input.files?.[0];
  if (!f) return;
  const text = await f.text();
  ($("sk_content") as HTMLTextAreaElement).value = text;
  const nameEl = $("sk_name") as HTMLInputElement;
  if (!nameEl.value.trim()) nameEl.value = f.name.replace(/\.md$/i, "");
  const first = text.split(/\r?\n/).find((l) => l.trim().startsWith("#"));
  const descEl = $("sk_desc") as HTMLInputElement;
  if (!descEl.value.trim() && first) descEl.value = first.replace(/^#+\s*/, "").trim();
  const catMatch = /分类\s*[:：]\s*([^\r\n]+)/.exec(text);
  const sel = $("sk_cat") as HTMLSelectElement;
  if (catMatch) {
    const v = catMatch[1].trim();
    if ([...Array.from(sel.options)].some((o) => o.value === v)) sel.value = v;
  }
  setSkMsg(t("skillFileLoaded", { name: f.name }), false);
  input.value = "";
});
$("sk_save").addEventListener("click", async () => {
  const name = ($("sk_name") as HTMLInputElement).value.trim();
  const category = ($("sk_cat") as HTMLSelectElement).value;
  const desc = ($("sk_desc") as HTMLInputElement).value.trim();
  const content = ($("sk_content") as HTMLTextAreaElement).value.trim();
  if (!name) { setSkMsg(t("skillNameRequired"), true); return; }
  if (!category) { setSkMsg(t("skillCategoryRequired"), true); return; }
  const r = await api.invoke("saveSkill", { name, category, desc, content });
  if (r?.ok) {
    skillsList = r.skills || [];
    setSkMsg(t("skillSaved", { name: r.name }), false);
    ($("sk_name") as HTMLInputElement).value = "";
    ($("sk_desc") as HTMLInputElement).value = "";
    ($("sk_content") as HTMLTextAreaElement).value = "";
    void renderSkillsPage();
    void refreshState();
  } else setSkMsg(r?.error || t("skillSaveFail"), true);
});
$("navTools").addEventListener("click", () => showView("tools"));
$("toolsBack").addEventListener("click", () => showView(lastMainView));
function renderToolPanel(): void {
  const box = $("toolList");
  if (!box) return;
  box.innerHTML = "";
  toolsList.forEach((tool: any) => {
    const d = document.createElement("div");
    d.className = "tool-row";
    d.innerHTML =
      '<div class="info"><div class="tn"></div><div class="td"></div></div>' +
      '<label class="switch"><input type="checkbox"><span class="slider"></span></label>';
    (d.querySelector(".tn") as HTMLElement).textContent = tool.name;
    (d.querySelector(".td") as HTMLElement).textContent = tool.desc || "";
    const chk = d.querySelector("input") as HTMLInputElement;
    chk.checked = !!tool.enabled;
    chk.addEventListener("change", async () => {
      await api.invoke("setToolEnabled", tool.name, chk.checked);
      tool.enabled = chk.checked;
    });
    box.appendChild(d);
  });
  if (!toolsList.length) box.innerHTML = `<div class="no-prev">${t("noTextOutput")}</div>`;
}
$("winMin").addEventListener("click", () => void api.invoke("winMin"));
$("winMax").addEventListener("click", () => void api.invoke("winMax"));
$("winClose").addEventListener("click", () => void api.invoke("winClose"));

/* ---------- 首页 / 语言 / 设置 ---------- */
$("btnChooseWd").addEventListener("click", async () => {
  // 首页选目录 = 给「下一个新任务」定默认目录：不能顺手把已经打开的会话换走
  const r = await api.invoke("chooseWorkdir", { bind: false });
  if (r?.ok) { cfg.workdir = r.path; updateWorkdirLabel(); }
});
/* 左侧栏折叠：整个隐藏，顶栏按钮恢复；状态本地持久化 */
function setSideCollapsed(collapsed: boolean): void {
  document.body.classList.toggle("side-collapsed", collapsed);
  try { localStorage.setItem("zywind_side_collapsed", collapsed ? "1" : "0"); } catch { /* 忽略 */ }
  const t = $("sideToggle");
  t.title = collapsed ? "展开侧边栏" : "收起侧边栏";
  t.setAttribute("aria-label", t.title);
}
try { if (localStorage.getItem("zywind_side_collapsed") === "1") setSideCollapsed(true); } catch { /* 忽略 */ }
$("sideToggle").addEventListener("click", () => setSideCollapsed(true));
$("sideExpand").addEventListener("click", () => setSideCollapsed(false));

/* 左下角用户菜单：账户信息 / 语言切换 / 设置 */
function closeUserMenu(): void {
  $("userMenu").classList.remove("show");
}
$("userBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const m = $("userMenu");
  const show = m.classList.toggle("show");
  if (show) renderCloudPanel();
});
// 菜单顶部账户块：点击刷新账户详情（面板已同层展示，无需二次进入）
$("umHead").addEventListener("click", (e) => {
  e.stopPropagation();
  renderCloudPanel();
});
// 个人中心 / 购买额度包：客户端传登录态，浏览器直接落到已登录的账户后台
async function openConsolePage(target: string): Promise<void> {
  closeUserMenu();
  addSys(t("consoleOpening"));
  const r = await api.invoke("openConsole", target);
  if (r?.ok) return;
  if (r?.error === "need_login") { setOobe(true, t("cloudAuthLost")); return; }
  addSys(r?.error || t("failed"), true);
}
$("btnConsole").addEventListener("click", (e) => {
  e.stopPropagation();
  void openConsolePage("/");
});
$("btnBuy").addEventListener("click", (e) => {
  e.stopPropagation();
  void openConsolePage("/?tab=purchase");
});
document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (!$("userMenu").contains(t) && t !== $("userBtn") && !($("userBtn") as HTMLElement).contains(t)) closeUserMenu();
});
/** 访问限制的三个入口：首页底部 / 对话框输入区 / 设置弹窗，任意一处改动三处同步 */
const ACCESS_IDS = ["accessSel", "chatAccessSel", "c_access"] as const;
/** 图标语义：开锁=完全访问 · 文件夹=仅工作区 · 眼睛=只读（都不是装饰，直接对应权限含义） */
const SVG_ACC: Record<string, string> = {
  full: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10.5" width="16" height="10" rx="2.5"/><path d="M8 10.5V7.2a4 4 0 0 1 7.6-1.7"/></svg>',
  workspace: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.2A1.8 1.8 0 0 1 4.8 5.4h4l2 2.2h8.4A1.8 1.8 0 0 1 21 9.4v8.4a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 17.8z"/><path d="M9.6 13.6l1.9 1.9 3.6-3.6"/></svg>',
  readonly: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 12S5.8 5.8 12 5.8 21.8 12 21.8 12 18.2 18.2 12 18.2 2.2 12 2.2 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
};
function accessSvg(mode: string): string {
  return SVG_ACC[mode] || SVG_ACC.full;
}
/** 一次性把访问限制写到三个下拉 + 落库（persist=false 只用于回填界面） */
function applyAccessMode(mode: string, persist = true): void {
  const m = mode === "workspace" || mode === "readonly" ? mode : "full";
  cfg.accessMode = m;
  for (const id of ACCESS_IDS) {
    const sel = $(id) as HTMLSelectElement | null;
    if (sel && sel.value !== m) sel.value = m;
  }
  paintAccessSel();
  if (persist) void api.invoke("setAccessMode", m);
}
for (const id of ACCESS_IDS) {
  $(id)?.addEventListener("change", (e) => {
    const v = (e.target as HTMLSelectElement).value;
    applyAccessMode(v);
  });
}
/** 访问模式只影响收起态触发器的文字色（菜单项保持墨色）；顺带补一条语义提示 */
function paintAccessSel(): void {
  for (const id of ACCESS_IDS) {
    const sel = $(id) as HTMLSelectElement | null;
    if (!sel) continue;
    const m = sel.value || "full";
    sel.dataset.mode = m;
    sel.title = t(m === "workspace" ? "accessWsTip" : m === "readonly" ? "accessRoTip" : "accessFullTip");
  }
}
$("btnLang").addEventListener("click", async () => {
  await toggleLang();
  applyStatic();
  setRunning(running);
  $("langTarget").textContent = t("langSwitch");
  closeUserMenu();
  $("testResult").textContent = "";
  renderSessions();
  renderTabs();
  renderTasks(lastTasks);
  renderArtifactSidebar();
  document.querySelectorAll<HTMLElement>(".turn").forEach((turn) => appendTurnArtifacts(turn, sessionArtifacts));
  syncModelSelectors(modelSels[0].value ? (() => {
    const [id, route] = modelSels[0].value.split("||");
    return { id, route: Number(route) };
  })() : null);
  updateWorkdirLabel();
  if (ctxInfo) paintContext(ctxInfo);
  document.querySelectorAll<HTMLElement>("[data-lang-key]").forEach((el) => {
    el.textContent = t(el.dataset.langKey!);
  });
  if ($("modelView").classList.contains("show")) renderModelPage();
  renderCloudPill();
  if ($("userMenu").classList.contains("show")) renderCloudPanel();
});
modelSels.forEach((sel) => sel.addEventListener("change", () => {
  const [id, route] = sel.value.split("||");
  // 两个选择器（首页 / 对话框）保持同步，避免显示不一致
  modelSels.forEach((s) => { if (s !== sel && s.querySelector(`option[value="${CSS.escape(sel.value)}"]`)) s.value = sel.value; });
  void api.invoke("setModel", id, Number(route));
}));
/* 侧栏「展开全部」：任务清单 / 产物与变更（后台任务在 renderBgPanel 里接） */
$("todoMore").addEventListener("click", () => openTodoModal());
$("artifactMore").addEventListener("click", () => openArtifactModal());
$("btnMem").addEventListener("click", () => void api.invoke("openMemory", "long"));
$("skillMore").addEventListener("click", () => {
  openListModal(t("skills") + `（${skillsList.length}）`, (body) => {
    skillsList.forEach((s: any) => {
      const row = document.createElement("div");
      row.className = "skill-row";
      row.title = (s.category ? "[" + s.category + "] " : "") + (s.desc || "");
      row.innerHTML = SVG_STACK + "<span></span>";
      (row.querySelector("span") as HTMLElement).textContent = s.name;
      row.addEventListener("click", () => { document.getElementById("sideMoreMask")?.remove(); showView("skills"); });
      body.appendChild(row);
    });
  });
});

/* ---------- 云端账户交互 ---------- */
$("btnCloudClose").addEventListener("click", () => closeUserMenu());
$("btnCloudOk").addEventListener("click", () => closeUserMenu());
$("btnCloudRelogin").addEventListener("click", () => {
  closeUserMenu();
  void startOobeLogin();
});
$("btnCloudRedeem").addEventListener("click", async () => {
  const inpEl = $("cl_code") as HTMLInputElement;
  const code = inpEl.value.trim();
  if (!code) { setCloudMsg("cl_redeemMsg", t("cloudRedeem"), "err"); return; }
  setCloudMsg("cl_redeemMsg", t("loading"));
  const r = await api.invoke("cloudRedeem", code);
  if (!r?.ok) { setCloudMsg("cl_redeemMsg", r?.error || t("failed"), "err"); return; }
  cloud = { ...cloud, ...(r.account || {}) };
  inpEl.value = "";
  setCloudMsg("cl_redeemMsg", t("cloudRedeemed", { n: fmtPoints(r.points) }), "ok");
  renderCloudPill();
  renderCloudPanel();
});
// 浏览器里买完额度包切回客户端时，菜单若展开则自动重拉云端余额
window.addEventListener("focus", () => {
  if (!$("userMenu").classList.contains("show") || !cloud.loggedIn) return;
  void api.invoke("cloudRefresh").then((r: any) => {
    if (r?.ok && r.account) { cloud = r.account; renderCloudPill(); }
    renderCloudPanel();
  }).catch(() => {});
});
$("btnCloudLogout").addEventListener("click", async () => {
  const r = await api.invoke("cloudLogout");
  cloud = r?.account || { loggedIn: false };
  await refreshState();
  renderCloudPill();
  renderCloudPanel();
  addSys(t("cloudLogoutDone"));
});
$("btnCloudModels").addEventListener("click", async () => {
  const r = await api.invoke("cloudRefresh");
  cloud = r?.account || cloud;
  await refreshState();
  renderCloudPill();
  if ($("modelView").classList.contains("show")) renderModelPage();
  if (!r?.ok && r?.error) addSys(r.error, true);
});


function openSettings(): void {
  const v = modelSels[0].value;
  const [mid, mroute] = v.split("||");
  fillModels($("c_modelSel") as HTMLSelectElement, mid ? { id: mid, route: Number(mroute) } : null);
  ($("c_wd") as HTMLInputElement).value = cfg.workdir || "";
  ($("c_access") as HTMLSelectElement).value = cfg.accessMode || "full";
  paintAccessSel();
  ($("c_cache") as HTMLInputElement).value = String(cfg.cacheLimitMB ?? 500);
  ($("c_idle") as HTMLInputElement).value = String(cfg.idleTimeoutSec ?? 180);
  ($("c_extra") as HTMLTextAreaElement).value = cfg.extraSystem || "";
  ($("c_fc") as HTMLInputElement).checked = !!cfg.disableFC;
  $("testResult").textContent = "";
  $("setMask").classList.add("show");
}
$("btnSet").addEventListener("click", () => { closeUserMenu(); openSettings(); });
$("btnSetCancel").addEventListener("click", () => $("setMask").classList.remove("show"));
$("btnTest").addEventListener("click", async () => {
  $("testResult").textContent = t("testing");
  const [id, route] = ($("c_modelSel") as HTMLSelectElement).value.split("||");
  const r = await api.invoke("testConnection", id, Number(route));
  $("testResult").textContent = (r.ok ? t("done") : t("failed")) + " · " + (r.detail || "") + (r.ms !== undefined ? ` · ${r.ms}ms` : "");
});
$("btnSetSave").addEventListener("click", async () => {
  const partial = {
    workdir: ($("c_wd") as HTMLInputElement).value.trim(),
    accessMode: ($("c_access") as HTMLSelectElement).value,
    cacheLimitMB: Math.max(0, parseInt(($("c_cache") as HTMLInputElement).value) || 0),
    idleTimeoutSec: Math.max(30, Math.min(1800, parseInt(($("c_idle") as HTMLInputElement).value) || 180)),
    extraSystem: ($("c_extra") as HTMLTextAreaElement).value,
    disableFC: ($("c_fc") as HTMLInputElement).checked,
  };
  await api.invoke("saveConfig", partial);
  Object.assign(cfg, partial);
  updateWorkdirLabel();
  applyAccessMode(cfg.accessMode || "full", false);
  $("setMask").classList.remove("show");
});

/* ---------- 云端账户 ---------- */
function fmtPoints(n: any): string {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0";
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}
/** 头像：有云端头像就用图片，否则用昵称首字 */
function paintAva(el: HTMLElement | null, user: any): void {
  if (!el) return;
  const av = String(user?.avatar || "");
  const name = String(user?.username || "");
  if (av) {
    el.innerHTML = "";
    const img = document.createElement("img");
    img.src = av;
    img.alt = "";
    el.appendChild(img);
  } else {
    el.textContent = name ? name.slice(0, 1) : "竹";
  }
}
function renderCloudPill(): void {
  const pts = $("userPts"), nameEl = $("userName"), subEl = $("userSub");
  const ava = $("userAva"), umAva = $("umAva"), umName = $("umName"), umMail = $("umMail");
  const u = cloud.user || null;
  if (cloud.loggedIn) {
    if (pts) {
      pts.classList.remove("off");
      pts.textContent = fmtPoints(cloud.balancePoints) + " " + t("cloudPointsUnit");
      pts.title = t("cloudBalance");
    }
    if (nameEl) nameEl.textContent = u?.username || t("cloudLoggedIn");
    if (subEl) subEl.textContent = u?.email || t("cloudTitle");
    if (umName) umName.textContent = u?.username || t("cloudLoggedIn");
    if (umMail) umMail.textContent = u?.email || t("cloudTitle");
    paintAva(ava, u);
    paintAva(umAva, u);
  } else {
    if (pts) { pts.classList.add("off"); pts.textContent = t("cloudLogin"); pts.title = t("cloudTitle"); }
    if (nameEl) nameEl.textContent = t("cloudNotLoggedIn");
    if (subEl) subEl.textContent = t("cloudTitle");
    if (umName) umName.textContent = t("cloudNotLoggedIn");
    if (umMail) umMail.textContent = t("cloudLoginHint");
    paintAva(ava, null);
    paintAva(umAva, null);
  }
}
function setCloudMsg(el: string, text: string, kind: "" | "ok" | "err" = ""): void {
  const n = $(el);
  if (!n) return;
  n.textContent = text;
  n.className = kind;
}
function openCloud(): void {
  $("userMenu").classList.add("show");
  renderCloudPanel();
}
function renderCloudPanel(): void {
  const auth = $("cloudAuth"), prof = $("cloudProfile");
  if (!auth || !prof) return;
  auth.hidden = !!cloud.loggedIn;
  prof.hidden = !cloud.loggedIn;
  const btm = $("umBtm") as HTMLElement;
  if (btm) btm.hidden = !cloud.loggedIn; // 退出登录/关闭：仅登录后显示，固定在菜单底部
  if (!cloud.loggedIn) return;
  $("cl_balance").textContent = fmtPoints(cloud.balancePoints);
  $("cl_monthUsed").textContent = fmtPoints(cloud.monthUsedPoints);
  $("cl_deviceCount").textContent = String(cloud.deviceCount || 0);
}
function cloudEmpty(box: HTMLElement, text: string): void {
  box.innerHTML = "";
  const d = document.createElement("div");
  d.className = "empty";
  d.textContent = text;
  box.appendChild(d);
}
async function loadCloudOrders(): Promise<void> {
  const box = $("cl_orders");
  if (!box) return;
  cloudEmpty(box, t("loading"));
  const r = await api.invoke("cloudOrders");
  if (!r?.ok) { cloudEmpty(box, r?.error || t("failed")); return; }
  const rows: any[] = Array.isArray(r.orders) ? r.orders : [];
  if (!rows.length) { cloudEmpty(box, t("cloudNoOrder")); return; }
  box.innerHTML = "";
  rows.slice(0, 8).forEach((x: any) => {
    const d = document.createElement("div");
    d.className = "ci";
    const g = document.createElement("span");
    g.className = "grow";
    const status = x.status === "paid" ? t("cloudOrderPaid")
      : x.status === "pending" ? t("cloudOrderPending") : String(x.status || "—");
    g.textContent = t("cloudOrderRow", {
      id: String(x.id || "").slice(-8),
      points: fmtPoints(x.points),
      status,
      time: new Date(Number(x.created_at) || Number(x.createdAt) || Date.now()).toLocaleDateString(),
    });
    g.title = String(x.id || "");
    d.appendChild(g);
    box.appendChild(d);
  });
}
async function loadCloudUsage(): Promise<void> {
  const box = $("cl_usage");
  if (!box) return;
  cloudEmpty(box, t("loading"));
  const r = await api.invoke("cloudUsage", 1, 20);
  if (!r?.ok) { cloudEmpty(box, r?.error || t("failed")); return; }
  const rows = Array.isArray(r.rows) ? r.rows : [];
  if (!rows.length) { cloudEmpty(box, t("cloudNoUsage")); return; }
  box.innerHTML = "";
  rows.forEach((x: any) => {
    const d = document.createElement("div");
    d.className = "ci";
    const g = document.createElement("span");
    g.className = "grow";
    g.textContent = t("cloudUsageRow", {
      time: new Date(Number(x.createdAt) || Date.now()).toLocaleString(),
      model: String(x.model || ""),
      pt: Number(x.promptTokens || 0),
      ct: Number(x.completionTokens || 0),
      points: fmtPoints(x.points),
    });
    g.title = g.textContent;
    d.appendChild(g);
    box.appendChild(d);
  });
}
async function loadCloudDevices(): Promise<void> {
  const box = $("cl_devices");
  if (!box) return;
  cloudEmpty(box, t("loading"));
  const r = await api.invoke("cloudDevices");
  if (!r?.ok) { cloudEmpty(box, r?.error || t("failed")); return; }
  const list = Array.isArray(r.devices) ? r.devices : [];
  if (!list.length) { cloudEmpty(box, t("cloudNoDevice")); return; }
  box.innerHTML = "";
  list.forEach((x: any) => {
    const d = document.createElement("div");
    d.className = "ci";
    const g = document.createElement("span");
    g.className = "grow";
    g.textContent = `${x.name || "设备"} · ${x.platform || ""} · ` +
      t("cloudDeviceSeen", { time: new Date(Number(x.last_seen_at) || Date.now()).toLocaleString() });
    g.title = g.textContent;
    const b = document.createElement("button");
    b.textContent = t("cloudLogout");
    b.addEventListener("click", async () => {
      if (!window.confirm(t("cloudConfirmRevoke", { name: x.name || "设备" }))) return;
      const rr = await api.invoke("cloudRevokeDevice", x.id);
      if (rr?.ok) { addSys(t("cloudDeviceRevoked")); void loadCloudDevices(); }
      else addSys(rr?.error || t("failed"), true);
    });
    d.append(g, b);
    box.appendChild(d);
  });
}
/* ---------- OOBE：未登录时只显示欢迎页 ---------- */
function setOobe(on: boolean, tip = ""): void {
  oobeOn = on;
  $("oobe").classList.toggle("show", on);
  if (on) {
    const btn = $("oobeGo") as HTMLButtonElement;
    btn.disabled = false;
    btn.classList.remove("busy");
    // 按钮是「绿底圆圈 + 白色右箭头」图标按钮，文字走 title/aria-label，不能写 textContent
    btn.title = t("oobeContinue");
    btn.setAttribute("aria-label", t("oobeContinue"));
    $("oobeTip").textContent = tip || t("oobeTip");
  }
}
async function startOobeLogin(): Promise<void> {
  if (!oobeOn) setOobe(true);
  const btn = $("oobeGo") as HTMLButtonElement;
  btn.disabled = true;
  btn.classList.add("busy");
  btn.title = t("oobeOpening");
  $("oobeTip").textContent = t("oobeWaiting");
  const r = await api.invoke("oobeLogin");
  if (r?.ok) {
    cloud = r.account || cloud;
    setOobe(false);
    await refreshState();
    renderCloudPill();
    addSys(t("cloudLoginOk"));
    return;
  }
  btn.disabled = false;
  btn.classList.remove("busy");
  btn.title = t("oobeContinue");
  $("oobeTip").textContent = r?.error || t("oobeTip");
}
$("oobeGo").addEventListener("click", () => void startOobeLogin());
$("oobeClose").addEventListener("click", () => void api.invoke("winClose"));

/* ---------- 初始化 ---------- */
async function refreshState(): Promise<any> {
  const st = await api.invoke("getState");
  cfg = st.cfg || {};
  cloud = st.cloud || cloud;
  models = st.models || [];
  sessions = st.sessions || [];
  skillsList = st.skills || [];
  toolsList = st.tools || [];
  sessionSteps = Array.isArray(st.steps) ? st.steps : [];
  sessionEvents = Array.isArray(st.events) ? st.events : [];
  usageByTurn = st.usageByTurn && typeof st.usageByTurn === "object" ? st.usageByTurn : {};
  elapsedByTurn = st.elapsedByTurn && typeof st.elapsedByTurn === "object" ? st.elapsedByTurn : {};
  currentSessionId = st.sessionId || "";
  currentRoute = st.currentRoute || st.model || null;
  queueTexts = Array.isArray(st.queue) ? st.queue : [];
  renderQueue();
  setRunning(!!st.running);
  // 界面重载后仍在跑：沿用主进程的回合号，工具体/产物才能挂回正确的回合
  if (st.running && typeof st.activeTurnIndex === "number" && st.activeTurnIndex >= 0) currentTurnIndex = st.activeTurnIndex;
  openTabs = openTabs.filter((id) => (st.sessions || []).some((s: any) => s.id === id));
  ensureTab(currentSessionId);
  saveTabs();
  syncModelSelectors(st.currentRoute || st.model || null);
  renderSessions();
  renderTabs();
  renderTasks(st.tasks);
  sessionArtifacts = Array.isArray(st.artifacts) ? st.artifacts : [];
  renderArtifactSidebar();
  updateWorkdirLabel();
  applyAccessMode(cfg.accessMode || "full", false);
  renderSidebarSkills();
  // 后台任务列表初始拉取（事件只推增量）
  void api.invoke("bgTaskList").then((r: any) => {
    if (Array.isArray(r?.tasks)) { bgTasks = r.tasks; renderBgPanel(); }
  }).catch(() => { /* 忽略 */ });
  if ($("modelView").classList.contains("show")) renderModelPage();
  renderCloudPill();
  restoreDrafts();
  return st;
}
/* ---------- 技能包侧栏面板（第四个等高面板，超出滚动 + 展开全部） ---------- */
const SVG_STACK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 2.5 7.5 12 13l9.5-5.5L12 2z"/><path d="M2.5 12.5 12 18l9.5-5.5"/><path d="M2.5 17 12 22.5 22 17"/></svg>';
function renderSidebarSkills(): void {
  const box = $("chipBox");
  if (!box) return;
  box.innerHTML = "";
  const cnt = $("skillCnt") as HTMLElement | null;
  if (cnt) cnt.textContent = skillsList.length ? String(skillsList.length) : "";
  skillsList.forEach((s: any) => {
    const r = document.createElement("div");
    r.className = "skill-row";
    r.title = (s.category ? "[" + s.category + "] " : "") + (s.desc || "");
    r.innerHTML = SVG_STACK + "<span></span>";
    (r.querySelector("span") as HTMLElement).textContent = s.name;
    r.addEventListener("click", () => showView("skills"));
    box.appendChild(r);
  });
  requestAnimationFrame(() => {
    const more = $("skillMore") as HTMLButtonElement | null;
    if (more) more.hidden = box.scrollHeight <= box.clientHeight + 4 || !skillsList.length;
  });
}

/* ---------- 自绘下拉框：保留原生 select 的取值与 change 事件，只替换外观 ---------- */
/* UI 禁止 emoji：闪电 / 锁头 / 勾全部用内联 SVG */
const SVG_BOLT = '<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M13 2 4.5 13.5H11L9.8 22 19.5 9.5H13.6z"/></svg>';
const SVG_LOCK = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><rect x="4.5" y="10" width="15" height="10.5" rx="2.5" fill="currentColor"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10" fill="none" stroke="currentColor" stroke-width="2.4"/></svg>';
const SVG_CK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5.5 5.5L20 6.5"/></svg>';
let openCsel: { menu: HTMLElement; wrap: HTMLElement } | null = null;
function onCselDocDown(ev: MouseEvent): void {
  if (!openCsel) return;
  const tgt = ev.target as Node;
  if (openCsel.menu.contains(tgt) || openCsel.wrap.contains(tgt)) return;
  closeCsel();
}
function onCselKey(ev: KeyboardEvent): void {
  if (ev.key === "Escape") closeCsel();
}
/** 菜单内部的滚动（滚轮翻选项）不关闭菜单；只有页面/其他区域滚动才关闭 */
function onCselScroll(ev: Event): void {
  if (!openCsel) return;
  const tgt = ev.target as Node;
  if (openCsel.menu.contains(tgt)) return;
  closeCsel();
}
function closeCsel(): void {
  if (!openCsel) return;
  // 推理等级调节器寄宿在模型下拉里：菜单关闭前把它放回隐藏的家，避免随菜单一起销毁
  const row = document.getElementById("effortRow");
  const home = document.getElementById("effortHome");
  if (row && home && openCsel.menu.contains(row)) home.appendChild(row);
  openCsel.wrap.classList.remove("open");
  openCsel.wrap.querySelector(".csel-btn")?.setAttribute("aria-expanded", "false");
  openCsel.menu.remove();
  openCsel = null;
  document.removeEventListener("mousedown", onCselDocDown, true);
  window.removeEventListener("keydown", onCselKey);
  window.removeEventListener("resize", closeCsel);
  window.removeEventListener("scroll", onCselScroll, true);
}
/** 轻量气泡提示（替代 toast，2.2s 自动消失） */
let cselHintEl: HTMLElement | null = null;
let cselHintTimer = 0;
function cselHint(anchor: HTMLElement, text: string): void {
  if (cselHintEl) cselHintEl.remove();
  const el = document.createElement("div");
  el.className = "csel-hint";
  el.textContent = text;
  document.body.appendChild(el);
  cselHintEl = el;
  const r = anchor.getBoundingClientRect();
  const hr = el.getBoundingClientRect();
  el.style.top = Math.max(8, Math.min(r.top + (r.height - hr.height) / 2, window.innerHeight - hr.height - 8)) + "px";
  el.style.left = Math.min(Math.max(8, r.right + 8), window.innerWidth - hr.width - 8) + "px";
  window.clearTimeout(cselHintTimer);
  cselHintTimer = window.setTimeout(() => { cselHintEl?.remove(); cselHintEl = null; }, 2200);
}

function openCselMenu(sel: HTMLSelectElement, btn: HTMLElement, wrap: HTMLElement): void {
  closeCsel();
  const menu = document.createElement("div");
  menu.className = "csel-menu";
  menu.setAttribute("role", "listbox");
  // 两段式：上段=模型列表（可滚动），下段=推理强度（常驻，不随列表滚动）
  const list = document.createElement("div");
  list.className = "csel-list";
  for (const opt of Array.from(sel.options)) {
    const it = document.createElement("div");
    it.className = "csel-item" + (opt.selected ? " sel" : "") + (opt.disabled ? " dis" : "");
    // 访问限制菜单：图标中性灰、文字墨色，颜色只留在收起态触发器上
    if (sel.dataset.acc) {
      const accTxt = (opt.textContent || "").trim();
      it.innerHTML = '<span class="csel-acc">' + accessSvg(opt.value) + '</span><span class="csel-txt">' + esc(accTxt) + "</span>";
    } else if (sel.dataset.mode) it.dataset.mode = opt.value;
    if (opt.dataset.mname) {
      // 唯一模型列表行：[锁头] 模型名 [高速胶囊][会员专享标签] … ×倍率 [选中勾]
      // 普通模型没有任何标签；高速模型才带两枚橙色徽标（样式参考「订阅优先」）
      it.classList.add("rich");
      it.innerHTML =
        '<img class="csel-ico" src="' + esc(opt.dataset.icon || ICON_CUBE) + '" alt="">' +
        (opt.dataset.locked ? '<span class="csel-lk">' + SVG_LOCK + "</span>" : "") +
        '<span class="csel-nm">' + esc(opt.dataset.mname) + "</span>" +
        (opt.dataset.line ? '<span class="csel-line">' + esc(opt.dataset.line) + "</span>" : "") +
        (opt.dataset.fast ? '<span class="csel-tag">' + SVG_BOLT + esc(t("fastTag")) + "</span>" : "") +
        (opt.dataset.fast ? '<span class="csel-vip">' + esc(t("vipOnlyTag")) + "</span>" : "") +
        (opt.dataset.mul ? '<span class="csel-mul">×' + esc(opt.dataset.mul) + "</span>" : "") +
        (opt.selected ? '<span class="csel-ck">' + SVG_CK + "</span>" : "");
    } else if (!sel.dataset.acc) {
      it.textContent = opt.textContent || "";
    }
    if (!opt.disabled) {
      it.addEventListener("click", () => {
        if (sel.value !== opt.value) {
          sel.value = opt.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        closeCsel();
      });
    } else if (opt.dataset.locked) {
      // 高速线路未达标：点一下给出原因提示
      it.addEventListener("click", () => cselHint(it, t("fastLockedTip")));
    }
    list.appendChild(it);
  }
  menu.appendChild(list);
  // 推理强度段：模型列表之下常驻显示，仅云端模型菜单寄宿
  if (Array.from(sel.options).some((opt) => opt.dataset.mname)) {
    const row = document.getElementById("effortRow");
    if (row) {
      const sep = document.createElement("div");
      sep.className = "csel-sep";
      menu.appendChild(sep);
      menu.appendChild(row);
    }
    // 列表底部：添加自定义大模型 → 跳到模型管理页并直接打开表单
    const sep2 = document.createElement("div");
    sep2.className = "csel-sep";
    menu.appendChild(sep2);
    const add = document.createElement("button");
    add.type = "button";
    add.className = "csel-add";
    add.innerHTML = '<span class="plus">＋</span><span>' + esc(t("addCustomMenu")) + "</span>";
    add.addEventListener("click", () => {
      closeCsel();
      $("navModel").classList.add("active");
      showView("model");
      openCustomForm();
    });
    menu.appendChild(add);
  }
  document.body.appendChild(menu);
  wrap.classList.add("open");
  btn.setAttribute("aria-expanded", "true");
  openCsel = { menu, wrap };
  const r = btn.getBoundingClientRect();
  menu.style.minWidth = Math.max(120, Math.round(r.width)) + "px";
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
  menu.style.left = Math.round(left) + "px";
  menu.style.top = Math.round(top) + "px";
  const selItem = menu.querySelector(".csel-item.sel") as HTMLElement | null;
  if (selItem) selItem.scrollIntoView({ block: "nearest" });
  document.addEventListener("mousedown", onCselDocDown, true);
  window.addEventListener("keydown", onCselKey);
  window.addEventListener("resize", closeCsel);
  window.addEventListener("scroll", onCselScroll, true);
}
function enhanceSelect(sel: HTMLSelectElement): void {
  if ((sel as any).__csel) return;
  (sel as any).__csel = true;
  const wrap = document.createElement("span");
  wrap.className = "csel";
  sel.parentNode?.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "csel-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  btn.innerHTML = '<span class="csel-label"></span><svg class="csel-arrow" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
  wrap.appendChild(btn);
  const label = btn.querySelector(".csel-label") as HTMLElement;
  const sync = (): void => {
    const opt = sel.selectedOptions[0];
    if (sel.dataset.acc) {
      // 访问限制：触发器=图标+文字+模式色；菜单项只在 syncMenu 里画中性灰图标
      const m = sel.value || "full";
      const txt = (opt?.textContent || "").trim() || "—";
      btn.dataset.mode = m;
      label.classList.add("rich");
      label.innerHTML = '<span class="csel-acc">' + accessSvg(m) + '</span><span class="csel-txt">' + esc(txt) + "</span>";
    } else if (opt?.dataset.mname) {
      // 模型选择器按钮：[锁头] 模型名 [高速胶囊 ×倍率]，无线路后缀
      label.innerHTML =
        (opt.dataset.icon ? '<img class="csel-ico" src="' + esc(opt.dataset.icon) + '" alt="">' : "") +
        (opt.dataset.locked ? '<span class="csel-lk">' + SVG_LOCK + "</span>" : "") +
        '<span class="csel-txt">' + esc(opt.dataset.mname) + "</span>" +
        (opt.dataset.fast && !opt.dataset.locked ? '<span class="csel-fastmini">' + SVG_BOLT + "</span>" : "") +
        (opt.dataset.mul ? '<span class="csel-btnmul">×' + esc(opt.dataset.mul) + "</span>" : "");
      label.classList.add("rich");
    } else {
      const txt = (opt?.textContent || "").trim() || "—";
      if (label.textContent !== txt) label.textContent = txt;
      label.classList.remove("rich");
    }
    if (sel.title) btn.title = sel.title;
    // 访问限制三色（已降饱和）：原生 select 被隐藏，颜色画在自绘按钮上（data-mode 由 paintAccessSel 写入）
    if (sel.dataset.acc) btn.dataset.mode = sel.value || "full";
    else if (sel.dataset.mode) btn.dataset.mode = sel.dataset.mode;
    else delete btn.dataset.mode;
    btn.disabled = sel.disabled;
  };
  (sel as any).__cselSync = sync;
  sel.addEventListener("change", sync);
  new MutationObserver(sync).observe(sel, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeFilter: ["title", "disabled", "data-mode"],
  });
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (btn.disabled) return;
    if (openCsel && openCsel.wrap === wrap) closeCsel();
    else openCselMenu(sel, btn, wrap);
  });
  sync();
}
function enhanceAllSelects(): void {
  // 程序里大量直接给 select.value 赋值（不触发 change），在此同步自绘按钮文字
  const proto = HTMLSelectElement.prototype as any;
  if (!proto.__cselPatched) {
    const vd = Object.getOwnPropertyDescriptor(proto, "value");
    if (vd?.set) {
      Object.defineProperty(proto, "value", {
        configurable: true,
        get: vd.get,
        set(this: HTMLSelectElement, v: string) {
          vd.set!.call(this, v);
          (this as any).__cselSync?.();
        },
      });
      proto.__cselPatched = true;
    }
  }
  document.querySelectorAll("select").forEach((s) => enhanceSelect(s as HTMLSelectElement));
}

async function init(): Promise<void> {
  enhanceAllSelects();
  applyStatic();
  $("langTarget").textContent = t("langSwitch");
  const st = await refreshState();
  effortIdx = Math.max(0, EFFORT_LEVELS.indexOf(String((cfg as any).reasoningEffort || "default")));
  renderEffort();
  renderHistory(st.history || []);
  showView((st.history || []).length ? "chat" : "home");
  if (st.context) paintContext(st.context);
  void refreshContext();
  // 未登录：只显示 OOBE 欢迎页，登录成功后才进主界面
  if (st.oobe) setOobe(true);
  if (!st.configured && !st.oobe) openSettings();
}
void init();
