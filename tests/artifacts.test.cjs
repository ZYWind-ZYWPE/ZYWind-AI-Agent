const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  snapshotWorkspace,
  diffWorkspaceSnapshots,
  previewArtifactFile,
} = require("../out/main/artifacts.js");
const { createDraftSession, loadSession, saveSession } = require("../out/main/sessions.js");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("workspace snapshots detect created and modified files", () => {
  const dir = tempDir("zywindaiagent-artifacts-");
  try {
    const before = snapshotWorkspace(dir);
    fs.writeFileSync(path.join(dir, "new.txt"), "one", "utf8");
    let changes = diffWorkspaceSnapshots(before, snapshotWorkspace(dir));
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, "artifact");
    assert.equal(path.basename(changes[0].path), "new.txt");

    const middle = snapshotWorkspace(dir);
    fs.writeFileSync(path.join(dir, "new.txt"), "changed", "utf8");
    changes = diffWorkspaceSnapshots(middle, snapshotWorkspace(dir));
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, "change");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("code preview includes syntax-highlighted HTML", async () => {
  const dir = tempDir("zywindaiagent-code-");
  try {
    const file = path.join(dir, "sample.ts");
    fs.writeFileSync(file, "const answer: number = 42;\nconsole.log(answer);\n", "utf8");
    const result = await previewArtifactFile(file);
    assert.equal(result.ok, true);
    assert.equal(result.kind, "code");
    assert.equal(result.language, "typescript");
    assert.match(result.html || "", /hljs-keyword/);
    assert.match(result.text || "", /const answer/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("image preview returns a safe data URL", async () => {
  const dir = tempDir("zywindaiagent-image-");
  try {
    const file = path.join(dir, "pixel.png");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
    fs.writeFileSync(file, Buffer.from(png, "base64"));
    const result = await previewArtifactFile(file);
    assert.equal(result.kind, "image");
    assert.equal(result.mime, "image/png");
    assert.match(result.dataUrl || "", /^data:image\/png;base64,/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CSV preview renders escaped table cells", async () => {
  const dir = tempDir("zywindaiagent-csv-");
  try {
    const file = path.join(dir, "table.csv");
    fs.writeFileSync(file, "name,value\nalpha,<script>alert(1)</script>\n", "utf8");
    const result = await previewArtifactFile(file);
    assert.equal(result.kind, "table");
    assert.match(result.html || "", /data-table/);
    assert.doesNotMatch(result.html || "", /<script>/);
    assert.equal((result.html || "").includes("&" + "lt;script" + "&" + "gt;"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("XLSX preview renders worksheet cells", async () => {
  const dir = tempDir("zywindaiagent-xlsx-");
  try {
    const JSZip = require("jszip");
    const file = path.join(dir, "book.xlsx");
    const zip = new JSZip();
    zip.file("xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns:r="x"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>');
    zip.file("xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
    zip.file("xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>score</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>Alice</t></is></c><c r="B2"><v>42</v></c></row>' +
      '</sheetData></worksheet>');
    fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
    const result = await previewArtifactFile(file);
    assert.equal(result.kind, "table");
    assert.match(result.html || "", /Data/);
    assert.match(result.html || "", /Alice/);
    assert.match(result.html || "", /42/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact records persist with the session", () => {
  const base = tempDir("zywindaiagent-session-");
  try {
    const session = createDraftSession("Artifact test");
    session.artifacts.push({
      id: "0:C:\\tmp\\result.ts",
      turnIndex: 0,
      kind: "change",
      path: "C:\\tmp\\result.ts",
      name: "result.ts",
      ext: ".ts",
      size: 12,
      added: 3,
      removed: 1,
      mode: "replace",
      source: "write_file",
      createdAt: Date.now(),
    });
    saveSession(base, session);
    const loaded = loadSession(base, session.meta.id);
    assert.equal(loaded.artifacts.length, 1);
    assert.equal(loaded.artifacts[0].name, "result.ts");
    assert.equal(loaded.artifacts[0].added, 3);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
