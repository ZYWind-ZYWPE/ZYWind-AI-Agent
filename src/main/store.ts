/** 配置持久化 + Key 加密（AES-256-GCM，密钥文件与数据分离） */
import { app } from "electron";
import fs from "fs";
import path from "path";
import { encryptText, decryptText } from "./secrets";
import type { CustomModelConf } from "./types";

export interface Config {
  workdir: string;
  accessMode: "full" | "workspace" | "readonly"; // 访问限制：完全 / 仅工作目录 / 只读
  maxSteps: number;
  cacheLimitMB: number;        // 会话缓存上限（MB），0 = 不限制
  idleTimeoutSec: number;      // 单次请求「完全没有输出」的中断阈值（秒）：模型慢就调大
  extraSystem: string;         // 自定义附加系统提示词
  disableFC: boolean;          // 强制 JSON 协议模式（禁用原生 Function Calling）
  disabledTools: string[];     // 用户禁用的工具名
  currentModel: { id: string; route: number } | null;
  customModels: CustomModelConf[];
  reasoningEffort: "default" | "off" | "low" | "medium" | "high" | "max"; // 推理等级
}

const DEFAULTS: Config = {
  workdir: "",
  accessMode: "full",
  maxSteps: 40,
  cacheLimitMB: 500,
  idleTimeoutSec: 180,   // 3 分钟：慢模型（云端排队 + 长思考）不该被 60 秒误判成卡死
  extraSystem: "",
  disableFC: false,
  disabledTools: [],
  currentModel: null,
  customModels: [],
  reasoningEffort: "default", // 推理等级：default/off/low/medium/high/max
};

/** 实际工作目录：用户未选择时回退到「文档\ZYWindAIAgent」。cfg.workdir 为空即表示未选择。 */
export function effectiveWorkdir(cfg: Config): string {
  return String(cfg.workdir || "").trim() || path.join(app.getPath("documents"), "ZYWindAIAgent");
}

export function userDataDir(): string {
  return app.getPath("userData");
}

function settingsFile(): string {
  return path.join(userDataDir(), "settings.json");
}

function encryptKey(key: string): string {
  if (!key) return "";
  try { return encryptText(key); } catch { return ""; }
}

function decryptKey(stored: string): string {
  if (!stored) return "";
  return decryptText(stored);
}

export function loadConfig(): Config {
  const cfg: Config = { ...DEFAULTS, customModels: [] };
  try {
    if (fs.existsSync(settingsFile())) {
      const raw = JSON.parse(fs.readFileSync(settingsFile(), "utf-8"));
      Object.assign(cfg, raw);
    }
  } catch {
    /* 用默认值 */
  }
  // 自定义模型 Key 解密
  cfg.customModels = (cfg.customModels || []).map((m) => ({
    ...m,
    api_key: decryptKey(m.api_key),
  }));
  // 不再默认选桌面/主目录：workdir 留空表示未选择，UI 显示「默认工作目录」，
  // 实际工作目录由 effectiveWorkdir() 回退到 文档\ZYWindAIAgent。
  // 旧版本曾把「桌面」作为自动默认目录写进配置；那是历史遗留值，视为未选择并清除。
  try {
    if (cfg.workdir && cfg.workdir.toLowerCase() === app.getPath("desktop").toLowerCase()) {
      cfg.workdir = "";
    }
  } catch { /* 忽略 */ }
  cfg.maxSteps = Math.max(3, Math.min(200, cfg.maxSteps || 40));
  cfg.cacheLimitMB = Math.max(0, Number(cfg.cacheLimitMB) || 0);
  // 空转中断阈值：30 秒 ~ 30 分钟，缺省 180 秒。取值只影响「完全没有任何输出」的判定，
  // 流式过程中只要有一个字节到达就会重新计时，所以调大不会让真正卡死的请求白等。
  cfg.idleTimeoutSec = Math.max(30, Math.min(1800, Number(cfg.idleTimeoutSec) || 180));
  return cfg;
}

export function saveConfig(cfg: Config): void {
  const toStore: any = { ...cfg };
  // 自定义模型 Key 加密落盘
  toStore.customModels = (cfg.customModels || []).map((m) => ({
    ...m,
    api_key: encryptKey(m.api_key),
  }));
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 原子写：进程在写一半时被杀不会留下半截 JSON（否则下次启动整份配置丢回默认值）
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(toStore, null, 2), "utf-8");
  fs.renameSync(tmp, file);
}
