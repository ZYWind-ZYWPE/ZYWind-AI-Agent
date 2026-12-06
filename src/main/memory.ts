/** 记忆系统：长期记忆 / 当日记忆 / 技能索引
 *  全部位于 工作目录\.ZYWindAIAgent，选定工作目录后、开始对话前由软件自动创建。
 */
import fs from "fs";
import path from "path";
import { BUILTIN_SKILLS } from "./builtinSkills";

export const MEM_DIR_NAME = ".ZYWindAIAgent";

export function ensureDir(p: string): string {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** 记忆根目录：工作目录\.ZYWindAIAgent（自动建好 memory/daily 与 skills 子目录） */
export function memoryRoot(workdir: string): string {
  const root = path.join(workdir || ".", MEM_DIR_NAME);
  ensureDir(root);
  ensureDir(path.join(root, "memory"));
  ensureDir(path.join(root, "memory", "daily"));
  ensureDir(path.join(root, "skills"));
  return root;
}

/** 本地日期（不能用 toISOString，UTC 与北京时间相差 8 小时会记错天） */
function today(): string {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

/** 用本地时间记录时分 */
export function timeNow(): string {
  const d = new Date();
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

export function longPath(workdir: string): string {
  const p = path.join(memoryRoot(workdir), "memory", "MEMORY.md");
  if (!fs.existsSync(p)) fs.writeFileSync(p, "", "utf-8");
  return p;
}

export function dailyPath(workdir: string): string {
  const p = path.join(memoryRoot(workdir), "memory", "daily", today() + ".md");
  if (!fs.existsSync(p)) fs.writeFileSync(p, "", "utf-8");
  return p;
}

export function readLong(workdir: string): string {
  try {
    return fs.readFileSync(longPath(workdir), "utf-8");
  } catch {
    return "";
  }
}

export function readToday(workdir: string): string {
  try {
    return fs.readFileSync(dailyPath(workdir), "utf-8");
  } catch {
    return "";
  }
}

export function appendLong(workdir: string, text: string): void {
  fs.appendFileSync(longPath(workdir), text.trimEnd() + "\n\n", "utf-8");
}

export function appendDaily(workdir: string, text: string): void {
  fs.appendFileSync(dailyPath(workdir), text.trimEnd() + "\n", "utf-8");
}

/** 用户明确约定的语句 → 自动写入长期记忆 */
const CONVENTION_RE = /(记住|记下|请记得|别忘了|别忘|约定|从现在起|从此以后|以后都|以后每次|以后请|每次都|我希望你|我的习惯|我偏好|一律|始终|永远|不要再|别再|必须每次|每次必须|默认使用)/;

export function extractConventions(text: string): string[] {
  const parts = String(text || "").split(/[\r\n。；;！!？?]+/);
  const out: string[] = [];
  for (const raw of parts) {
    const s = raw.trim().replace(/^[-*·\d.、\s]+/, "").trim();
    if (s.length < 4 || s.length > 200) continue;
    if (!CONVENTION_RE.test(s)) continue;
    out.push(s);
  }
  return out;
}

/** 去重：同样约定不重复写入 */
export function appendLongUnique(workdir: string, text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if (readLong(workdir).includes(s)) return false;
  appendLong(workdir, "- 【用户约定 " + today() + "】" + s);
  return true;
}

export interface SkillInfo {
  name: string;
  desc: string;
  /** 分类（内置技能库或自定义技能的分类标签） */
  category: string;
  /** true = 软件内置技能；false = 用户/模型添加的自定义技能 */
  builtin: boolean;
  /** 参考来源与许可（内置技能可能有） */
  source?: string;
}

const CUSTOM_CATEGORY = "自定义";

/** 从 md 正文解析分类：支持 “> 分类：xxx” 或 “<!-- category:xxx -->” */
function parseCategory(text: string): string {
  const m = /分类\s*[:：]\s*([^\r\n]+)/.exec(text) || /category\s*:\s*([^\r\n>]+)/i.exec(text);
  return m ? m[1].trim().slice(0, 20) : "";
}

/** 从 md 正文解析描述：首个 # 标题，其次是首个非空行 */
function parseDesc(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith("#")) return s.replace(/^#+\s*/, "");
    if (s) return s;
  }
  return "";
}

/** 技能名安全化：去掉路径分隔符与控制字符，限制长度 */
export function safeSkillName(name: string): string {
  return String(name || "")
    .replace(/[\\/:*?"<>|\r\n\t]/g, "")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 40);
}

function readCustomSkills(workdir: string): SkillInfo[] {
  const dir = path.join(memoryRoot(workdir), "skills");
  const out: SkillInfo[] = [];
  try {
    for (const fn of fs.readdirSync(dir).sort()) {
      if (!fn.endsWith(".md")) continue;
      let text = "";
      try { text = fs.readFileSync(path.join(dir, fn), "utf-8"); } catch { /* 忽略 */ }
      out.push({
        name: fn.slice(0, -3),
        desc: parseDesc(text),
        category: parseCategory(text) || CUSTOM_CATEGORY,
        builtin: false,
      });
    }
  } catch {
    /* 目录不存在 */
  }
  return out;
}

/** 技能索引 = 内置技能库 + 用户自定义（同名自定义覆盖内置） */
export function listSkills(workdir: string): SkillInfo[] {
  const custom = readCustomSkills(workdir);
  const customNames = new Set(custom.map((s) => s.name));
  const builtin: SkillInfo[] = BUILTIN_SKILLS
    .filter((s) => !customNames.has(s.name))
    .map((s) => ({ name: s.name, desc: s.desc, category: s.category, builtin: true, source: s.source }));
  return [...builtin, ...custom];
}

/** 读取技能正文：先查内置，再查自定义文件 */
export function readSkill(workdir: string, name: string): string | null {
  const custom = path.join(memoryRoot(workdir), "skills", safeSkillName(name) + ".md");
  if (fs.existsSync(custom)) return fs.readFileSync(custom, "utf-8");
  const b = BUILTIN_SKILLS.find((s) => s.name === name);
  if (b) return b.body + (b.source ? `\n\n---\n来源说明：${b.source}` : "");
  return null;
}

/** 保存自定义技能（同名覆盖）。content 缺省时按 desc/category 生成骨架。 */
export function saveCustomSkill(
  workdir: string,
  input: { name: string; category?: string; desc?: string; content?: string },
): { ok: boolean; name?: string; error?: string } {
  const name = safeSkillName(input.name);
  if (!name) return { ok: false, error: "技能名不能为空，且不能包含 \\ / : * ? \" < > | 等字符" };
  const category = String(input.category || "").trim().slice(0, 20) || CUSTOM_CATEGORY;
  let content = String(input.content || "").trim();
  if (!content) {
    const desc = String(input.desc || "").trim() || name;
    content = `# ${desc}\n> 分类：${category}\n\n## 使用场景\n（补充这个技能适用的场景与触发关键词）\n\n## 步骤\n1. \n`;
  } else if (!parseCategory(content)) {
    // 正文自带分类就不覆盖；否则补一行分类，保证列表分类准确
    content = content.replace(/^(#\s*[^\r\n]*)/, `$1\n> 分类：${category}`);
  }
  const dir = ensureDir(path.join(memoryRoot(workdir), "skills"));
  fs.writeFileSync(path.join(dir, name + ".md"), content.trimEnd() + "\n", "utf-8");
  return { ok: true, name };
}

/** 删除自定义技能（内置技能不可删除） */
export function deleteCustomSkill(workdir: string, name: string): boolean {
  const p = path.join(memoryRoot(workdir), "skills", safeSkillName(name) + ".md");
  try {
    if (fs.existsSync(p)) { fs.unlinkSync(p); return true; }
  } catch { /* 忽略 */ }
  return false;
}

/** 首次运行时播种示例技能（内置技能已常驻，这里只保证目录存在） */
export function seedSkills(workdir: string): void {
  ensureDir(path.join(memoryRoot(workdir), "skills"));
}
