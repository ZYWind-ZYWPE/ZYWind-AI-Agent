/**
 * 办公场景深度适配：PPT / Word / Excel 的结构化读取与精确修改。
 * 全部基于 JSZip 直接操作 OOXML，不依赖 Office/WPS 安装，不破坏原有样式、公式与排版。
 *
 * 读取：officeReadText(file, ext) → 带 [Sheet名!A1]、[幻灯片N] 定位的纯文本，供模型理解。
 * 修改：officeEdit(file, ops) → 按「精确文本 / 单元格坐标 / 幻灯片文本」替换，保留格式。
 */
import fs from "fs";
import path from "path";

const JSZip: any = require("jszip");

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function encodeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function attr(tag: string, name: string): string {
  const m = new RegExp("\\b" + name + '="([^"]*)"').exec(tag);
  return m ? decodeXml(m[1]) : "";
}
function colToNum(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n;
}
function numToCol(n: number): string {
  let s = "";
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Excel sheet 名 → zip 内路径 */
async function sheetMap(zip: any): Promise<Array<{ name: string; target: string }>> {
  const rels = new Map<string, string>();
  const relFile = zip.file("xl/_rels/workbook.xml.rels");
  if (relFile) {
    const xml = await relFile.async("string");
    for (const m of xml.matchAll(/<Relationship\b[^>]*\/?>(?:<\/Relationship>)?/gi)) {
      rels.set(attr(m[0], "Id"), attr(m[0], "Target"));
    }
  }
  const wbFile = zip.file("xl/workbook.xml");
  const wbXml = wbFile ? await wbFile.async("string") : "";
  const defs: Array<{ name: string; target: string }> = [];
  for (const m of wbXml.matchAll(/<sheet\b[^>]*\/?>(?:<\/sheet>)?/gi)) {
    let target = rels.get(attr(m[0], "r:id")) || "";
    if (target && !target.startsWith("/") && !target.startsWith("xl/")) target = "xl/" + target.replace(/^\.\//, "");
    if (target.startsWith("/")) target = target.slice(1);
    defs.push({ name: attr(m[0], "name") || `Sheet${defs.length + 1}`, target });
  }
  if (!defs.length) {
    const names = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort();
    names.forEach((target, i) => defs.push({ name: `Sheet${i + 1}`, target }));
  }
  return defs;
}

/** XLSX → 纯文本（带 [Sheet!A1] 坐标，便于模型精确引用单元格） */
async function readXlsx(file: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const shared: string[] = [];
  const sf = zip.file("xl/sharedStrings.xml");
  if (sf) {
    const xml = await sf.async("string");
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/gi)) {
      shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map((x) => decodeXml(x[1])).join(""));
    }
  }
  const sheets = await sheetMap(zip);
  const out: string[] = [];
  for (const sheet of sheets) {
    const f = zip.file(sheet.target);
    if (!f) continue;
    out.push(`=== 工作表：${sheet.name} ===`);
    const xml = await f.async("string");
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const parts: string[] = [];
      for (const cm of rowMatch[1].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const tag = "<c" + cm[1] + ">";
        const ref = attr(tag, "r");
        const type = attr(tag, "t");
        const body = cm[2] || "";
        let value = "";
        if (type === "inlineStr") value = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map((x) => decodeXml(x[1])).join("");
        else {
          const v = /<v[^>]*>([\s\S]*?)<\/v>/i.exec(body)?.[1];
          if (v !== undefined) { const raw = decodeXml(v); value = type === "s" ? (shared[Number(raw)] ?? "") : raw; }
        }
        const fm = /<f[^>]*>([\s\S]*?)<\/f>/i.exec(body);
        if (fm) value += ` [公式: ${decodeXml(fm[1])}]`;
        if (value) parts.push(`${ref}=${value}`);
      }
      if (parts.length) out.push(parts.join(" | "));
    }
  }
  return out.join("\n");
}

