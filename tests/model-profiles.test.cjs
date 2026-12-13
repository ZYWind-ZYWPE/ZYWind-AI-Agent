/**
 * 模型适配回归测试：模型列表里当前启用的每个模型都要拿到正确的档位。
 * 覆盖：上下文档位（防 1M 模型被 128K 提前压缩）、工具 schema 形态（防 4K 小模型塞 3.5K schema）、
 * 图片能力（防纯文本模型白挨一次 400）、推理参数开关、输入字符上限裁剪。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Agent } = require("../out/main/agent.js");
const { profileFor } = require("../out/main/modelprofiles.js");
const { TOOL_SCHEMAS, compactToolSchemas, coreToolSchemas } = require("../out/main/tools.js");
const { estimateTokens } = require("../out/main/context.js");

/** 线上模型清单快照（GET /api/models 的 id / name / 首条线路 modelName / contextLength） */
const MODELS = [
  { id: "cloud:step", cloudId: "step", name: "Step-5-Preview", routeModel: "step-5-preview", ctx: 204800 },
  { id: "cloud:qwen", cloudId: "qwen", name: "Qwen3.8-Flash-Next", routeModel: "Qwen3.8-Flash-Next", ctx: 102400 },
  { id: "cloud:kimi-k3.1-pro", cloudId: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", routeModel: "moonshotai/kimi-k3.1-pro", ctx: null },
  { id: "cloud:grok-4.7", cloudId: "grok-4.7", name: "Grok-4.7", routeModel: "grok-4.7", ctx: null },
  { id: "cloud:grok-4.6", cloudId: "grok-4.6", name: "Grok-4.6", routeModel: "grok-4.6", ctx: null },
  { id: "cloud:gemini-3.7-flash", cloudId: "gemini-3.7-flash", name: "Gemini-3.7-Flash", routeModel: "gemini-3.7-flash", ctx: null },
  { id: "cloud:gemini-3.1-pro", cloudId: "gemini-3.1-pro", name: "Gemini-3.1-Pro", routeModel: "gemini-3.1-pro", ctx: null },
  { id: "cloud:glm-5.3-flash", cloudId: "glm-5.3-flash", name: "GLM-5.3-Flash", routeModel: "z-ai/glm-5.3-flash", ctx: null },
  { id: "cloud:guanfang-minimax-m4", cloudId: "guanfang-minimax-m4", name: "MiniMax M4", routeModel: "MiniMax-M4", ctx: 1000000 },
  { id: "cloud:guanfang-MiniMax-M3.1-Flash", cloudId: "guanfang-MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", routeModel: "MiniMax-M3.1-Flash", ctx: 1000000 },
  { id: "cloud:guanfang-MiniMax-M3", cloudId: "guanfang-MiniMax-M3", name: "MiniMax M3", routeModel: "MiniMax-M3", ctx: 1000000 },
  { id: "cloud:nvidia-nemotron-3-ultra-550b-a55b", cloudId: "nvidia-nemotron-3-ultra-550b-a55b", name: "Nemotron 3 Ultra", routeModel: "nvidia/nemotron-3-ultra-550b-a55b:free", ctx: 1000000 },
  { id: "custom:mxbulqvxpmsd", cloudId: "", name: "竹影清风 Ultra Preview", routeModel: "modelscope.cn/Jackrong/Qwopus3.5-9B-Coder-GGUF:Q4_K_M", ctx: 4096 },
];

test("模型列表里每个在用的模型都能拿到适配档位（不会落到默认 128K）", () => {
  for (const m of MODELS) {
    const p = profileFor({ cloudId: m.cloudId, modelId: m.id, name: m.name, routeModel: m.routeModel });
    assert.notEqual(p.key, "default", `${m.name} 没有命中适配档位`);
    assert.ok(p.ctx && p.ctx >= 4000, `${m.name} 缺少上下文档位`);
    assert.ok(p.tip, `${m.name} 缺少说明`);
  }
});

test("大上下文模型不再按 128K 兜底（1M / 256K / 200K 各就各位）", () => {
  const get = (name) => MODELS.find((m) => m.name === name);
  const ctxOf = (name) => {
    const m = get(name);
    return profileFor({ cloudId: m.cloudId, modelId: m.id, name: m.name, routeModel: m.routeModel }).ctx;
  };
  assert.equal(ctxOf("Gemini-3.1-Pro"), 1048576);
  assert.equal(ctxOf("MiniMax M4"), 1000000);
  assert.equal(ctxOf("Nemotron 3 Ultra"), 1000000);
  assert.equal(ctxOf("Kimi-K3.1-Pro"), 262144);
  assert.equal(ctxOf("Grok-4.7"), 262144);
  assert.equal(ctxOf("GLM-5.3-Flash"), 204800);
  assert.equal(ctxOf("Step-5-Preview"), 204800);
  assert.equal(ctxOf("Qwen3.8-Flash-Next"), 102400);
});

test("纯文本模型在本地就摘图片，多模态模型保留图片", () => {
  const vision = (name) => {
    const m = MODELS.find((x) => x.name === name);
    return profileFor({ cloudId: m.cloudId, modelId: m.id, name: m.name, routeModel: m.routeModel }).vision;
  };
  assert.equal(vision("Nemotron 3 Ultra"), false);
  assert.equal(vision("竹影清风 Ultra Preview"), false);
  // Gemini 发图会被上游网关打成 500，本地摘除（详见 minimax-gemini.test.cjs）
  assert.equal(vision("Gemini-3.1-Pro"), false);
  for (const n of ["Step-5-Preview", "Kimi-K3.1-Pro", "Grok-4.7", "MiniMax M4", "GLM-5.3-Flash"]) {
    assert.equal(vision(n), true, n + " 应保留看图能力");
  }
});

test("小上下文模型只拿核心工具的极简 schema，体积降到四成以下", () => {
  const local = MODELS.find((m) => m.name === "竹影清风 Ultra Preview");
  const p = profileFor({ modelId: local.id, name: local.name, routeModel: local.routeModel });
  assert.equal(p.tools, "core");
  assert.equal(p.effort, "none", "本地小模型不应收到 reasoning_effort");
  assert.equal(p.temperature, 0.2);

  const full = TOOL_SCHEMAS;
  const slim = compactToolSchemas(coreToolSchemas(full));
  const ratio = estimateTokens(JSON.stringify(slim)) / estimateTokens(JSON.stringify(full));
  assert.ok(ratio < 0.4, "精简后应小于完整 schema 的 40%，实际 " + ratio.toFixed(2));
  assert.ok(slim.length < full.length);
  // 结构不能丢：todo_write 的 items.properties / enum / required 必须还在
  const todo = slim.find((t) => t.function.name === "todo_write");
  const item = todo.function.parameters.properties.todos.items;
  assert.deepEqual(item.required, ["content", "status"]);
  assert.deepEqual(item.properties.status.enum, ["pending", "in_progress", "completed"]);
});

function makeCtx(baseDir, model) {
  const cfg = {
    workdir: path.join(baseDir, "ws"),
    accessMode: "full", disableFC: false, maxSteps: 12, disabledTools: [],
    currentModel: { id: model.id, route: 0 },
  };
  return {
    cfg,
    ctx: {
      emit() {}, getWin: () => null, getConfig: () => cfg,
      library: {
        models: [model],
        getModel: (id) => (id === model.id ? model : null),
        currentRoute: () => ({ model, route: model.routes[0], routeIdx: 0 }),
      },
      cloud: { view: () => ({}), chat: async () => ({ content: "", toolCalls: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, finishReason: "stop" }) },
      baseDir,
    },
  };
}

test("云端没下发上下文时，用量上限取自适配档位而不是 128K", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-prof-"));
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
  const m = MODELS.find((x) => x.name === "Kimi-K3.1-Pro");
  const model = {
    id: m.id, cloud: true, cloudId: m.cloudId, name: m.name, contextLength: null,
    routes: [{ label: "高速线路", model: m.routeModel }],
  };
  const { ctx } = makeCtx(dir, model);
  const agent = new Agent(ctx, null, true);
  const info = await agent.ensureLimit();
  assert.equal(info.max, 262144);
  assert.equal(info.label, "模型适配档位");
  agent.stop();
});

