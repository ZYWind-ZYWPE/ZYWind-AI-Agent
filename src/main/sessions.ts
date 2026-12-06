/** 多会话持久化：每个对话独立 history / tasks / 标题 */
import fs from "fs";
import path from "path";
import type { ArtifactRecord, AskStep, AttachmentInput, ChatMsg, TaskItem, UiEvent, Usage } from "./types";

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workdir?: string; // 会话创建时所属工作目录（绝对路径），用于按目录分组展示
}

export interface SessionModel { id: string; route: number }

export interface SessionData {
  meta: SessionMeta;
  history: ChatMsg[];
  tasks: TaskItem[];
  artifacts: ArtifactRecord[];
  model: SessionModel | null; // 每个对话独立模型，null = 用模型库默认
  steps?: AskStep[];          // 提问 / 危险确认步骤
  events?: UiEvent[];         // 模型切换 / 压缩 / 系统提示
  usageByTurn?: Record<string, Usage>; // 每轮 token 用量
  elapsedByTurn?: Record<string, number>; // 每轮耗时（毫秒）
  archive?: ChatMsg[];        // 压缩留档：被摘要替换掉的原始消息，完整保留供回看
  queue?: { text: string; attachments?: AttachmentInput[] }[]; // 挂起等待发送的消息
  /** 尚未被消费的插话：随会话落盘，重启后仍能在下一步并入同一回合 */
  interjects?: string[];
}

function dir(base: string): string { return path.join(base, "sessions"); }
function indexFile(base: string): string { return path.join(dir(base), "index.json"); }
function dataFile(base: string, id: string): string { return path.join(dir(base), id + ".json"); }

function ensure(base: string): void {
  try { fs.mkdirSync(dir(base), { recursive: true }); } catch { /* 忽略 */ }
}

export function listSessions(base: string): SessionMeta[] {
  ensure(base);
  let arr: SessionMeta[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile(base), "utf-8"));
    arr = Array.isArray(raw.sessions) ? raw.sessions : [];
  } catch {
    arr = [];
  }
  // 索引丢了/损坏但会话文件还在：从文件重建，避免用户看到「会话全部消失」
  if (!arr.length) {
    arr = rebuildIndex(base);
    if (arr.length) { try { writeIndex(base, arr); } catch { /* 忽略 */ } }
  }
  return arr.sort((a: SessionMeta, b: SessionMeta) => b.updatedAt - a.updatedAt);
}

/** 扫描 sessions 目录里的会话文件，还原索引（损坏的单条直接跳过） */
function rebuildIndex(base: string): SessionMeta[] {
  const out: SessionMeta[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir(base)); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith(".json") || f === "index.json") continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir(base), f), "utf-8"));
      const m = j?.meta;
      if (!m || !m.id) continue;
      out.push({
        id: String(m.id),
        title: String(m.title || "新对话"),
        createdAt: Number(m.createdAt) || 0,
        updatedAt: Number(m.updatedAt) || 0,
        workdir: m.workdir ? String(m.workdir) : undefined,
      });
    } catch { /* 跳过损坏文件 */ }
  }
  return out;
}

function writeIndex(base: string, list: SessionMeta[]): void {
  ensure(base);
  writeAtomic(indexFile(base), JSON.stringify({ sessions: list }, null, 2));
}

/** 原子写：先写临时文件再改名覆盖，避免进程被杀时留下半截 JSON 导致整个会话读不出来 */
function writeAtomic(file: string, text: string): void {
  try {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, text, "utf-8");
    fs.renameSync(tmp, file);
  } catch { /* 忽略 */ }
}

/**
 * 旧版本历史的兼容迁移。
 * 老代码把 JSON 协议模式的工具返回写成无标记的 user 消息，且 assistant / tool 消息都没写
 * turnIndex，重启后工具返回会被当成用户发言、回合被拆散。加载时一次性补齐这些身份字段。
 */
function normalizeHistory(hist: any[]): ChatMsg[] {
  if (!Array.isArray(hist)) return [];
  const out: ChatMsg[] = [];
  let turn = -1;
  for (const m of hist) {
    if (!m || typeof m !== "object") continue;
    const item: any = { ...m };
    const content = item.content;
    const toolReturn = item.role === "user" && typeof content === "string"
      ? content.match(/^\[工具\s+([^\]\n]+)\s+返回\]/)
      : null;
    if (toolReturn) {
      item.toolResult = true;
      item.toolName = String(toolReturn[1] || "tool");
      if (!item.toolArgs) item.toolArgs = "{}";
    }
    // 旧版本把“模型整段回声的工具结果”存成了助手消息：重启后会被当成正文铺满屏幕，直接丢弃
    if (item.role === "assistant" && typeof content === "string"
      && /^\[工具\s+[^\]\n]+\s+返回\]/.test(content)) continue;
    if (item.role === "user" && !toolReturn) {
      turn = typeof item.turnIndex === "number" ? item.turnIndex : turn + 1;
    }
    if (typeof item.turnIndex !== "number") item.turnIndex = turn;
    out.push(item as ChatMsg);
  }
  return out;
}

