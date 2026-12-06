/**
 * PPT 制作工具层：基于 JSZip 从零构建合法的 .pptx（OOXML），不依赖 Office 安装。
 * 支持版式：title 封面 / toc 目录 / content 内容 / two_col 双栏 / quote 金句 / end 结尾。
 * 同时提供向已有 .pptx 追加新页（保留原样式体系）。
 * 坐标单位 EMU（1 英寸 = 914400），页面 16:9（12192000 × 6858000）。
 */
import fs from "fs";
import path from "path";

const JSZip: any = require("jszip");

const EMU_W = 12192000;
const EMU_H = 6858000;
const SLIDE_CT = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";

function esc(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** 规范主题色：#RGB/#RRGGBB → RRGGBB */
function normColor(c: string, fallback: string): string {
  const m = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.exec(String(c || "").trim());
  if (!m) return fallback;
  const hex = m[1];
  return hex.length === 3 ? hex.split("").map((ch) => ch + ch).join("").toUpperCase() : hex.toUpperCase();
}

interface RPrOpts { size?: number; bold?: boolean; color?: string; italic?: boolean; font?: string }
/** 一段文本 run（a:r） */
function run(text: string, o: RPrOpts = {}): string {
  const rpr = `<a:rPr lang="zh-CN" altLang="en-US" sz="${Math.round((o.size || 18) * 100)}" ${o.bold ? 'b="1" ' : ""}${o.italic ? 'i="1" ' : ""}dirty="0">`
    + `<a:solidFill><a:srgbClr val="${esc(normColor(o.color || "", "1F2A26"))}"/></a:solidFill>`
    + `<a:latin typeface="${esc(o.font || "+mn-lt")}"/><a:ea typeface="${esc(o.font || "+mn-ea")}"/></a:rPr>`;
  return `<a:r>${rpr}<a:t>${esc(text)}</a:t></a:r>`;
}

interface ShapeOpts {
  id: number; name: string; x: number; y: number; w: number; h: number;
  fill?: string; /* RRGGBB 或 none */ line?: string;
  paras: string[]; /* 已生成的 <a:p>…</a:p> */
  anchor?: "t" | "ctr" | "b";
}
/** 文本框 shape（p:sp），绝对定位 */
function textBox(o: ShapeOpts): string {
  const fill = !o.fill || o.fill === "none" ? "<a:noFill/>" : `<a:solidFill><a:srgbClr val="${o.fill}"/></a:solidFill>`;
  const line = !o.line || o.line === "none" ? "<a:ln><a:noFill/></a:ln>" : `<a:ln w="12700"><a:solidFill><a:srgbClr val="${o.line}"/></a:solidFill></a:ln>`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${o.id}" name="${esc(o.name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>`
    + `<p:spPr><a:xfrm><a:off x="${Math.round(o.x)}" y="${Math.round(o.y)}"/><a:ext cx="${Math.round(o.w)}" cy="${Math.round(o.h)}"/></a:xfrm>`
    + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}${line}</p:spPr>`
    + `<p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="${o.anchor || "t"}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${o.paras.join("")}</p:txBody></p:sp>`;
}

/** 项目符号段落（•） */
function bulletPara(text: string, o: RPrOpts = {}, sub = false): string {
  const marL = sub ? 685800 : 342900;
  return `<a:p><a:pPr marL="${marL}" indent="-228600"><a:buClr><a:srgbClr val="${esc(normColor(o.color || "", "2E6E5A"))}"/></a:buClr>`
    + `<a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr>${run(text, o)}</a:p>`;
}
/** 普通段落 */
function plainPara(text: string, o: RPrOpts = {}, algn?: "l" | "ctr" | "r"): string {
  return `<a:p>${algn ? `<a:pPr algn="${algn}"/>` : ""}${run(text, o)}</a:p>`;
}

export interface PptSlideSpec {
  layout: "title" | "toc" | "content" | "two_col" | "quote" | "end"
    | "section" | "stats" | "table" | "timeline" | "image";
  title?: string;
  subtitle?: string;
  bullets?: string[];
  left?: string[];
  right?: string[];
  quote?: string;
  author?: string;
  note?: string;
  /** 眉题/导语（放在标题上方） */
  kicker?: string;
  /** stats：大数字卡片 */
  stats?: { value: string; label: string; note?: string }[];
  /** table：表格页 */
  table?: { headers: string[]; rows: string[][] };
  /** timeline：时间线页 */
  timeline?: { date: string; title: string; desc?: string }[];
  /** image：本地图片路径（png/jpg/gif/webp），自动等比缩放 */
  image?: string;
}

/** 常见位图尺寸读取（用于等比缩放，失败时按 16:9 处理） */
function imageDims(file: string): { w: number; h: number; ext: string } {
  const ext = (path.extname(file) || ".png").toLowerCase().replace(".", "");
  try {
    const b = fs.readFileSync(file);
    if (b.subarray(1, 4).toString() === "PNG") return { w: b.readUInt32BE(16) || 16, h: b.readUInt32BE(20) || 9, ext };
    if (b[0] === 0xff && b[1] === 0xd8) {
      for (let i = 2; i < Math.min(b.length - 9, 65536); ) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { w: b.readUInt16BE(i + 7) || 16, h: b.readUInt16BE(i + 5) || 9, ext };
        }
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) { i += 2; continue; }
        const len = b.readUInt16BE(i + 2) || 2;
        i += 2 + len;
      }
    }
    if (b.subarray(0, 3).toString() === "GIF") return { w: b.readUInt16LE(6) || 16, h: b.readUInt16LE(8) || 9, ext };
  } catch { /* 读不到就按默认比例 */ }
  return { w: 16, h: 9, ext };
}

