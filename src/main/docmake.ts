/**
 * Word 专业文档生成：从结构化大纲直接产出带封面/目录/标题层级/表格/项目符号/
 * 提示框/页眉页脚/页码的 .docx。纯 JSZip + OOXML，不依赖 Word/WPS 安装。
 * 定位：解决"内容有了但排版像记事本"的问题——规划、内容、设计一次到位。
 */
import fs from "fs";
import path from "path";
const JSZip: any = require("jszip");

function esc(s: any): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function color(c: string, fallback = "2E6E5A"): string {
  const m = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.exec(String(c || "").trim());
  if (!m) return fallback;
  const h = m[1];
  return (h.length === 3 ? h.split("").map((x) => x + x).join("") : h).toUpperCase();
}
function mix(hex: string, whiteRatio: number): string {
  const n = parseInt(hex, 16);
  const r = Math.round(((n >> 16) & 255) * whiteRatio + 255 * (1 - whiteRatio));
  const g = Math.round(((n >> 8) & 255) * whiteRatio + 255 * (1 - whiteRatio));
  const b = Math.round((n & 255) * whiteRatio + 255 * (1 - whiteRatio));
  return [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export interface DocTable { headers: string[]; rows: string[][]; widths?: number[] }
export interface DocSection {
  heading?: string;
  level?: 1 | 2 | 3;
  text?: string;
  bullets?: string[];
  numbered?: string[];
  quote?: string;
  callout?: string;
  table?: DocTable;
  page_break?: boolean;
}
export interface DocSpec {
  path: string;
  title: string;
  subtitle?: string;
  author?: string;
  date?: string;
  accent?: string;
  /** 封面页，默认 true */
  cover?: boolean;
  /** 自动目录域（Word/WPS 打开后右键更新域），默认 true */
  toc?: boolean;
  header?: string;
  footer?: string;
  sections: DocSection[];
}

interface ParaOpts {
  style?: string; size?: number; bold?: boolean; italic?: boolean; color?: string;
  align?: "left" | "center" | "right"; numId?: number; shade?: string;
  borderLeft?: string; indent?: number; before?: number; after?: number;
}

function para(text: string, o: ParaOpts = {}): string {
  const pPr: string[] = [];
  if (o.style) pPr.push(`<w:pStyle w:val="${esc(o.style)}"/>`);
  if (o.align) pPr.push(`<w:jc w:val="${o.align}"/>`);
  if (o.numId) pPr.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${o.numId}"/></w:numPr>`);
  if (o.indent) pPr.push(`<w:ind w:left="${o.indent}"/>`);
  if (o.before !== undefined || o.after !== undefined) {
    pPr.push(`<w:spacing${o.before !== undefined ? ` w:before="${o.before}"` : ""}${o.after !== undefined ? ` w:after="${o.after}"` : ""}/>`);
  }
  if (o.shade || o.borderLeft) {
    pPr.push(`<w:shd w:val="clear" w:color="auto"${o.shade ? ` w:fill="${o.shade}"` : ""}/>`);
    if (o.borderLeft) pPr.push(`<w:pBdr><w:left w:val="single" w:sz="24" w:space="8" w:color="${o.borderLeft}"/></w:pBdr>`);
  }
  const rPr: string[] = [];
  if (o.size) rPr.push(`<w:sz w:val="${Math.round(o.size * 2)}"/><w:szCs w:val="${Math.round(o.size * 2)}"/>`);
  if (o.bold) rPr.push("<w:b/><w:bCs/>");
  if (o.italic) rPr.push("<w:i/>");
  if (o.color) rPr.push(`<w:color w:val="${o.color}"/>`);
  const run = `<w:r>${rPr.length ? `<w:rPr>${rPr.join("")}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
  return `<w:p>${pPr.length ? `<w:pPr>${pPr.join("")}</w:pPr>` : ""}${run}</w:p>`;
}

function tableXml(t: DocTable, accent: string): string {
  const headers = (t.headers || []).map(String);
  const n = Math.max(1, headers.length);
  const width = Math.floor(9360 / n);
  const widths = t.widths && t.widths.length === n
    ? t.widths.map((w) => Math.round(9360 * w / t.widths!.reduce((a, b) => a + b, 0)))
    : new Array(n).fill(width);
  const cell = (text: string, w: number, head: boolean, alt: boolean) =>
    `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${head ? `<w:shd w:fill="${accent}"/>` : alt ? '<w:shd w:fill="F4F7F5"/>' : ""}</w:tcPr>`
    + para(text, { size: 10, bold: head, color: head ? "FFFFFF" : "26302B", after: 0 }) + "</w:tc>";
  const row = (cells: string[], head: boolean, alt: boolean) =>
    `<w:tr>${head ? '<w:trPr><w:tblHeader/></w:trPr>' : ""}${cells.map((c, i) => cell(c, widths[i], head, alt)).join("")}</w:tr>`;
  const body = [row(headers, true, false), ...(t.rows || []).slice(0, 200).map((r, i) => row(headers.map((_, j) => String(r?.[j] ?? "")), false, i % 2 === 1))].join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/><w:tblBorders>`
    + ["top", "left", "bottom", "right", "insideH", "insideV"].map((x) => `<w:${x} w:val="single" w:sz="4" w:color="D8E0DC"/>`).join("")
    + `</w:tblBorders><w:tblCellMar><w:top w:w="80" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>`
    + `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>${body}</w:tbl>`;
}

const STYLES = (accent: string) => {
  const h = (n: number) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>`
    + `<w:pPr><w:outlineLvl w:val="${n - 1}"/><w:spacing w:before="${[320, 260, 200][n - 1]}" w:after="120"/><w:keepNext/></w:pPr>`
    + `<w:rPr><w:rFonts w:eastAsia="微软雅黑"/><w:b/><w:color w:val="${n === 1 ? accent : "26302B"}"/><w:sz w:val="${[32, 28, 24][n - 1]}"/></w:rPr></w:style>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="120"/></w:pPr><w:rPr><w:rFonts w:eastAsia="微软雅黑"/><w:b/><w:color w:val="${accent}"/><w:sz w:val="88"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:color w:val="5E6E66"/><w:sz w:val="36"/></w:rPr></w:style>
${h(1)}${h(2)}${h(3)}
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="420"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="480"/><w:spacing w:before="160" w:after="160"/></w:pPr><w:rPr><w:i/><w:color w:val="${accent}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="${accent}"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>
</w:styles>`;
};

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="260"/></w:pPr></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="260"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

/** 页眉/页脚：PAGE 域会由 Word/WPS 自动更新 */
function headerFooter(text: string, page: boolean): string {
  const p = para(text, { size: 9, color: "8A948E", align: page ? "right" : "left", after: 0 });
  const field = page
    ? `<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${p}${field}</w:hdr>`;
}

export async function docCreate(spec: DocSpec): Promise<{ file: string; sections: number; paragraphs: number }> {
  if (!spec.sections?.length) throw new Error("sections 不能为空：至少给一个章节");
  const accent = color(spec.accent || "2E6E5A");
  const light = mix(accent, 0.1);
  const body: string[] = [];
  let paragraphs = 0;
  const add = (xml: string) => { body.push(xml); paragraphs++; };

  if (spec.cover !== false) {
    add(para("", { after: 1600 }));
    add(para(spec.title || "未命名文档", { style: "Title", align: "center", after: 240 }));
    if (spec.subtitle) add(para(spec.subtitle, { style: "Subtitle", align: "center", after: 600 }));
    add(para(" ", { size: 10, align: "center", after: 800 }));
    const who = [spec.author, spec.date || new Date().toLocaleDateString("zh-CN")].filter(Boolean).join("  ·  ");
    add(para(who, { size: 11, color: "6B7770", align: "center" }));
    add(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
  }
  if (spec.toc !== false) {
    add(para("目录", { style: "TOCHeading" }));
    add(`<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>打开后在目录上右键「更新域」即可生成页码</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`);
    add(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
  }

  for (const s of spec.sections) {
    if (s.page_break) add(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
    if (s.heading) add(para(s.heading, { style: `Heading${Math.min(3, Math.max(1, s.level || 1))}` }));
    if (s.text) add(para(s.text));
    for (const b of s.bullets || []) add(para(String(b), { style: "ListParagraph", numId: 1 }));
    for (const b of s.numbered || []) add(para(String(b), { style: "ListParagraph", numId: 2 }));
    if (s.quote) add(para("“" + s.quote + "”", { style: "Quote" }));
    if (s.callout) add(para(s.callout, { shade: light, borderLeft: accent, indent: 180, before: 120, after: 160 }));
    if (s.table) { body.push(tableXml(s.table, accent)); paragraphs++; }
  }

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join("")}
<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/>
<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;

  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file("word/document.xml", document);
  zip.file("word/styles.xml", STYLES(accent));
  zip.file("word/numbering.xml", NUMBERING);
  zip.file("word/header1.xml", headerFooter(spec.header || spec.title, false));
  zip.file("word/footer1.xml", headerFooter(spec.footer || "竹影清风 AI 工作台", true));
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`);
  zip.file("docProps/core.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(spec.title)}</dc:title><dc:subject>${esc(spec.subtitle || "")}</dc:subject><dc:creator>${esc(spec.author || "竹影清风 AI 工作台")}</dc:creator><cp:lastModifiedBy>${esc(spec.author || "竹影清风 AI 工作台")}</cp:lastModifiedBy></cp:coreProperties>`);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.mkdirSync(path.dirname(spec.path), { recursive: true });
  fs.writeFileSync(spec.path, buf);
  return { file: spec.path, sections: spec.sections.length, paragraphs };
}