test("各家模型「拿不到 tools」时吐出的残留文案，要么被识别成调用、要么不进正文", () => {
  const { stripToolMarkers, extractBareToolCalls } = require("../out/main/agent.js");
  // Grok-4.7 实测输出：一句 invoke tool X（无参数）
  assert.equal(stripToolMarkers("invoke tool glob", true), "");
  assert.equal(stripToolMarkers("好的\ninvoke tool read\n我读一下文件", true), "好的\n\n我读一下文件");
  // Nemotron 实测输出：裸 JSON 调用，必须被解析成真正的调用
  const bare = extractBareToolCalls('{"name": "glob", "arguments": {"pattern": "*.ts"}}', { n: 0 });
  assert.equal(bare.found, true);
  assert.equal(bare.calls.length, 1);
  // Gemini / Qwen 实测说法：自我声明没有工具，要能被 NO_TOOLS 探针命中
  const { NO_TOOLS_RE } = require("../out/main/agent.js");
  assert.ok(NO_TOOLS_RE.test("我这边没有可用的 `get_time` 工具，无法直接获取当前时间。"));
  assert.ok(NO_TOOLS_RE.test("目前没有可用的 `get_time` 工具；根据系统上下文，当前时间为 2026年12月12日"));
  // 正常回答不能误伤
  assert.equal(NO_TOOLS_RE.test("已经用 read 工具读完了这个文件，内容如下"), false);
  assert.equal(stripToolMarkers("目录里有 3 个文件，分别是 a.ts、b.ts、c.ts", true).length > 0, true);
});