interface SlideCtx { page?: number; total?: number; footer?: string; imageRel?: string; imagePath?: string }

export interface PptCreateSpec {
  path: string;
  title: string;
  author?: string;
  /** 主色（#RRGGBB），默认深青绿 */
  accent?: string;
  slides: PptSlideSpec[];
}

function colFor(layout: PptSlideSpec["layout"], accent: string): { bg: string; fg: string; sub: string } {
  if (layout === "title" || layout === "end") return { bg: accent, fg: "FFFFFF", sub: "E8F2EE" };
  return { bg: "FFFFFF", fg: "1F2A26", sub: "5E6E66" };
}

/** 生成单页 slide XML */
function slideXml(spec: PptSlideSpec, accent: string, ctx: SlideCtx = {}): string {
  const c = colFor(spec.layout, accent);
  const sps: string[] = [];
  let nextId = 2;
  const nid = () => nextId++;
  const kicker = (y: number) => spec.kicker
    ? textBox({ id: nid(), name: "Kicker", x: 685800, y, w: EMU_W - 1371600, h: 320000, paras: [plainPara(spec.kicker, { size: 12, bold: true, color: accent })] })
    : "";
  const num = parseInt(accent, 16);
  const light = [0, 8, 16].map((s) => Math.round(((num >> s) & 255) * 0.14 + 255 * 0.86).toString(16).padStart(2, "0")).join("").toUpperCase();

  if (spec.layout === "title") {
    // 主色满版背景 + 大标题居中 + 副标题
    sps.push(textBox({ id: nid(), name: "Bg", x: 0, y: 0, w: EMU_W, h: EMU_H, fill: accent, paras: [plainPara("", { color: accent })] }));
    sps.push(textBox({ id: nid(), name: "Title", x: 1143000, y: 2400300, w: EMU_W - 2286000, h: 1600200, paras: [plainPara(spec.title || "", { size: 40, bold: true, color: c.fg }, "ctr")], anchor: "ctr" }));
    if (spec.subtitle) sps.push(textBox({ id: nid(), name: "Subtitle", x: 1600200, y: 4114800, w: EMU_W - 3200400, h: 914400, paras: [plainPara(spec.subtitle, { size: 18, color: c.sub }, "ctr")], anchor: "t" }));
  } else if (spec.layout === "toc") {
    sps.push(textBox({ id: nid(), name: "Title", x: 914400, y: 685800, w: 6400800, h: 914400, paras: [plainPara(spec.title || "目录", { size: 30, bold: true, color: accent })] }));
    sps.push(textBox({ id: nid(), name: "Bar", x: 914400, y: 1600200, w: 1143000, h: 76200, fill: accent, paras: [] }));
    const items = (spec.bullets || []).slice(0, 10);
    const half = Math.ceil(items.length / 2);
    const mk = (arr: string[], x: number): string[] => arr.map((b, i) => bulletPara(b, { size: 16, color: "333D38" }, false));
    sps.push(textBox({ id: nid(), name: "Col1", x: 914400, y: 2057400, w: 5029200, h: 4114800, paras: mk(items.slice(0, half), 914400) }));
    if (items.length > half) sps.push(textBox({ id: nid(), name: "Col2", x: 6400800, y: 2057400, w: 5029200, h: 4114800, paras: mk(items.slice(half), 6400800) }));
  } else if (spec.layout === "content") {
    sps.push(textBox({ id: nid(), name: "Bar", x: 0, y: 0, w: 91440, h: EMU_H, fill: accent, paras: [] }));
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 548640, w: EMU_W - 1371600, h: 914400, paras: [plainPara(spec.title || "", { size: 28, bold: true, color: accent })] }));
    const bullets = (spec.bullets || []).slice(0, 14);
    const paras = bullets.map((b, i) => {
      const sub = b.startsWith("  ") || b.startsWith("　");
      return bulletPara(b.trim(), { size: sub ? 15 : 17, color: "2A3530" }, sub);
    });
    sps.push(textBox({ id: nid(), name: "Body", x: 914400, y: 1828800, w: EMU_W - 1828800, h: EMU_H - 2286000, paras: paras.length ? paras : [plainPara("", {})] }));
  } else if (spec.layout === "two_col") {
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 548640, w: EMU_W - 1371600, h: 914400, paras: [plainPara(spec.title || "", { size: 28, bold: true, color: accent })] }));
    const mk = (arr: string[]) => (arr || []).slice(0, 8).map((b) => bulletPara(b, { size: 15, color: "2A3530" }));
    sps.push(textBox({ id: nid(), name: "Left", x: 685800, y: 1828800, w: 5257800, h: 4343400, paras: mk(spec.left || []) }));
    sps.push(textBox({ id: nid(), name: "Right", x: 6248400, y: 1828800, w: 5257800, h: 4343400, paras: mk(spec.right || []) }));
  } else if (spec.layout === "quote") {
    sps.push(textBox({ id: nid(), name: "Mark", x: 685800, y: 914400, w: 1371600, h: 1143000, paras: [plainPara("“", { size: 66, bold: true, color: accent })] }));
    sps.push(textBox({ id: nid(), name: "Quote", x: 1143000, y: 2057400, w: EMU_W - 2286000, h: 2514600, paras: [plainPara(spec.quote || "", { size: 26, italic: true, color: "26302B" })], anchor: "ctr" }));
    if (spec.author) sps.push(textBox({ id: nid(), name: "Author", x: 1143000, y: 4937760, w: EMU_W - 2286000, h: 685800, paras: [plainPara("—— " + spec.author, { size: 15, color: "6B7770" }, "r")] }));
  } else if (spec.layout === "end") {
    sps.push(textBox({ id: nid(), name: "Bg", x: 0, y: 0, w: EMU_W, h: EMU_H, fill: accent, paras: [plainPara("", { color: accent })] }));
    sps.push(textBox({ id: nid(), name: "Title", x: 1143000, y: 2514600, w: EMU_W - 2286000, h: 1371600, paras: [plainPara(spec.title || "谢谢观看", { size: 44, bold: true, color: c.fg }, "ctr")], anchor: "ctr" }));
    if (spec.subtitle) sps.push(textBox({ id: nid(), name: "Subtitle", x: 1600200, y: 4114800, w: EMU_W - 3200400, h: 914400, paras: [plainPara(spec.subtitle, { size: 16, color: c.sub }, "ctr")] }));
  } else if (spec.layout === "section") {
    sps.push(textBox({ id: nid(), name: "Bg", x: 0, y: 0, w: EMU_W, h: EMU_H, fill: accent, paras: [plainPara("", { color: accent })] }));
    sps.push(textBox({ id: nid(), name: "Index", x: 914400, y: 1300000, w: 2286000, h: 1200000, paras: [plainPara(spec.subtitle || "01", { size: 72, bold: true, color: "FFFFFF" })] }));
    sps.push(textBox({ id: nid(), name: "Bar", x: 914400, y: 2680000, w: 1371600, h: 76200, fill: "FFFFFF", paras: [] }));
    sps.push(textBox({ id: nid(), name: "Title", x: 914400, y: 2920000, w: EMU_W - 1828800, h: 1200000, paras: [plainPara(spec.title || "章节", { size: 38, bold: true, color: "FFFFFF" })] }));
    if (spec.kicker) sps.push(textBox({ id: nid(), name: "Desc", x: 914400, y: 4200000, w: EMU_W - 1828800, h: 700000, paras: [plainPara(spec.kicker, { size: 16, color: "E8F2EE" })] }));
  } else if (spec.layout === "stats") {
    sps.push(kicker(365760));
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 640080, w: EMU_W - 1371600, h: 800000, paras: [plainPara(spec.title || "核心数据", { size: 28, bold: true, color: accent })] }));
    const cards = (spec.stats || []).slice(0, 4);
    const n = Math.max(1, cards.length);
    const gap = 228600;
    const w = Math.floor((EMU_W - 1371600 - gap * (n - 1)) / n);
    cards.forEach((s, i) => {
      const x = 685800 + i * (w + gap);
      sps.push(textBox({ id: nid(), name: "Card" + i, x, y: 2011680, w, h: 3200400, fill: light, paras: [
        plainPara(s.value, { size: 36, bold: true, color: accent }, "ctr"),
        plainPara(s.label, { size: 15, bold: true, color: "26302B" }, "ctr"),
        ...(s.note ? [plainPara(s.note, { size: 11, color: "6B7770" }, "ctr")] : []),
      ], anchor: "ctr" }));
    });
  } else if (spec.layout === "table") {
    sps.push(kicker(365760));
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 640080, w: EMU_W - 1371600, h: 800000, paras: [plainPara(spec.title || "数据明细", { size: 28, bold: true, color: accent })] }));
    const headers = (spec.table?.headers || []).slice(0, 6);
    const rows = (spec.table?.rows || []).slice(0, 8);
    const nc = Math.max(1, headers.length);
    const cw = Math.floor((EMU_W - 1371600) / nc);
    const rh = Math.floor(3600000 / (rows.length + 1));
    const y0 = 1600200;
    headers.forEach((h, i) => sps.push(textBox({ id: nid(), name: "TH" + i, x: 685800 + i * cw, y: y0, w: cw, h: rh, fill: accent,
      paras: [plainPara(h, { size: 14, bold: true, color: "FFFFFF" }, "ctr")], anchor: "ctr" })));
    rows.forEach((r, ri) => headers.forEach((_, ci) => sps.push(textBox({ id: nid(), name: `TD${ri}_${ci}`, x: 685800 + ci * cw, y: y0 + (ri + 1) * rh, w: cw, h: rh,
      fill: ri % 2 === 1 ? light : "FFFFFF", paras: [plainPara(String(r?.[ci] ?? ""), { size: 13, color: "2A3530" }, "ctr")], anchor: "ctr" }))));
  } else if (spec.layout === "timeline") {
    sps.push(kicker(365760));
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 640080, w: EMU_W - 1371600, h: 800000, paras: [plainPara(spec.title || "时间线", { size: 28, bold: true, color: accent })] }));
    const items = (spec.timeline || []).slice(0, 6);
    sps.push(textBox({ id: nid(), name: "Line", x: 1400000, y: 1730000, w: 50000, h: 4100000, fill: light, paras: [] }));
    items.forEach((it, i) => {
      const y = 1760000 + i * Math.floor(4000000 / Math.max(1, items.length));
      sps.push(textBox({ id: nid(), name: "Dot" + i, x: 1290000, y: y + 80000, w: 230000, h: 230000, fill: accent, paras: [] }));
      sps.push(textBox({ id: nid(), name: "Date" + i, x: 1700000, y, w: 2000000, h: 400000, paras: [plainPara(it.date, { size: 14, bold: true, color: accent })] }));
      sps.push(textBox({ id: nid(), name: "Item" + i, x: 1700000, y: y + 360000, w: EMU_W - 2600000, h: 620000,
        paras: [plainPara(it.title, { size: 17, bold: true, color: "26302B" }), ...(it.desc ? [plainPara(it.desc, { size: 12, color: "6B7770" })] : [])] }));
    });
  } else if (spec.layout === "image") {
    sps.push(kicker(365760));
    sps.push(textBox({ id: nid(), name: "Title", x: 685800, y: 640080, w: EMU_W - 1371600, h: 800000, paras: [plainPara(spec.title || "图片", { size: 28, bold: true, color: accent })] }));
    const dims = ctx.imagePath ? imageDims(ctx.imagePath) : { w: 16, h: 9, ext: "png" };
    const bx = 685800, by = 1550000, bw = EMU_W - 1371600, bh = EMU_H - 2200000;
    const scale = Math.min(bw / dims.w, bh / dims.h);
    const w = Math.max(1, Math.round(dims.w * scale)), h = Math.max(1, Math.round(dims.h * scale));
    const x = Math.round(bx + (bw - w) / 2), y = Math.round(by + (bh - h) / 2);
    if (ctx.imageRel) {
      sps.push(`<p:pic><p:nvPicPr><p:cNvPr id="${nid()}" name="Picture"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>`
        + `<p:blipFill><a:blip r:embed="${ctx.imageRel}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`
        + `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);
    }
    if (spec.bullets?.length) {
      sps.push(textBox({ id: nid(), name: "Caption", x: 685800, y: EMU_H - 640000, w: EMU_W - 1371600, h: 400000,
        paras: [plainPara(spec.bullets.slice(0, 2).join("  ·  "), { size: 12, color: "6B7770" }, "ctr")] }));
    }
  }
  if (spec.note) {
    sps.push(textBox({ id: nid(), name: "Note", x: 685800, y: EMU_H - 640000, w: EMU_W - 2100000, h: 400000, paras: [plainPara(spec.note, { size: 10, color: "8A948E" }, "r")] }));
  }
  if (!["title", "end", "section"].includes(String(spec.layout))) {
    if (ctx.footer) sps.push(textBox({ id: nid(), name: "Footer", x: 685800, y: EMU_H - 420000, w: 7000000, h: 300000, paras: [plainPara(ctx.footer, { size: 9, color: "A6B0AA" })] }));
    if (ctx.page) sps.push(textBox({ id: nid(), name: "Page", x: EMU_W - 1500000, y: EMU_H - 420000, w: 800000, h: 300000, paras: [plainPara(String(ctx.page).padStart(2, "0") + (ctx.total ? " / " + String(ctx.total).padStart(2, "0") : ""), { size: 9, color: "A6B0AA" }, "r")] }));
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`
    + `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sps.join("")}</p:spTree></p:cSld>`
    + `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ZYWind"><a:themeElements>
<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="1F2A26"/></a:dk2><a:lt2><a:srgbClr val="E8F2EE"/></a:lt2>
<a:accent1><a:srgbClr val="2E6E5A"/></a:accent1><a:accent2><a:srgbClr val="4C8DFF"/></a:accent2><a:accent3><a:srgbClr val="8B5CF6"/></a:accent3>
<a:accent4><a:srgbClr val="D97706"/></a:accent4><a:accent5><a:srgbClr val="0E7490"/></a:accent5><a:accent6><a:srgbClr val="BE185D"/></a:accent6>
<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="50000"/><a:satMod val="300000"/></a:schemeClr></a:gs><a:gs pos="35000"><a:schemeClr val="phClr"><a:tint val="37000"/><a:satMod val="300000"/></a:schemeClr></a:gs><a:gs pos="100000"><a:schemeClr val="phClr"><a:tint val="15000"/><a:satMod val="350000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="1"/></a:gradFill>
<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:shade val="51000"/><a:satMod val="130000"/></a:schemeClr></a:gs><a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="90000"/><a:satMod val="130000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="0"/></a:gradFill></a:fillStyleLst>
<a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"><a:shade val="95000"/><a:satMod val="105000"/></a:schemeClr></a:solidFill></a:ln>
<a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>
<a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst><a:outerShdw blurRad="40000" dist="20000" dir="5400000" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="38000"/></a:srgbClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>
<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="40000"/><a:satMod val="350000"/></a:schemeClr></a:gs><a:gs pos="40000"><a:schemeClr val="phClr"><a:tint val="45000"/><a:shade val="99000"/><a:satMod val="350000"/></a:schemeClr></a:gs><a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="20000"/><a:satMod val="255000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="0"/></a:gradFill>
<a:solidFill><a:schemeClr val="phClr"><a:shade val="95000"/></a:schemeClr></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

const CONTENT_TYPES_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`;

/** 从零创建 .pptx */
export async function pptCreate(spec: PptCreateSpec): Promise<{ slides: number; file: string }> {
  if (!spec.slides?.length) throw new Error("slides 不能为空：至少给一页（通常 title + content… + end）");
  // 已存在的文件不静默覆盖：模型常把「继续加页」误写成重新创建，一覆盖整份稿子就没了
  if (fs.existsSync(spec.path) && fs.statSync(spec.path).size > 0) {
    throw new Error("目标文件已存在，已拒绝覆盖。要加页请用 ppt_add_slide；要整体重做请先用 delete_file 删除旧文件");
  }
  const accent = normColor(spec.accent || "2E6E5A", "2E6E5A");
  const zip = new JSZip();
  const n = spec.slides.length;

  const ctOverrides: string[] = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
  ];
  const presSlideRels: string[] = [];
  const sldIdLst: string[] = [];
  const mediaExts = new Set<string>();
  for (let i = 0; i < n; i++) {
    const sl = spec.slides[i];
    let imageRel = "";
    let imagePath = "";
    let storedExt = "";
    if (sl.layout === "image" && sl.image && fs.existsSync(sl.image)) {
      const d = imageDims(sl.image);
      const ext = /^(png|jpe?g|gif|webp|bmp)$/i.test(d.ext) ? d.ext.replace(/^jpeg$/i, "jpg").toLowerCase() : "png";
      zip.file(`ppt/media/image${i + 1}.${ext}`, fs.readFileSync(sl.image));
      mediaExts.add(ext);
      storedExt = ext;
      imageRel = "rId2";
      imagePath = sl.image;
    }
    zip.file(`ppt/slides/slide${i + 1}.xml`, slideXml(sl, accent, { page: i + 1, total: n, footer: spec.author || "", imageRel, imagePath }));
    const imgRel = imageRel
      ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${i + 1}.${storedExt || "png"}"/>`
      : "";
    zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${imgRel}</Relationships>`);
    ctOverrides.push(`<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="${SLIDE_CT}"/>`);
    presSlideRels.push(`<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`);
    sldIdLst.push(`<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`);
  }

  const mediaDefaults = [...mediaExts].map((e) => `<Default Extension="${e}" ContentType="image/${e === "jpg" ? "jpeg" : e}"/>`).join("");
  zip.file("[Content_Types].xml",
    CONTENT_TYPES_HEAD + mediaDefaults + ctOverrides.join("")
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  zip.file("_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file("docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(spec.title)}</dc:title><dc:creator>${esc(spec.author || "竹影清风AI工作台")}</dc:creator><cp:lastModifiedBy>${esc(spec.author || "竹影清风AI工作台")}</cp:lastModifiedBy></cp:coreProperties>`);
  zip.file("ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst><p:sldSz cx="${EMU_W}" cy="${EMU_H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${presSlideRels.join("")}<Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>`);
  zip.file("ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`);
  zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`);
  zip.file("ppt/slideLayouts/slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="空白"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
  zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`);
  zip.file("ppt/theme/theme1.xml", THEME_XML);

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  writeAtomic(spec.path, buf);
  return { slides: n, file: spec.path };
}

/** 先写临时文件再替换：生成失败不会留下半截文件；文件被 Office 占用时给出可读提示 */
function writeAtomic(file: string, buf: Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
  } catch (e: any) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    if (["EBUSY", "EPERM", "EACCES"].includes(String(e?.code || ""))) {
      throw new Error("文件被其它程序占用（可能正在 PowerPoint 中打开），请关闭该文件后重试");
    }
    throw e;
  }
}

