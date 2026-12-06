/**
 * Excel 报表生成：从结构化数据一次产出带表头样式、列宽、冻结窗格、筛选、
 * 数字格式（货币/百分比）、合计公式与柱形/折线/饼图的 .xlsx。
 * 纯 OOXML + JSZip，不依赖 Excel/WPS；生成的公式由 Excel 打开时自动计算。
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
function colName(n: number): string {
  let s = "";
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function safeSheet(name: string, fallback: string): string {
  const s = String(name || "").replace(/[\\/\?\*\[\]:]/g, "_").trim().slice(0, 31);
  return s || fallback;
}

export type ChartType = "bar" | "line" | "pie";
export interface SheetChart {
  type: ChartType;
  title: string;
  /** 数值列（0 基，按 columns 下标） */
  value_col: number;
  /** 类目列（0 基，默认 0） */
  category_col?: number;
  anchor_col?: number;
  anchor_row?: number;
}
export interface SheetColumn { header: string; width?: number; format?: "text" | "number" | "currency" | "percent" }
export interface SheetSpec {
  name: string;
  title?: string;
  columns?: SheetColumn[];
  rows?: any[][];
  /** 单元格坐标 → 公式，如 {"C2":"=A2+B2"} */
  formulas?: Record<string, string>;
  totals?: boolean;
  freeze?: string;
  autofilter?: boolean;
  chart?: SheetChart;
  notes?: string[];
}
export interface XlsxSpec { path: string; title?: string; author?: string; accent?: string; sheets: SheetSpec[] }

const STYLES = (accent: string) => {
  const fonts = [
    '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>',                                   // 0
    `<font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/><family val="2"/></font>`,       // 1 header
    '<font><color rgb="FF26302B"/><sz val="11"/><name val="Calibri"/><family val="2"/></font>',           // 2 body
    '<font><b/><color rgb="FF26302B"/><sz val="11"/><name val="Calibri"/><family val="2"/></font>',       // 3 total
    `<font><b/><color rgb="FF${accent}"/><sz val="15"/><name val="Calibri"/><family val="2"/></font>`,     // 4 title
    '<font><color rgb="FF8A948E"/><sz val="9"/><name val="Calibri"/><family val="2"/></font>',            // 5 note
  ].join("");
  const fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    `<fill><patternFill patternType="solid"><fgColor rgb="FF${accent}"/><bgColor indexed="64"/></patternFill></fill>`,
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF4F7F5"/><bgColor indexed="64"/></patternFill></fill>',
  ].join("");
  const border = '<border><left style="thin"><color rgb="FFD8E0DC"/></left><right style="thin"><color rgb="FFD8E0DC"/></right><top style="thin"><color rgb="FFD8E0DC"/></top><bottom style="thin"><color rgb="FFD8E0DC"/></bottom><diagonal/></border>';
  const xf = (num: number, font: number, fill: number, borderId: number, align?: string) =>
    `<xf numFmtId="${num}" fontId="${font}" fillId="${fill}" borderId="${borderId}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"`
    + (align ? ` applyAlignment="1"><alignment ${align}/></xf>` : "/>");
  const fixed = [
    xf(0, 0, 0, 0),                                                             // 0 default
    xf(0, 1, 2, 1, 'horizontal="center" vertical="center" wrapText="1"'),        // 1 header
    xf(0, 2, 0, 1, 'vertical="center" wrapText="1"'),                            // 2 text
    xf(1, 2, 0, 1),                                                             // 3 integer
    xf(164, 2, 0, 1),                                                           // 4 currency
    xf(165, 2, 0, 1),                                                           // 5 percent
    xf(0, 2, 3, 1, 'vertical="center" wrapText="1"'),                            // 6 alt text
    xf(1, 2, 3, 1),                                                             // 7 alt number
    xf(0, 3, 0, 1),                                                             // 8 total
    xf(0, 4, 0, 0),                                                             // 9 title
    xf(0, 5, 0, 0, 'wrapText="1"'),                                              // 10 note
  ];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;¥&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts>
<fonts count="6">${fonts}</fonts><fills count="4">${fills}</fills><borders count="2"><border/>${border}</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${fixed.length}">${fixed.join("")}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
};

function isNum(v: any): boolean {
  return (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()));
}
function cell(ref: string, value: any, style: number, formula?: string): string {
  if (formula) return `<c r="${ref}" s="${style}"><f>${esc(String(formula).replace(/^=/, ""))}</f><v>0</v></c>`;
  if (value === undefined || value === null || value === "") return `<c r="${ref}" s="${style}"/>`;
  if (isNum(value)) return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
}

