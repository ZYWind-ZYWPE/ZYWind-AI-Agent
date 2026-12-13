/**
 * Markdown 渲染（CommonMark + GFM 常用语法全集）：
 * 标题 1-6 / setext 标题 / 段落与换行 / 分割线 / 引用（可嵌套）/ 有序无序列表（可嵌套、可混排）/
 * 任务列表 / 围栏代码（``` 与 ~~~）/ 缩进代码 / 表格（对齐）/ 加粗斜体删除线 / 行内代码 /
 * 链接、自动链接、图片 / 反斜杠转义。
 * 原始 HTML 一律转义（聊天内容不可信，不给执行入口）。
 */
import { highlightCode } from "./highlight.js";

export function esc(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 渲染前剥掉工具调用标记（标准 <tool_call> 块 + 旧版 @@TOOL 残片） */
export function stripToolMarkers(s: string): string {
  return s
    .replace(/<tool[_-]?call[^>]*>[\s\S]*?<\/\s*tool[_-]?call\s*>/gi, "")
    .replace(/<\/?\s*tool[_-]?call[^>]*>/gi, "")
    .replace(/```json[ \t]*\r?\n?[ \t]*\[\s*\][ \t]*\r?\n?```/gi, "")
    .replace(/```[^\n`]*\r?\n?[ \t]*\[[ \t,\r\n]*\][ \t]*\r?\n?```/gi, "")
    .replace(/@@TOOL[\s\S]*?@@/g, "")
    .replace(/@@TOOL[\s\S]*$/, "");
}

/** 只放行安全链接：http(s)/mailto/锚点/相对路径/image data；javascript: 等一律丢弃 */
function safeUrl(raw: string): string {
  const u = String(raw || "").trim().replace(/&amp;/g, "&");
  if (/^javascript:/i.test(u)) return "";
  if (/^(https?:\/\/|mailto:|data:image\/)/i.test(u) || u.startsWith("#") ||
      u.startsWith("/") || u.startsWith("./") || u.startsWith("../")) {
    return u.replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E");
  }
  return "";
}

/** 行内语法：代码 → 图片/链接 → 自动链接 → 强调 → 删除线 → 换行 */
function inline(src: string): string {
  if (!src) return "";
  const store: string[] = [];
  const keep = (html: string): string => `\u0000${store.push(html) - 1}\u0000`;
  let t = esc(src);
  // 反斜杠转义：\* \_ \` …
  t = t.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, (_, ch: string) => keep(esc(ch)));
  // 行内代码（支持多反引号包裹）；空的 `` / ` ` 直接丢掉 —— 正文里不该出现一个空的小方块
  t = t.replace(/(`+)([\s\S]*?)\1/g, (_, __, code: string) => (code.trim() ? keep(`<code>${code.trim()}</code>`) : ""));
  // 图片 ![alt](url "title")
  t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^)]*)&quot;)?\)/g, (_, alt: string, url: string, title?: string) => {
    const u = safeUrl(url);
    if (!u) return keep(alt || "");
    return keep(`<img src="${u}" alt="${esc(alt)}"${title ? ` title="${esc(title)}"` : ""} loading="lazy" referrerpolicy="no-referrer">`);
  });
  // 链接 [text](url "title")
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^)]*)&quot;)?\)/g, (_, text: string, url: string, title?: string) => {
    const u = safeUrl(url);
    if (!u) return keep(text);
    return keep(`<a href="${u}"${title ? ` title="${esc(title)}"` : ""} target="_blank" rel="noreferrer noopener">${text}</a>`);
  });
  // 尖括号自动链接 <https://…>
  t = t.replace(/&lt;((?:https?:\/\/|mailto:)[^\s&]+)&gt;/g,
    (_, u: string) => keep(`<a href="${u}" target="_blank" rel="noreferrer noopener">${u}</a>`));
  // 裸链接
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)\]]+)/g,
    (_, pre: string, u: string) => pre + keep(`<a href="${u}" target="_blank" rel="noreferrer noopener">${u}</a>`));
  // 强调 / 删除线
  t = t.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  t = t.replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
  t = t.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  // 硬换行（行尾两个空格）与普通换行：聊天里都按换行显示
  t = t.replace(/ {2,}\n/g, "<br>");
  t = t.replace(/\n/g, "<br>");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => store[Number(i)] ?? "");
}

