/** 产物登记、命令前后工作区快照，以及多格式安全预览 */
import fs from "fs";
import path from "path";
import type { ArtifactRecord } from "./types";

const hljs: any = require("highlight.js");

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".avif"]);
const MEDIA_EXT = new Set([
  ".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac",
  ".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v",
]);
const CODE_LANG: Record<string, string> = {
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".ts": "typescript", ".tsx": "typescript", ".vue": "xml", ".svelte": "xml",
  ".html": "xml", ".htm": "xml", ".xml": "xml", ".svg": "xml",
  ".css": "css", ".scss": "scss", ".less": "less", ".styl": "stylus",
  ".json": "json", ".jsonc": "json", ".jsonl": "json", ".ipynb": "json",
  ".py": "python", ".pyw": "python", ".rb": "ruby", ".go": "go", ".rs": "rust",
  ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp", ".cs": "csharp",
  ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".swift": "swift", ".php": "php",
  ".pl": "perl", ".lua": "lua", ".sh": "shell", ".bash": "shell", ".zsh": "shell",
  ".bat": "batch", ".cmd": "batch", ".ps1": "powershell", ".sql": "sql",
  ".yaml": "yaml", ".yml": "yaml", ".toml": "ini", ".ini": "ini", ".cfg": "ini",
  ".diff": "diff", ".patch": "diff", ".tex": "latex", ".makefile": "makefile",
};
const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".log", ".csv", ".tsv", ".conf", ".properties", ".env",
  ".gitignore", ".dockerignore", ".rst", ".srt", ".vtt", ".rtf", ".tex",
]);
const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".avif": "image/avif", ".pdf": "application/pdf", ".html": "text/html", ".htm": "text/html",
  ".md": "text/markdown", ".markdown": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".json": "application/json", ".xml": "application/xml", ".yaml": "text/yaml", ".yml": "text/yaml",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip", ".epub": "application/epub+zip",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
};

export interface ArtifactPreview {
  ok: boolean;
  kind: "image" | "code" | "text" | "markdown" | "html" | "pdf" | "media" | "table" | "slides" | "archive" | "binary";
  mime: string;
  name: string;
  ext: string;
  size: number;
  text?: string;
  html?: string;
  dataUrl?: string;
  language?: string;
  truncated?: boolean;
  error?: string;
}

export interface WorkspaceSnapshotEntry {
  size: number;
  mtimeMs: number;
}

const SNAPSHOT_EXCLUDED = new Set([".git", ".ZYWindAIAgent", "node_modules"]);
const MAX_SNAPSHOT_FILES = 12000;
const MAX_PREVIEW_TEXT = 2 * 1024 * 1024;
const MAX_BINARY_PREVIEW = 80 * 1024 * 1024;

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, String.fromCharCode(38) + "amp;")
    .replace(/</g, String.fromCharCode(38) + "lt;")
    .replace(/>/g, String.fromCharCode(38) + "gt;")
    .replace(/"/g, String.fromCharCode(38) + "quot;")
    .replace(/'/g, String.fromCharCode(38) + "#39;");
}

function decodeBuffer(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try { return new TextDecoder("gbk").decode(buf); }
    catch { return buf.toString("utf8"); }
  }
}

function mimeFor(ext: string, fallback = "application/octet-stream"): string {
  return MIME_BY_EXT[ext] || fallback;
}

function languageFor(ext: string, name: string): string | null {
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile") return "makefile";
  return CODE_LANG[ext] || null;
}

/** 扫描工作目录普通文件；跳过链接及内部/依赖目录，避免循环与无意义噪声。 */
export function snapshotWorkspace(root: string): Map<string, WorkspaceSnapshotEntry> {
  const out = new Map<string, WorkspaceSnapshotEntry>();
  const rootAbs = path.resolve(root);
  let count = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 16 || count >= MAX_SNAPSHOT_FILES) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (count >= MAX_SNAPSHOT_FILES) return;
      if (SNAPSHOT_EXCLUDED.has(ent.name)) continue;
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(p, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(p);
        out.set(p, { size: st.size, mtimeMs: st.mtimeMs });
        count++;
      } catch { /* 文件可能刚好被删除 */ }
    }
  };
  try { walk(rootAbs, 0); } catch { /* 忽略 */ }
  return out;
}

