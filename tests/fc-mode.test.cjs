/**
 * 通道决策回归测试：原生 function calling 是默认，只有被判定不支持的线路才走文本 JSON 协议。
 * 防回归点：云端模型不再被无条件判成 jsonMode（历史 bug：云端恒走 JSON 文本协议，
 * 导致模型忘记工具、正文夹协议残渣、回答被中途截断）。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Agent } = require("../out/main/agent.js");

function makeCtx(baseDir, { cloud = true, disableFC = false } = {}) {
  const cfg = {
    workdir: path.join(baseDir, "ws"),
    accessMode: "full",
    disableFC,
    maxSteps: 12,
    disabledTools: [],
    currentModel: { id: "cloudm", route: 0 },
  };
  const model = {
    id: "cloudm", name: "云线路模型", cloud: true, cloudId: "mock-cloud-1",
    contextLength: 32000, routes: [{ label: "高速", model: "mock" }],
  };
  return {
    cfg,
    ctx: {
      emit() {},
      getWin: () => null,
      getConfig: () => cfg,
      library: {
        models: [model],
        getModel: (id) => (id === model.id ? model : null),
        currentRoute: () => ({ model, route: model.routes[0], routeIdx: 0 }),
        resolve: () => model.routes[0],
      },
      cloud: { view: () => ({}), chat: async () => ({ content: "", toolCalls: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, finishReason: "stop" }) },
      baseDir,
    },
  };
}

function freshDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-fc-"));
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
  return dir;
}

test("云端线路默认走原生 function calling（不再恒为 JSON 协议）", () => {
  const dir = freshDir();
  const { ctx } = makeCtx(dir);
  const agent = new Agent(ctx, null, true);
  assert.equal(agent.jsonMode, false, "云端模型的 jsonMode 必须为 false，否则 tools 不会透传");
  agent.stop();
});

test("只有显式关闭 Function Calling 时才走文本协议", () => {
  const dir = freshDir();
  const { ctx } = makeCtx(dir, { disableFC: true });
  const agent = new Agent(ctx, null, true);
  assert.equal(agent.jsonMode, true);
  agent.stop();
});

test("线路被判定不支持原生调用后会落盘记住，重启也不再踩坑", () => {
  const dir = freshDir();
  const { ctx } = makeCtx(dir);
  const agent = new Agent(ctx, null, true);
  agent.markRouteJson("400 tools unsupported");
  assert.equal(agent.jsonMode, true, "降级后本进程应立即改走文本协议");
  const caps = JSON.parse(fs.readFileSync(path.join(dir, "fc-caps.json"), "utf8"));
  assert.ok(caps["cloudm#0"], "降级结果应写入线路能力表");

  const again = new Agent(makeCtx(dir).ctx, null, true);
  assert.equal(again.jsonMode, true, "重启后仍应记得这条线路不支持原生调用");
  // 用户手动取消「强制 JSON 协议」后必须恢复原生调用
  again.clearFcMarks();
  assert.equal(again.jsonMode, false);
  assert.equal(fs.existsSync(path.join(dir, "fc-caps.json")), false);
  again.stop();
  agent.stop();
});