/** 拆分表格行：去掉首尾竖线后按 | 分列 */
function splitRow(line: string): string[] {
  let s = String(line || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

/** GFM 表格分隔行：|---|---| 或 |:---:| 等（允许单个 -） */
function isTableSep(line: string): boolean {
  const s = String(line || "").trim();
  if (!s || s.indexOf("-") < 0 || s.indexOf("|") < 0) return false;
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(s);
}

function cellAlign(sep: string): string {
  const t = String(sep || "").trim();
  const l = t.startsWith(":"), r = t.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : "";
}

/** 这一行是不是块级语法的开头（段落遇到它就要断开） */
function isBlockStart(s: string): boolean {
  if (/^ {0,3}(#{1,6}\s|>|(`{3,}|~{3,}))/i.test(s)) return true;
  if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(s)) return true;
  if (/^ {0,3}([-*+]|\d{1,9}[.)])\s+/.test(s)) return true;
  return false;
}

function renderTable(lines: string[], start: number, out: string[]): number {
  const head = splitRow(lines[start]);
  const aligns = splitRow(lines[start + 1]).map(cellAlign);
  const rows: string[][] = [];
  let j = start + 2;
  for (; j < lines.length; j++) {
    if (!lines[j].trim() || !lines[j].includes("|")) break;
    if (isTableSep(lines[j])) break;
    const cells = splitRow(lines[j]);
    while (cells.length < head.length) cells.push("");
    rows.push(cells.slice(0, head.length));
  }
  const cell = (tag: "th" | "td", text: string, k: number): string => {
    const al = aligns[k] ? ` style="text-align:${aligns[k]}"` : "";
    return `<${tag}${al}>${inline(text)}</${tag}>`;
  };
  out.push(
    '<table class="md-table"><thead><tr>' +
    head.map((c, k) => cell("th", c, k)).join("") +
    "</tr></thead><tbody>" +
    rows.map((r) => "<tr>" + r.map((c, k) => cell("td", c, k)).join("") + "</tr>").join("") +
    "</tbody></table>",
  );
  return j;
}

/** 列表（支持嵌套、任务列表、有序列表起始编号、有序/无序混排） */
function renderList(lines: string[], start: number, out: string[]): number {
  const first = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[start])!;
  const baseIndent = first[1].length;
  const ordered = /^\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  out.push(ordered ? `<ol${startNum !== 1 ? ` start="${startNum}"` : ""}>` : "<ul>");
  let i = start;
  while (i < lines.length) {
    const m = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[i]);
    if (!m || m[1].length !== baseIndent || /^\d/.test(m[2]) !== ordered) break;
    const itemLines: string[] = [m[3]];
    i++;
    // 收集本项续行：缩进比本级深的都算（含嵌套列表）
    while (i < lines.length) {
      const ln = lines[i];
      if (!ln.trim()) {
        const nxt = lines[i + 1] || "";
        const nxtIndent = (nxt.match(/^ */) || [""])[0].length;
        if (nxt.trim() && nxtIndent > baseIndent) { itemLines.push(""); i++; continue; }
        break;
      }
      const ind = (ln.match(/^ */) || [""])[0].length;
      if (ind > baseIndent) {
        itemLines.push(ln.slice(Math.min(ind, baseIndent + 2)));
        i++;
        continue;
      }
      break;
    }
    // 任务列表 [ ] / [x]
    let check = "";
    const tm = /^\[([ xX])\]\s+([\s\S]*)$/.exec(itemLines[0]);
    if (tm) {
      check = `<input type="checkbox" disabled${tm[1].toLowerCase() === "x" ? " checked" : ""}> `;
      itemLines[0] = tm[2];
    }
    let inner = fmt(itemLines.join("\n"));
    // 紧凑列表项去掉单层 <p>，否则复选框/文字会被段落挤成两行
    if ((inner.match(/<p>/g) || []).length === 1 && /^<p>[\s\S]*<\/p>$/.test(inner)) {
      inner = inner.slice(3, -4);
    }
    out.push(`<li${check ? ' class="task"' : ""}>${check}${inner}</li>`);
    while (i < lines.length && !lines[i].trim()) i++;
  }
  out.push(ordered ? "</ol>" : "</ul>");
  return i;
}

