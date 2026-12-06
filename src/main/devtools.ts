/**
 * 编程能力工具层：目录浏览 + 代码内容搜索。
 * 与 read_file/write_file/run_command 组成完整开发闭环：
 *   list_dir 摸清项目结构 → grep_files 定位代码 → read_file 精读 → write_file 修改 → run_command 构建验证。
 */
import fs from "fs";
import path from "path";
import { withMeta, type ToolMeta } from "./tools";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "dist", "build", "out", ".next", ".nuxt",
  ".cache", "coverage", "__pycache__", ".venv", "venv", ".idea", ".vscode", ".gradle",
  "target", "bin", "obj", ".wrangler", ".turbo", "vendor", ".pytest_cache", ".mypy_cache",
]);

const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".pdf", ".zip", ".7z",
  ".rar", ".gz", ".tar", ".exe", ".dll", ".so", ".dylib", ".sys", ".msi", ".woff", ".woff2",
  ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".avi", ".mov", ".wav", ".flac", ".sqlite", ".db",
  ".class", ".jar", ".wasm", ".pyc", ".pack", ".idx", ".bin", ".dat", ".iso", ".dmg",
]);

export interface DevToolAccess {
  /** true = 允许访问该绝对路径（工作目录外访问由宿主决定） */
  allow(p: string): boolean;
}

function isBinary(p: string): boolean {
  return BINARY_EXT.has(path.extname(p).toLowerCase());
}

/** 目录树：depth 控制层级，自动忽略 node_modules/.git 等噪声目录 */
export async function listDirTool(root: string, args: {
  path?: string; depth?: number; show_hidden?: boolean; pattern?: string;
}): Promise<{ meta: ToolMeta; text: string }> {
  const rel = String(args.path || "").trim();
  let base = rel ? (path.isAbsolute(rel) ? rel : path.join(root, rel)) : root;
  base = path.normalize(base);
  let depth = Number(args.depth);
  if (!Number.isFinite(depth) || depth < 1) depth = 3;
  depth = Math.min(depth, 6);
  const showHidden = !!args.show_hidden;
  const pattern = String(args.pattern || "").toLowerCase();

  if (!fs.existsSync(base)) {
    return { meta: { kind: "error", error: "目录不存在" }, text: `目录不存在：${base}。请检查 path 参数；相对路径基于工作目录 ${root}。` };
  }
  if (!fs.statSync(base).isDirectory()) {
    return { meta: { kind: "error", error: "不是目录" }, text: `${base} 是文件不是目录。读文件请用 read_file。` };
  }

  const lines: string[] = [];
  let files = 0;
  let dirs = 0;
  const LIMIT = 800;

  const walk = (dir: string, indent: string, level: number): void => {
    if (lines.length >= LIMIT) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e: any) { lines.push(indent + "[无法读取: " + e.message + "]"); return; }
    entries.sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name, "zh"));
    for (const ent of entries) {
      if (lines.length >= LIMIT) { lines.push(indent + "...[已达条目上限，请用 path 参数缩小范围]"); return; }
      if (!showHidden && ent.name.startsWith(".") && ent.name !== ".env" && ent.name !== ".gitignore") continue;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name.toLowerCase())) { lines.push(indent + ent.name + "/  [已忽略]"); continue; }
        if (pattern && !ent.name.toLowerCase().includes(pattern)) {
          // pattern 模式下目录名不匹配也递归找文件
          const sub = path.join(dir, ent.name);
          walk(sub, indent + "  " + ent.name + "/", level + 1);
          continue;
        }
        dirs++;
        lines.push(indent + ent.name + "/");
        if (level < depth) walk(path.join(dir, ent.name), indent + "  ", level + 1);
      } else if (!pattern || ent.name.toLowerCase().includes(pattern)) {
        files++;
        let extra = "";
        if (!isBinary(path.join(dir, ent.name))) {
          try { extra = ` (${fs.statSync(path.join(dir, ent.name)).size}B)`; } catch { /* 忽略 */ }
        }
        lines.push(indent + ent.name + extra);
      }
    }
  };
  lines.push(base + "/");
  walk(base, "  ", 1);
  const summary = `共 ${dirs} 个子目录 / ${files} 个文件${lines.length >= LIMIT ? "（已截断）" : ""}`;
  return {
    meta: { kind: "read", path: base, detail: summary },
    text: lines.join("\n") + `\n\n[${summary}]`,
  };
}

export interface GrepHit {
  file: string;
  line: number;
  text: string;
}

/** 代码内容搜索：正则 + 可选文件扩展名过滤，跳过二进制与噪声目录 */
export async function grepFilesTool(root: string, args: {
  pattern?: string; path?: string; ext?: string; ignore_case?: boolean; max_results?: number;
}): Promise<{ meta: ToolMeta; text: string }> {
  const pat = String(args.pattern || "");
  if (!pat.trim()) {
    return { meta: { kind: "error", error: "pattern 为空" }, text: "pattern 不能为空。示例：{\"pattern\":\"function main\",\"ext\":\".ts\"}" };
  }
  const rel = String(args.path || "").trim();
  let base = rel ? (path.isAbsolute(rel) ? rel : path.join(root, rel)) : root;
  base = path.normalize(base);
  if (!fs.existsSync(base)) {
    return { meta: { kind: "error", error: "目录不存在" }, text: `目录不存在：${base}` };
  }
  let re: RegExp;
  try {
    re = new RegExp(pat, args.ignore_case === false ? "g" : "gi");
  } catch (e: any) {
    // 正则非法时按字面量搜索
    try { re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), args.ignore_case === false ? "g" : "gi"); }
    catch { return { meta: { kind: "error", error: "正则无效" }, text: "pattern 正则无效：" + (e?.message || e) }; }
  }
  const exts = String(args.ext || "").split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter((s) => s.startsWith("."));
  const max = Math.min(Math.max(Number(args.max_results) || 120, 10), 500);
  const hits: GrepHit[] = [];
  let scanned = 0;
  const queue: string[] = [base];
  while (queue.length && hits.length < max) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (hits.length >= max) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name.toLowerCase()) && !ent.name.startsWith(".")) queue.push(full);
        continue;
      }
      if (isBinary(full)) continue;
      if (exts.length && !exts.includes(path.extname(full).toLowerCase())) continue;
      let buf: Buffer;
      try { buf = fs.readFileSync(full); } catch { continue; }
      if (buf.includes(0)) continue; // 二进制
      scanned++;
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
      catch { try { text = new TextDecoder("gbk").decode(buf); } catch { continue; } }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) {
          hits.push({ file: path.relative(base, full) || ent.name, line: i + 1, text: lines[i].trim().slice(0, 240) });
          if (hits.length >= max) break;
        }
      }
    }
  }
  if (!hits.length) {
    return { meta: { kind: "read", path: base, detail: "无匹配" },
      text: `在 ${base} 中未找到匹配「${pat}」的内容${exts.length ? "（扩展名：" + exts.join(",") + "）" : ""}。可尝试放宽 pattern、去掉 ext 过滤或扩大 path 范围。` };
  }
  const body = hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
  const summary = `命中 ${hits.length} 处（扫描 ${scanned} 个文本文件${hits.length >= max ? "，已达上限截断" : ""}）`;
  return {
    meta: { kind: "read", path: base, detail: summary },
    text: `[${summary}]\n` + body,
  };
}