/** 比较命令执行前后的文件快照，返回新增/修改文件。 */
export function diffWorkspaceSnapshots(
  before: Map<string, WorkspaceSnapshotEntry>,
  after: Map<string, WorkspaceSnapshotEntry>,
): Array<{ path: string; kind: "artifact" | "change"; size: number }> {
  const changes: Array<{ path: string; kind: "artifact" | "change"; size: number }> = [];
  for (const [p, stat] of after) {
    const old = before.get(p);
    if (!old) changes.push({ path: p, kind: "artifact", size: stat.size });
    else if (old.size !== stat.size || Math.abs(old.mtimeMs - stat.mtimeMs) > 0.5) {
      changes.push({ path: p, kind: "change", size: stat.size });
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function makeCsvTable(text: string, ext: string): string {
  const delim = ext === ".tsv" ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < 201; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  const head = rows[0]?.slice(0, 50).map((c) => `<th>${escapeHtml(c)}</th>`).join("") || "";
  const body = rows.slice(1, 200).map((r) =>
    `<tr>${r.slice(0, 50).map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`,
  ).join("");
  return `<table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

async function previewDocx(file: string): Promise<string> {
  const mammoth: any = require("mammoth");
  const result = await mammoth.convertToHtml({ path: file });
  return String(result.value || "").slice(0, 8 * 1024 * 1024);
}

async function previewXlsx(file: string): Promise<string> {
  const JSZip: any = require("jszip");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const decodeXml = (text: string): string => text
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/</g, String.fromCharCode(60))
    .replace(/>/g, String.fromCharCode(62))
    .replace(/"/g, String.fromCharCode(34))
    .replace(/&apos;/g, String.fromCharCode(39))
    .replace(/&/g, String.fromCharCode(38));
  const attr = (tag: string, name: string): string => {
    const m = new RegExp("\\b" + name + "=\\\"([^\\\"]*)\\\"").exec(tag);
    return m ? decodeXml(m[1]) : "";
  };
  const shared: string[] = [];
  const sharedFile = zip.file("xl/sharedStrings.xml");
  if (sharedFile) {
    const xml = await sharedFile.async("string");
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/gi)) {
      shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map((x) => decodeXml(x[1])).join(""));
    }
  }
  const rels = new Map<string, string>();
  const relFile = zip.file("xl/_rels/workbook.xml.rels");
  if (relFile) {
    const xml = await relFile.async("string");
    for (const m of xml.matchAll(/<Relationship\b[^>]*\/?>(?:<\/Relationship>)?/gi)) {
      rels.set(attr(m[0], "Id"), attr(m[0], "Target"));
    }
  }
  const workbookFile = zip.file("xl/workbook.xml");
  const workbookXml = workbookFile ? await workbookFile.async("string") : "";
  const sheetDefs: Array<{ name: string; target: string }> = [];
  for (const m of workbookXml.matchAll(/<sheet\b[^>]*\/?>(?:<\/sheet>)?/gi)) {
    const rid = attr(m[0], "r:id");
    let target = rels.get(rid) || "";
    if (target && !target.startsWith("/") && !target.startsWith("xl/")) target = "xl/" + target.replace(/^\.\//, "");
    if (target.startsWith("/")) target = target.slice(1);
    sheetDefs.push({ name: attr(m[0], "name") || `Sheet${sheetDefs.length + 1}`, target });
  }
  if (!sheetDefs.length) {
    const names = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort();
    names.forEach((target, i) => sheetDefs.push({ name: `Sheet${i + 1}`, target }));
  }
  const sheets: string[] = [];
  for (const sheet of sheetDefs.slice(0, 3)) {
    const sheetFile = zip.file(sheet.target);
    if (!sheetFile) continue;
    const xml = await sheetFile.async("string");
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      if (rows.length >= 200) break;
      const cells = new Map<number, string>();
      let maxCol = 0;
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const tag = "<c" + cellMatch[1] + ">";
        const ref = attr(tag, "r");
        const letters = (ref.match(/^[A-Z]+/i) || [""])[0].toUpperCase();
        let col = 0;
        for (const ch of letters) col = col * 26 + ch.charCodeAt(0) - 64;
        if (!col) col = maxCol + 1;
        maxCol = Math.max(maxCol, col);
        const type = attr(tag, "t");
        const body = cellMatch[2] || "";
        let value = "";
        const v = /<v[^>]*>([\s\S]*?)<\/v>/i.exec(body)?.[1];
        if (type === "inlineStr") value = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map((x) => decodeXml(x[1])).join("");
        else if (v !== undefined) {
          const raw = decodeXml(v);
          value = type === "s" ? (shared[Number(raw)] ?? "") : raw;
        }
        if (value !== "") cells.set(col, value);
      }
      if (cells.size) {
        const tds: string[] = [];
        for (let col = 1; col <= Math.min(Math.max(maxCol, 50), 50); col++) tds.push(`<td>${escapeHtml(cells.get(col) || "")}</td>`);
        rows.push(`<tr>${tds.join("")}</tr>`);
      }
    }
    sheets.push(`<section class="sheet"><h3>${escapeHtml(sheet.name)}</h3><table class="data-table"><tbody>${rows.join("")}</tbody></table></section>`);
  }
  return `<h2>${escapeHtml(path.basename(file))}</h2>${sheets.join("")}`;
}

async function previewPptx(file: string): Promise<string> {
  const JSZip: any = require("jszip");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)/i)?.[1] || 0) - Number(b.match(/slide(\d+)/i)?.[1] || 0));
  const slides: string[] = [];
  for (const name of names.slice(0, 100)) {
    const xml = await zip.file(name)!.async("string");
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/gi)].map((m) =>
      m[1]
        .replace(/</g, String.fromCharCode(60))
        .replace(/>/g, String.fromCharCode(62))
        .replace(/"/g, String.fromCharCode(34))
        .replace(/&apos;/g, String.fromCharCode(39))
        .replace(/&/g, String.fromCharCode(38)),
    );
    slides.push(`<section class="slide"><h3>${escapeHtml(name.match(/slide(\d+)/i)?.[1] || "")}</h3><pre>${escapeHtml(texts.join("\n"))}</pre></section>`);
  }
  return `<h2>${escapeHtml(path.basename(file))}</h2>${slides.join("")}`;
}

async function previewArchive(file: string): Promise<string> {
  const JSZip: any = require("jszip");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const entries = Object.keys(zip.files).slice(0, 1500);
  const rows = entries.map((name) => {
    const item = zip.files[name];
    return `<tr><td>${escapeHtml(name)}</td><td>${item.dir ? "目录" : escapeHtml(item._data?.uncompressedSize ?? "")}</td></tr>`;
  }).join("");
  return `<h2>${escapeHtml(path.basename(file))}</h2><table class="data-table"><thead><tr><th>文件</th><th>大小</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** 生成结构化预览。二进制通过 data URL 返回，文本/代码带可选高亮 HTML。 */
export async function previewArtifactFile(file: string): Promise<ArtifactPreview> {
  const abs = path.resolve(file);
  const name = path.basename(abs);
  const ext = path.extname(abs).toLowerCase();
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); }
  catch (e: any) { return { ok: false, kind: "binary", mime: "application/octet-stream", name, ext, size: 0, error: e?.message || String(e) }; }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, kind: "binary", mime: "application/octet-stream", name, ext, size: st.size, error: "只支持预览普通文件，符号链接或目录已拒绝" };
  }
  const base = { ok: true, name, ext, size: st.size };
  try {
    if (IMAGE_EXT.has(ext)) {
      if (st.size > MAX_BINARY_PREVIEW) return { ...base, kind: "binary", mime: mimeFor(ext), error: "文件超过 80MB，预览已跳过" };
      const mime = mimeFor(ext);
      return { ...base, kind: "image", mime, dataUrl: `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}` };
    }
    if (ext === ".pdf") {
      if (st.size > MAX_BINARY_PREVIEW) return { ...base, kind: "binary", mime: "application/pdf", error: "文件超过 80MB，预览已跳过" };
      return { ...base, kind: "pdf", mime: "application/pdf", dataUrl: `data:application/pdf;base64,${fs.readFileSync(abs).toString("base64")}` };
    }
    if (MEDIA_EXT.has(ext)) {
      if (st.size > MAX_BINARY_PREVIEW) return { ...base, kind: "binary", mime: mimeFor(ext), error: "文件超过 80MB，预览已跳过" };
      const mime = mimeFor(ext);
      return { ...base, kind: "media", mime, dataUrl: `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}` };
    }
    if (ext === ".docx") return { ...base, kind: "html", mime: mimeFor(ext), html: await previewDocx(abs) };
    if (ext === ".xlsx") return { ...base, kind: "table", mime: mimeFor(ext), html: await previewXlsx(abs) };
    if (ext === ".pptx") return { ...base, kind: "slides", mime: mimeFor(ext), html: await previewPptx(abs) };
    if (ext === ".zip" || ext === ".epub") return { ...base, kind: "archive", mime: mimeFor(ext), html: await previewArchive(abs) };
    if (ext === ".csv" || ext === ".tsv") {
      const text = decodeBuffer(fs.readFileSync(abs)).slice(0, MAX_PREVIEW_TEXT);
      return { ...base, kind: "table", mime: mimeFor(ext), html: makeCsvTable(text, ext), text, truncated: text.length >= MAX_PREVIEW_TEXT };
    }
    if (ext === ".md" || ext === ".markdown") {
      const text = decodeBuffer(fs.readFileSync(abs)).slice(0, MAX_PREVIEW_TEXT);
      return { ...base, kind: "markdown", mime: mimeFor(ext), text, truncated: text.length >= MAX_PREVIEW_TEXT };
    }
    if (ext === ".html" || ext === ".htm") {
      const text = decodeBuffer(fs.readFileSync(abs)).slice(0, MAX_PREVIEW_TEXT);
      return { ...base, kind: "html", mime: "text/html", text, truncated: text.length >= MAX_PREVIEW_TEXT };
    }
    const language = languageFor(ext, name);
    const isText = language !== null || TEXT_EXT.has(ext) || ext === ".env" || ext === ".gitignore";
    if (isText) {
      const raw = decodeBuffer(fs.readFileSync(abs));
      let text = raw;
      if (ext === ".json") {
        try { text = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* 保留原文 */ }
      }
      const truncated = text.length > MAX_PREVIEW_TEXT;
      text = text.slice(0, MAX_PREVIEW_TEXT);
      let html: string | undefined;
      if (language && hljs.getLanguage(language)) {
        html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
      }
      return { ...base, kind: language ? "code" : "text", mime: mimeFor(ext, "text/plain"), text, html, language: language || undefined, truncated };
    }
    const head = fs.readFileSync(abs).subarray(0, 256);
    if (head.length && !head.includes(0) && st.size <= MAX_PREVIEW_TEXT) {
      const text = decodeBuffer(head);
      return { ...base, kind: "text", mime: "text/plain", text };
    }
    const hex = head.toString("hex").match(/.{1,2}/g)?.join(" ") || "";
    return { ...base, kind: "binary", mime: mimeFor(ext), text: hex };
  } catch (e: any) {
    return { ...base, kind: "binary", mime: mimeFor(ext), error: "预览失败：" + (e?.message || String(e)) };
  }
}

/** 将工具/命令事件转换为可持久化的产物记录。 */
export function artifactRecord(ev: any, turnIndex: number): ArtifactRecord {
  const p = path.resolve(String(ev.path || ""));
  return {
    id: String(ev.id || `${turnIndex}:${p}`),
    turnIndex,
    kind: ev.kind === "change" ? "change" : "artifact",
    path: p,
    name: String(ev.name || path.basename(p)),
    ext: String(ev.ext || path.extname(p).toLowerCase()),
    size: Number(ev.size || 0),
    added: ev.added === undefined ? undefined : Number(ev.added),
    removed: ev.removed === undefined ? undefined : Number(ev.removed),
    mode: ev.mode === "write" || ev.mode === "replace" ? ev.mode : undefined,
    source: String(ev.source || "tool"),
    createdAt: Date.now(),
  };
}