export function loadSession(base: string, id: string): SessionData | null {
  try {
    const j = JSON.parse(fs.readFileSync(dataFile(base, id), "utf-8"));
    return {
      meta: j.meta
        ? { ...j.meta, workdir: j.meta.workdir ? String(j.meta.workdir) : undefined }
        : { id, title: "新对话", createdAt: Date.now(), updatedAt: Date.now() },
      history: normalizeHistory(j.history),
      // 重启后不可能还有任务在跑：把残留的 doing 统一回落为 todo，避免界面一直显示“执行中”
      tasks: (Array.isArray(j.tasks) ? j.tasks : []).map((t: TaskItem) =>
        t && t.status === "doing" ? { ...t, status: "todo" as const } : t),
      artifacts: Array.isArray(j.artifacts) ? j.artifacts : [],
      model: j.model ? { id: String(j.model.id), route: Number(j.model.route) || 0 } : null,
      steps: (Array.isArray(j.steps) ? j.steps : []).map((s: AskStep) =>
        s && s.status === "pending" ? { ...s, status: "timeout", answer: "已中断（重新打开后未继续）" } : s),
      events: Array.isArray(j.events) ? j.events : [],
      usageByTurn: j.usageByTurn && typeof j.usageByTurn === "object" ? j.usageByTurn : {},
      elapsedByTurn: j.elapsedByTurn && typeof j.elapsedByTurn === "object" ? j.elapsedByTurn : {},
      archive: normalizeHistory(j.archive),
      queue: Array.isArray(j.queue) ? j.queue.filter((q: any) => q && typeof q.text === "string") : [],
      interjects: Array.isArray(j.interjects) ? j.interjects.filter((s: any) => typeof s === "string") : [],
    };
  } catch {
    return null;
  }
}

export function saveSession(base: string, data: SessionData): void {
  ensure(base);
  data.meta.updatedAt = Date.now();
  try { writeAtomic(dataFile(base, data.meta.id), JSON.stringify(data, null, 0)); } catch { /* 忽略 */ }
  const list = listSessions(base);
  const idx = list.findIndex((s) => s.id === data.meta.id);
  if (idx >= 0) list[idx] = { ...data.meta };
  else list.unshift({ ...data.meta });
  writeIndex(base, list);
}

/** 仅内存草稿：点击“新对话”时使用，真正发送第一条消息后才落盘 */
export function createDraftSession(title = "新对话", workdir = ""): SessionData {
  return {
    meta: {
      id: Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
      title, createdAt: Date.now(), updatedAt: Date.now(), workdir,
    },
    history: [],
    tasks: [],
    artifacts: [],
    model: null,
    steps: [],
    events: [],
    usageByTurn: {},
    elapsedByTurn: {},
    archive: [],
    queue: [],
  };
}

export function renameSession(base: string, id: string, title: string): SessionMeta[] {
  const data = loadSession(base, id);
  if (data) {
    data.meta.title = String(title || "新对话").slice(0, 60);
    saveSession(base, data);
  }
  return listSessions(base);
}

export function deleteSession(base: string, id: string): SessionMeta[] {
  ensure(base);
  try { fs.unlinkSync(dataFile(base, id)); } catch { /* 忽略 */ }
  writeIndex(base, listSessions(base).filter((s) => s.id !== id));
  return listSessions(base);
}

/** 会话缓存清理：超过上限时按 updatedAt 从最旧开始整条删除，keepIds 永不删除 */
export function enforceCacheLimit(base: string, limitMB: number, keepIds: string[]): string[] {
  if (!limitMB || limitMB <= 0) return [];
  const limit = limitMB * 1024 * 1024;
  const sizeOf = (id: string): number => {
    try { return fs.statSync(dataFile(base, id)).size; } catch { return 0; }
  };
  let total = listSessions(base).reduce((sum, s) => sum + sizeOf(s.id), 0);
  if (total <= limit) return [];
  const removed: string[] = [];
  const oldest = listSessions(base).slice().sort((a, b) => a.updatedAt - b.updatedAt);
  for (const s of oldest) {
    if (total <= limit) break;
    if (keepIds.includes(s.id)) continue;
    const size = sizeOf(s.id);
    deleteSession(base, s.id);
    total -= size;
    removed.push(s.id);
  }
  return removed;
}
