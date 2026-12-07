const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { executeTool, TOOL_SCHEMAS } = require("../out/main/tools.js");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-tools-"));
const host = {
  workdir: work,
  baseDir: work,
  emit() {},
  async askConfirm() { return false; },
  async askUser() { return { text: "取消", timeout: false }; },
  getConfig() { return { accessMode: "full", lang: "zh", disabledTools: [] }; },
  setTasks() {},
  bgStart(cmd) { return { id: "bg-test", command: cmd, cwd: work, status: "running" }; },
  bgList() { return []; },
  bgOutput() { return null; },
  bgKill() { return true; },
  addContext() {},
};

const withTimeout = (p, ms, name) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error("工具 " + name + " 超过 " + ms / 1000 + " 秒未返回（疑似卡死）")), ms)),
]);

test("每个工具拿到空参数都必须返回字符串错误，而不是抛异常/卡死", async () => {
  for (const t of TOOL_SCHEMAS) {
    const name = t.function.name;
    const out = await withTimeout(executeTool(host, name, {}), 20000, name);
    assert.equal(typeof out, "string", name + " 应该返回字符串结果");
    assert.ok(out.length > 0, name + " 返回为空");
  }
});

test("参数类型不对（数字/数组）也不能让工具抛异常", async () => {
  for (const t of TOOL_SCHEMAS) {
    const name = t.function.name;
    const out = await withTimeout(executeTool(host, name, { path: 123, content: [], command: 0 }), 20000, name);
    assert.equal(typeof out, "string");
  }
});

test("写文件 → 读文件 → 查找 → 编辑 → 跑命令 全链路正常", async () => {
  const w = await executeTool(host, "write", { file_path: "a/b.txt", content: "hello 竹影" });
  assert.ok(w.includes("已写入") || w.includes("写入"), w);
  const r = await executeTool(host, "read", { file_path: "a/b.txt" });
  assert.ok(r.includes("hello 竹影"), r);
  const g = await executeTool(host, "glob", { pattern: "**/*.txt" });
  assert.ok(g.includes("b.txt"), g);
  const e = await executeTool(host, "edit", { file_path: "a/b.txt", old_string: "竹影", new_string: "清风" });
  assert.ok(e.includes("已编辑") || e.includes("已替换") || e.includes("已修改"), e);
  const r2 = await executeTool(host, "read", { file_path: "a/b.txt" });
  assert.ok(r2.includes("清风"), r2);
  const p = await executeTool(host, "apply_patch", {
    input: "*** Begin Patch\n*** Add File: a/c.txt\n+补丁内容\n*** End Patch",
  });
  assert.ok(p.includes("c.txt"), p);
  const c = await executeTool(host, "pwsh", { command: "echo ZY_OK" });
  assert.ok(c.includes("ZY_OK"), c);
});