/** 向已有 .pptx 追加一页（不动原有页，保留其样式体系） */
export async function pptAppendSlide(file: string, spec: PptSlideSpec, accent?: string): Promise<{ index: number }> {
  if (!fs.existsSync(file)) throw new Error("文件不存在：" + file);
  let zip: any;
  try {
    zip = await JSZip.loadAsync(fs.readFileSync(file));
  } catch {
    throw new Error("不是有效的 .pptx（无法解析压缩包），请确认文件未损坏、未加密");
  }
  const nums = Object.keys(zip.files)
    .map((n) => Number(n.match(/^ppt\/slides\/slide(\d+)\.xml$/i)?.[1] || 0))
    .filter((x) => x > 0);
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  // 主题色：优先取母版主题 accent1，其次用户传入，最后默认
  let ac = normColor(accent || "", "2E6E5A");
  const themeFile = Object.keys(zip.files).find((n) => /^ppt\/theme\/theme\d+\.xml$/i.test(n));
  if (!accent && themeFile) {
    const xml = await zip.file(themeFile)!.async("string");
    const m = /<a:accent1><a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(xml);
    if (m) ac = m[1].toUpperCase();
  }
  let imageRel = "";
  let imagePath = "";
  let storedExt = "";
  let mediaIndex = 0;
  if (spec.layout === "image" && spec.image && fs.existsSync(spec.image)) {
    const d = imageDims(spec.image);
    const ext = /^(png|jpe?g|gif|webp|bmp)$/i.test(d.ext) ? d.ext.replace(/^jpeg$/i, "jpg").toLowerCase() : "png";
    const mediaNums = Object.keys(zip.files).map((n) => Number(n.match(/^ppt\/media\/image(\d+)\./i)?.[1] || 0));
    const mi = (mediaNums.length ? Math.max(...mediaNums) : 0) + 1;
    zip.file(`ppt/media/image${mi}.${ext}`, fs.readFileSync(spec.image));
    storedExt = ext;
    mediaIndex = mi;
    imageRel = "rId2";
    imagePath = spec.image;
  }
  zip.file(`ppt/slides/slide${next}.xml`, slideXml(spec, ac, { page: next, footer: spec.author || "", imageRel, imagePath }));
  // 版式必须引用文件里真实存在的 slideLayout，不能硬编码 slideLayout1（第三方模板可能是 2/3…）
  const layoutNames = Object.keys(zip.files).filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/i.test(n));
  const layoutTarget = layoutNames.length
    ? "../slideLayouts/" + path.basename(layoutNames[0])
    : "../slideLayouts/slideLayout1.xml";
  const imgRel = imageRel
    ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${mediaIndex}.${storedExt}"/>`
    : "";
  zip.file(`ppt/slides/_rels/slide${next}.xml.rels`,
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="${layoutTarget}"/>${imgRel}</Relationships>`);

  // [Content_Types].xml 注册新页与图片类型
  const ctF = zip.file("[Content_Types].xml");
  if (ctF) {
    let ct = await ctF.async("string");
    if (!ct.includes(`PartName="/ppt/slides/slide${next}.xml"`)) {
      ct = ct.replace(/<\/Types>/, `<Override PartName="/ppt/slides/slide${next}.xml" ContentType="${SLIDE_CT}"/></Types>`);
    }
    if (storedExt && !ct.includes(`Extension="${storedExt}"`)) {
      ct = ct.replace(/<\/Types>/, `<Default Extension="${storedExt}" ContentType="image/${storedExt === "jpg" ? "jpeg" : storedExt}"/></Types>`);
    }
    zip.file("[Content_Types].xml", ct);
  }
  // presentation.xml.rels 追加关系
  const relsF = zip.file("ppt/_rels/presentation.xml.rels");
  const presF = zip.file("ppt/presentation.xml");
  if (!relsF || !presF) throw new Error("pptx 结构不完整（缺少 presentation.xml），无法安全追加页面");
  {
    let rels = await relsF.async("string");
    const usedRids = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    const newRid = "rId" + ((usedRids.length ? Math.max(...usedRids) : 0) + 1);
    rels = rels.replace(/<\/Relationships>/,
      `<Relationship Id="${newRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${next}.xml"/></Relationships>`);
    zip.file("ppt/_rels/presentation.xml.rels", rels);
    // presentation.xml sldIdLst 追加
    let pres = await presF.async("string");
    const usedIds = [...pres.matchAll(/<p:sldId id="(\d+)"/g)].map((m) => Number(m[1]));
    const newId = (usedIds.length ? Math.max(...usedIds) : 255) + 1;
    pres = pres.replace(/<\/p:sldIdLst>/, `<p:sldId id="${newId}" r:id="${newRid}"/></p:sldIdLst>`);
    zip.file("ppt/presentation.xml", pres);
  }
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  writeAtomic(file, buf);
  return { index: next };
}