/** PPTX → 纯文本（按幻灯片编号，保留文本框顺序） */
async function readPptx(file: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)/i)?.[1] || 0) - Number(b.match(/slide(\d+)/i)?.[1] || 0));
  const out: string[] = [];
  for (const name of names) {
    const xml = await zip.file(name)!.async("string");
    const texts: string[] = [];
    // 按 shape 分组，每个文本框一行
    for (const sp of xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/gi)) {
      const t = [...sp[1].matchAll(/<a:t>([\s\S]*?)<\/a:t>/gi)].map((m) => decodeXml(m[1])).join("");
      if (t.trim()) texts.push(t);
    }
    if (!texts.length) texts.push(...[...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/gi)].map((m) => decodeXml(m[1])));
    const no = name.match(/slide(\d+)/i)?.[1] || "?";
    out.push(`=== 幻灯片 ${no} ===\n` + texts.join("\n"));
  }
  return out.join("\n");
}

/** DOCX → 纯文本（mammoth，保留段落） */
async function readDocx(file: string): Promise<string> {
  const mammoth: any = require("mammoth");
  const data = await mammoth.extractRawText({ path: file });
  return String(data.value || "");
}

export async function officeReadText(file: string, ext: string): Promise<string> {
  const e = String(ext).toLowerCase();
  if (e === ".xlsx" || e === ".xlsm") return readXlsx(file);
  if (e === ".pptx") return readPptx(file);
  if (e === ".docx") return readDocx(file);
  throw new Error("不支持的办公文档格式：" + e);
}

export interface OfficeOp {
  /** 精确文本替换（优先在文档全部文本节点里查找，保留原格式） */
  find?: string;
  replace?: string;
  /** Excel 单元格：{sheet:"Sheet1", cell:"B3", value:"新值"} */
  sheet?: string;
  cell?: string;
  value?: string;
  /** PowerPoint 幻灯片文本替换：{slide:2, find:"旧", replace:"新"} */
  slide?: number;
}

export interface OfficeEditResult {
  changed: number;
  detail: string;
}

/**
 * 修改办公文档。三种操作：
 * 1. {find, replace}               —— 全局文本替换（docx/xlsx/pptx 通用，保留原 run 样式）
 * 2. {sheet, cell, value}          —— 精确写 Excel 单元格（保留样式/公式之外的结构）
 * 3. {slide, find, replace}        —— 只改指定幻灯片文本
 */