/** 块级渲染 */
function fmt(src: string): string {
  const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 围栏代码 ``` / ~~~
    const fence = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/.exec(line);
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      const info = String(fence[2] || "").trim().split(/\s+/)[0] || "";
      const buf: string[] = [];
      i++;
      const closeRe = new RegExp("^ {0,3}" + (ch === "`" ? "`" : "~") + "{" + len + ",}\\s*$");
      while (i < lines.length && !closeRe.test(lines[i])) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      out.push(`<pre class="code"><code>${highlightCode(buf.join("\n"), info)}</code></pre>`);
      continue;
    }

    // 分割线
    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

    // ATX 标题
    const h = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const n = h[1].length;
      out.push(`<h${n}>${inline(h[2])}</h${n}>`);
      i++;
      continue;
    }

    // 引用（支持嵌套、懒续行）
    if (/^ {0,3}>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length) {
        if (/^ {0,3}>/.test(lines[i])) {
          buf.push(lines[i].replace(/^ {0,3}>\s?/, ""));
          i++;
        } else if (buf.length && lines[i].trim() && !isBlockStart(lines[i])) {
          buf.push(lines[i]);
          i++;
        } else break;
      }
      out.push(`<blockquote>${fmt(buf.join("\n"))}</blockquote>`);
      continue;
    }

    // 表格
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      i = renderTable(lines, i, out);
      continue;
    }

    // 列表
    if (/^ {0,3}([-*+]|\d{1,9}[.)])\s+/.test(line)) {
      i = renderList(lines, i, out);
      continue;
    }

    // 缩进代码块
    if (/^( {4}|\t)/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length) {
        if (/^( {4}|\t)/.test(lines[i])) { buf.push(lines[i].replace(/^( {4}|\t)/, "")); i++; continue; }
        if (!lines[i].trim() && i + 1 < lines.length && /^( {4}|\t)/.test(lines[i + 1])) { buf.push(""); i++; continue; }
        break;
      }
      out.push(`<pre class="code"><code>${highlightCode(buf.join("\n").replace(/\n+$/, ""), "")}</code></pre>`);
      continue;
    }

    // 段落（含 setext 标题）
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      if (/^ {0,3}(=+|-+)\s*$/.test(lines[i]) && buf.length) break;
      if (lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) break;
      buf.push(lines[i]);
      i++;
    }
    if (!buf.length) {
      if (i >= lines.length) break;
      buf.push(lines[i]);
      i++;
    }
    if (i < lines.length && /^ {0,3}(=+|-+)\s*$/.test(lines[i])) {
      const lvl = lines[i].trim().startsWith("=") ? 1 : 2;
      out.push(`<h${lvl}>${inline(buf.join(" "))}</h${lvl}>`);
      i++;
    } else {
      out.push(`<p>${inline(buf.join("\n"))}</p>`);
    }
  }
  return out.join("");
}

export function renderMarkdown(src: string): string {
  return fmt(cleanProse(stripToolMarkers(src || "")));
}

/**
 * 正文清洗：工具协议被抽走之后常常留下空壳 —— 空括号、孤零零的逗号、只剩几个符号的行。
 * 这些东西在界面上就是「莫名其妙的字符」，用户看到会以为对话坏了，统一清掉。
 * 只处理「纯符号」的行与空配对括号，不动正常标点。
 */
export function cleanProse(src: string): string {
  const src2 = String(src || "")
    // 空配对括号（含全角）、空方括号、空引号：协议被抽走后最典型的残渣
    .replace(/\(\s*\)|（\s*）|\[\]|【\s*】|“\s*”|"\s*"/g, "")
    // 空代码块残渣：``` 开头、里面什么都没有
    .replace(/```[ \t]*[a-zA-Z]*[ \t]*\r?\n[ \t]*\r?\n?```/g, "");
  // 整行只剩标点符号（长度 <= 3，且不含 | - 等表格/分割线字符）：直接删掉这一行
  const kept = src2
    .split(/\r?\n/)
    .filter((ln) => !/^[ \t]*[,;:、，。；：·…!?！？]{1,3}[ \t]*$/.test(ln))
    .join("\n");
  return kept.replace(/\n{3,}/g, "\n\n");
}