test("Step 的 DEGRADED 线路报错按「换线路」处理，不会被误判成不支持原生工具调用", () => {
  const { isRouteDeadMsg } = require("../out/main/agent.js");
  assert.equal(isRouteDeadMsg('{"detail":"上游异常 HTTP 400：{\\"detail\\":\\"Function id \'x\': DEGRADED function cannot be invoked\\"}"}'), true);
  assert.equal(isRouteDeadMsg("route is unavailable"), true);
  assert.equal(isRouteDeadMsg("上游异常 HTTP 400：tools is not supported"), false);
  assert.equal(isRouteDeadMsg("上游异常 HTTP 502"), false);
});

test("输入超字符上限时按 user 轮次整块裁剪，不拆散 tool 配对、不动最后一条提问", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-trim-"));
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
  const model = { id: "m", name: "x", cloud: true, cloudId: "step", contextLength: 204800, routes: [{ label: "l", model: "step-5-preview" }] };
  const { ctx } = makeCtx(dir, model);
  const agent = new Agent(ctx, null, true);
  const big = "字".repeat(400);
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: big },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", content: big, tool_call_id: "c1" },
    { role: "user", content: "当前问题" },
  ];
  const removed = agent.trimToInputCap(messages, 900);
  assert.ok(removed >= 1, "应触发裁剪");
  assert.equal(messages[0].role, "system");
  assert.equal(messages[messages.length - 1].content, "当前问题", "最后一条用户提问必须保留");
  // tool 结果不能在没有对应 tool_calls 的情况下残留
  for (const m of messages) {
    if (m.role === "tool") {
      assert.ok(messages.some((x) => x.tool_calls && x.tool_calls.some((t) => t.id === m.tool_call_id)), "孤立 tool 结果");
    }
  }
  agent.stop();
});