export async function officeEdit(file: string, ops: OfficeOp[]): Promise<OfficeEditResult> {
  const ext = path.extname(file).toLowerCase();
  if (![".docx", ".xlsx", ".xlsm", ".pptx"].includes(ext)) throw new Error("不支持修改 " + ext);
  if (!Array.isArray(ops) || !ops.length) throw new Error("ops 不能为空");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  let changed = 0;
  const notes: string[] = [];
  const textTag = ext === ".docx" ? /(<w:t[^>]*>)([\s\S]*?)(<\/w:t>)/gi
    : ext === ".pptx" ? /(<a:t>)([\s\S]*?)(<\/a:t>)/gi
    : null;

  // 文本替换：逐节点匹配 find（允许跨节点时退化为「同 run 内」替换，保证安全）
  const findOps = ops.filter((o) => o.find !== undefined && String(o.find).length);
  if (findOps.length) {
    if (ext === ".xlsx") {
      // Excel：共享字符串 + 内联字符串都要替换
      const targets = Object.keys(zip.files).filter((n) => /^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/i.test(n));
      for (const name of targets) {
        let xml = await zip.file(name)!.async("string");
        const before = xml;
        xml = xml.replace(/(<t[^>]*>)([\s\S]*?)(<\/t>)/gi, (m: string, a: string, body: string) => {
          let v = decodeXml(body);
          for (const op of findOps) {
            const f = String(op.find), r = String(op.replace ?? "");
            if (op.slide === undefined && v.includes(f)) { v = v.split(f).join(r); changed++; }
          }
          return a + encodeXml(v) + "</t>";
        });
        if (xml !== before) { zip.file(name, xml); notes.push(name); }
      }
    } else {
      const targets = Object.keys(zip.files).filter((n) =>
        ext === ".docx" ? /^word\/(document|header\d*|footer\d*)\.xml$/i.test(n)
          : /^ppt\/slides\/slide\d+\.xml$/i.test(n));
      for (const name of targets) {
        const slideNo = Number(name.match(/slide(\d+)/i)?.[1] || 0);
        let xml = await zip.file(name)!.async("string");
        const before = xml;
        xml = xml.replace(textTag!, (m: string, a: string, body: string, c: string) => {
          let v = decodeXml(body);
          for (const op of findOps) {
            if (op.slide !== undefined && ext === ".pptx" && op.slide !== slideNo) continue;
            const f = String(op.find), r = String(op.replace ?? "");
            if (v.includes(f)) { v = v.split(f).join(r); changed++; }
          }
          return a + encodeXml(v) + c;
        });
        if (xml !== before) { zip.file(name, xml); notes.push(name); }
      }
    }
  }

  // Excel 单元格精确写入
  const cellOps = ops.filter((o) => o.cell && o.value !== undefined);
  if (cellOps.length && (ext === ".xlsx" || ext === ".xlsm")) {
    const sheets = await sheetMap(zip);
    for (const op of cellOps) {
      const sh = sheets.find((s) => s.name === (op.sheet || sheets[0]?.name)) || sheets[0];
      if (!sh) { notes.push(`未找到工作表 ${op.sheet || ""}`); continue; }
      const f = zip.file(sh.target);
      if (!f) { notes.push(`未找到 ${sh.target}`); continue; }
      let xml = await f.async("string");
      const ref = String(op.cell).toUpperCase();
      const cTag = new RegExp(`(<c\\b[^>]*\\br="${ref}"[^>]*)(?:\\/>|>([\\s\\S]*?)<\\/c>)`, "i");
      const val = String(op.value ?? "");
      const isNum = /^-?\d+(\.\d+)?$/.test(val);
      if (cTag.test(xml)) {
        xml = xml.replace(cTag, (_m: string, open: string, body: string) => {
          // 去掉旧的 t 属性和公式，写新值
          let head = open.replace(/\s+t="[^"]*"/g, "");
          if (isNum) { const vb = /<v[\s\S]*?<\/v>/i; return head + ">" + (body ? body.replace(vb, `<v>${val}</v>`) : `<v>${val}</v>`) + "</c>"; }
          // 字符串：写为 inlineStr，避免动共享字符串表
          return head + ' t="inlineStr"><is><t>' + encodeXml(val) + "</t></is></c>";
        });
        changed++;
      } else {
        // 新单元格：插到合适行，简单追加到 </sheetData> 前（Excel 会自动排序显示）
        const rowNum = Number(ref.match(/\d+/)?.[1] || 1);
        const cellXml = isNum
          ? `<c r="${ref}"><v>${val}</v></c>`
          : `<c r="${ref}" t="inlineStr"><is><t>${encodeXml(val)}</t></is></c>`;
        const rowTag = new RegExp(`(<row\\b[^>]*\\br="${rowNum}"[^>]*>)([\\s\\S]*?)(<\\/row>)`, "i");
        if (rowTag.test(xml)) xml = xml.replace(rowTag, (_m: string, a: string, b: string, c: string) => a + b + cellXml + c);
        else xml = xml.replace(/<\/sheetData>/i, `<row r="${rowNum}">${cellXml}</row></sheetData>`);
        changed++;
      }
      zip.file(sh.target, xml);
      notes.push(sh.target + "!" + ref);
    }
  }

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.writeFileSync(file, buf);
  return { changed, detail: notes.length ? notes.join(", ") : "无变更" };
}