function chartXml(ch: SheetChart, sheet: string, headers: string[], dataRows: any[][], nRows: number, accent: string): string {
  const vc = Math.max(0, Math.min(headers.length - 1, ch.value_col || 0));
  const cc = Math.max(0, Math.min(headers.length - 1, ch.category_col ?? 0));
  const vLetter = colName(vc + 1);
  const cLetter = colName(cc + 1);
  const first = 2;
  const last = Math.max(first, nRows + 1);
  const q = "'" + sheet.replace(/'/g, "''") + "'!";
  const cats = dataRows.slice(0, last - 1).map((r) => String(r[cc] ?? ""));
  const vals = dataRows.slice(0, last - 1).map((r) => (isNum(r[vc]) ? Number(r[vc]) : 0));
  const catRef = `<c:strRef><c:f>${q}$${cLetter}$${first}:$${cLetter}$${last}</c:f><c:strCache><c:ptCount val="${cats.length}"/>${cats.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`;
  const valRef = `<c:numRef><c:f>${q}$${vLetter}$${first}:$${vLetter}$${last}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numCache></c:numRef>`;
  const tx = `<c:tx><c:strRef><c:f>${q}$${vLetter}$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${esc(headers[vc] || "数值")}</c:v></c:pt></c:strCache></c:strRef></c:tx>`;
  const spPr = `<c:spPr><a:solidFill><a:srgbClr val="${accent}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`;
  let plot = "";
  const type = (["bar", "line", "pie"].includes(String(ch.type)) ? ch.type : "bar") as ChartType;
  if (type === "pie") {
    plot = `<c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>${tx}${spPr}<c:cat>${catRef}</c:cat><c:val>${valRef}</c:val></c:ser><c:dLbls><c:showVal val="1"/><c:showPercent val="1"/></c:dLbls></c:pieChart>`;
  } else if (type === "line") {
    plot = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/>${tx}${spPr}<c:cat>${catRef}</c:cat><c:val>${valRef}</c:val><c:smooth val="0"/></c:ser><c:marker val="1"/><c:dLbls><c:showVal val="1"/></c:dLbls><c:axId val="111111111"/><c:axId val="222222222"/></c:lineChart>`;
  } else {
    plot = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/>${tx}${spPr}<c:cat>${catRef}</c:cat><c:val>${valRef}</c:val></c:ser><c:dLbls><c:showVal val="1"/></c:dLbls><c:gapWidth val="150"/><c:axId val="111111111"/><c:axId val="222222222"/></c:barChart>`;
  }
  const axes = type === "pie" ? "" :
    `<c:catAx><c:axId val="111111111"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:crossAx val="222222222"/><c:crosses val="autoZero"/></c:catAx>`
    + `<c:valAx><c:axId val="222222222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorGridlines/><c:tickLblPos val="nextTo"/><c:crossAx val="111111111"/><c:crosses val="autoZero"/></c:valAx>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>${esc(ch.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>
<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}${axes}</c:plotArea><c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}

export async function xlsxCreate(spec: XlsxSpec): Promise<{ file: string; sheets: number; charts: number }> {
  if (!spec.sheets?.length) throw new Error("sheets 不能为空");
  const accent = color(spec.accent || "2E6E5A");
  const zip = new JSZip();
  const ct: string[] = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
  ];
  const wbSheets: string[] = [];
  const wbRels: string[] = [];
  let chartCount = 0;

  spec.sheets.slice(0, 20).forEach((sh, si) => {
    const name = safeSheet(sh.name, `Sheet${si + 1}`);
    const cols = (sh.columns || []).slice(0, 60);
    const ncols = Math.max(1, cols.length);
    const rows = (sh.rows || []).slice(0, 5000);
    const formulas = sh.formulas || {};
    const out: string[] = [];
    let firstRow = 1;
    if (sh.title) {
      out.push(`<row r="1" ht="24" customHeight="1">${cell("A1", sh.title, 9)}</row>`);
      firstRow = 3;
    }
    const hdrRow = firstRow;
    const headers = cols.length ? cols.map((c) => c.header) : Object.keys(rows[0] || {});
    out.push(`<row r="${hdrRow}">${headers.map((h, i) => cell(colName(i + 1) + hdrRow, h, 1)).join("")}</row>`);
    const startData = hdrRow + 1;
    rows.forEach((r, ri) => {
      const excelRow = startData + ri;
      const arr = Array.isArray(r) ? r : headers.map((h) => r[h]);
      const cells: string[] = [];
      for (let ci = 0; ci < ncols; ci++) {
        const ref = colName(ci + 1) + excelRow;
        if (formulas[ref] !== undefined) { cells.push(cell(ref, "", cols[ci]?.format === "currency" ? 4 : 3, formulas[ref])); continue; }
        const raw = arr[ci];
        const fmt = cols[ci]?.format;
        let style = ri % 2 === 1 ? 6 : 2;
        if (isNum(raw)) style = fmt === "currency" ? 4 : fmt === "percent" ? 5 : ri % 2 === 1 ? 7 : 3;
        else if (fmt === "text") style = ri % 2 === 1 ? 6 : 2;
        cells.push(cell(ref, raw, style));
      }
      out.push(`<row r="${excelRow}">${cells.join("")}</row>`);
    });
    if (sh.totals) {
      const tr = startData + rows.length;
      const tcells: string[] = [];
      for (let ci = 0; ci < ncols; ci++) {
        const L = colName(ci + 1);
        const ref = L + tr;
        if (formulas[ref]) { tcells.push(cell(ref, "", 8, formulas[ref])); continue; }
        if (ci === 0) tcells.push(cell(ref, "合计", 8));
        else if (rows.some((r) => isNum(Array.isArray(r) ? r[ci] : r[headers[ci]]))) {
          tcells.push(cell(ref, "", 8, `SUM(${L}${startData}:${L}${tr - 1})`));
        } else tcells.push(cell(ref, "", 8));
      }
      out.push(`<row r="${tr}">${tcells.join("")}</row>`);
    }
    let noteRow = startData + rows.length + (sh.totals ? 1 : 0);
    for (const note of sh.notes || []) { out.push(`<row r="${noteRow}">${cell("A" + noteRow, note, 10)}</row>`); noteRow++; }

    const lastRow = Math.max(hdrRow, startData + rows.length - 1);
    const colXml = cols.length
      ? `<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(8, Math.min(60, c.width || 16))}" customWidth="1"/>`).join("")}</cols>`
      : "";
    const pane = sh.freeze
      ? `<pane ySplit="${Number(String(sh.freeze).replace(/[^0-9]/g, "")) || 1}" topLeftCell="${esc(sh.freeze)}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/>`
      : "";
    const af = sh.autofilter !== false && headers.length
      ? `<autoFilter ref="A${hdrRow}:${colName(ncols)}${lastRow}"/>` : "";
    const hasChart = !!sh.chart;
    const drawingRel = hasChart ? `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${si + 1}.xml"/>` : "";
    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"${sh.title ? ' showGridLines="0"' : ""}>${pane}</sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="16"/>${colXml}<sheetData>${out.join("")}</sheetData>${af}
<pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>${hasChart ? `<drawing r:id="rId1"/>` : ""}</worksheet>`;
    zip.file(`xl/worksheets/sheet${si + 1}.xml`, sheetXml);
    if (drawingRel) zip.file(`xl/worksheets/_rels/sheet${si + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRel}</Relationships>`);

    if (hasChart) {
      chartCount++;
      const ac = Math.max(0, Math.min(ncols - 1, sh.chart!.value_col || 0));
      const cxml = chartXml(sh.chart!, name, headers, rows, rows.length, accent);
      zip.file(`xl/charts/chart${si + 1}.xml`, cxml);
      zip.file(`xl/drawings/drawing${si + 1}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<xdr:twoCellAnchor><xdr:from><xdr:col>${Math.max(0, sh.chart!.anchor_col ?? ncols + 1)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${Math.max(0, sh.chart!.anchor_row ?? 2)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
<xdr:to><xdr:col>${Math.max(0, sh.chart!.anchor_col ?? ncols + 1) + 9}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${Math.max(0, sh.chart!.anchor_row ?? 2) + 16}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${si + 2}" name="图表${si + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm></xdr:graphicFrame>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></a:graphicData></a:graphic>
<xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`);
      zip.file(`xl/drawings/_rels/drawing${si + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${si + 1}.xml"/></Relationships>`);
      ct.push(`<Override PartName="/xl/charts/chart${si + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
      ct.push(`<Override PartName="/xl/drawings/drawing${si + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
      void ac;
    }
    ct.push(`<Override PartName="/xl/worksheets/sheet${si + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    wbSheets.push(`<sheet name="${esc(name)}" sheetId="${si + 1}" r:id="rId${si + 1}"/>`);
    wbRels.push(`<Relationship Id="rId${si + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${si + 1}.xml"/>`);
  });

  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${ct.join("")}</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wbSheets.join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels.join("")}<Relationship Id="rId${spec.sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  zip.file("xl/styles.xml", STYLES(accent));
  zip.file("docProps/core.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(spec.title || "数据报表")}</dc:title><dc:creator>${esc(spec.author || "竹影清风 AI 工作台")}</dc:creator></cp:coreProperties>`);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.mkdirSync(path.dirname(spec.path), { recursive: true });
  fs.writeFileSync(spec.path, buf);
  return { file: spec.path, sheets: Math.min(20, spec.sheets.length), charts: chartCount };
}
