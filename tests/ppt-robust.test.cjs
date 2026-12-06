const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { executeTool } = require("../out/main/tools.js");

function makeHost(dir) {
  return {
    workdir: dir,
    baseDir: dir,
    emit() { /* 自验不需要事件 */ },
    askConfirm: async () => true,
    askUser: async () => ({ text: "ok", timeout: false }),
    getConfig: () => ({ accessMode: "full" }),
    setTasks() { /* noop */ },
    bgStart: () => ({ id: "t", command: "", cwd: dir, status: "running" }),
    bgList: () => [],
    bgOutput: () => null,
    bgKill: () => false,
    addContext() { /* noop */ },
  };
}

test("ppt_add_slide：参数平铺也能追加；空内容拒绝；已存在文件不静默覆盖", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-ppt-"));
  try {
    const h = makeHost(dir);
    const created = await executeTool(h, "ppt_create", {
      path: "a.pptx", title: "测试", slides: [{ layout: "title", title: "测试", subtitle: "副标题" }],
    });
    assert.doesNotMatch(created, /失败/);
    assert.ok(fs.statSync(path.join(dir, "a.pptx")).size > 0);

    // 模型常见写法：不包 slide，直接把 layout/title/bullets 放顶层
    const flat = await executeTool(h, "ppt_add_slide", {
      path: "a.pptx", layout: "content", title: "第二页", bullets: ["要点一", "要点二"],
    });
    assert.match(flat, /第 2 页/);

    // 空 slide 不能追出一页空白
    const empty = await executeTool(h, "ppt_add_slide", { path: "a.pptx", slide: {} });
    assert.match(empty, /空白页/);

    // 已存在的文件不允许被整体覆盖
    const again = await executeTool(h, "ppt_create", {
      path: "a.pptx", title: "测试", slides: [{ layout: "title", title: "测试" }],
    });
    assert.match(again, /已存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
