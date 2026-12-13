/**
 * MiniMax 主力模型与 Gemini 的针对性适配回归测试。
 * 防回归点：
 * 1) MiniMax M3 必须强制 effort=off —— 服务端默认下发 thinking.type=enabled，上游只接受 adaptive/disabled，会 400。
 * 2) 三家 MiniMax 上下文必须是 1M，不能被 128K 兜底提前压缩。
 * 3) Gemini 这条通道拿不到 tools，必须从第一步就走文本协议（否则会白跑一次、还把「我没有工具」上屏）。
 * 4) 模型列表顺序：MiniMax 三家固定最前（M4 → M3.1 Flash → M3），其余按可用性排。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Agent, isUpstreamQuotaMsg } = require("../out/main/agent.js");
const { profileFor } = require("../out/main/modelprofiles.js");
const { sortModels } = require("../out/main/modelslib.js");

const MINIMAX = [
  { cloudId: "guanfang-minimax-m4", name: "MiniMax M4", routeModel: "MiniMax-M4" },
  { cloudId: "guanfang-MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", routeModel: "MiniMax-M3.1-Flash" },
  { cloudId: "guanfang-MiniMax-M3", name: "MiniMax M3", routeModel: "MiniMax-M3" },
];

test("MiniMax 三家各自命中独立档位（1M 窗口、原生工具、看图）", () => {
  for (const m of MINIMAX) {
    const p = profileFor({ cloudId: m.cloudId, modelId: "cloud:" + m.cloudId, name: m.name, routeModel: m.routeModel });
    assert.equal(p.ctx, 1000000, m.name + " 应使用 1M 窗口");
    assert.equal(p.nativeTools, true, m.name + " 应走原生工具调用");
    assert.equal(p.vision, true, m.name + " 应保留图片");
    assert.equal(p.tools, "full", m.name + " 上下文充足，工具描述保持完整");
  }
});

test("MiniMax M3 强制关闭 thinking，M4 / M3.1 不强制", () => {
  const m3 = profileFor({ cloudId: "guanfang-MiniMax-M3", name: "MiniMax M3", routeModel: "MiniMax-M3" });
  assert.equal(m3.effortForce, "off", "M3 上游只接受 adaptive/disabled，必须强制 off");
  for (const m of MINIMAX.slice(0, 2)) {
    const p = profileFor({ cloudId: m.cloudId, name: m.name, routeModel: m.routeModel });
    assert.equal(p.effortForce, undefined, m.name + " 不应被强制改推理等级");
  }
});

test("Gemini 不走原生工具调用，并在本地摘掉图片", () => {
  for (const [cid, name, rm] of [
    ["gemini-3.1-pro", "Gemini-3.1-Pro", "gemini-3.1-pro"],
    ["gemini-3.7-flash", "Gemini-3.7-Flash", "gemini-3.7-flash"],
  ]) {
    const p = profileFor({ cloudId: cid, name, routeModel: rm });
    assert.equal(p.nativeTools, false, name + " 应直接走文本协议");
    assert.equal(p.vision, false, name + " 发图会被上游 500，应本地摘除");
    assert.equal(p.ctx, 1048576);
  }
});

test("Gemini 选中即进入文本协议，MiniMax 选中仍是原生协议", () => {
  const mk = (cloudId, name, routeModel) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-mm-"));
    fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
    const cfg = {
      workdir: path.join(dir, "ws"), accessMode: "full", disableFC: false, maxSteps: 12,
      disabledTools: [], currentModel: { id: "cloud:" + cloudId, route: 0 },
    };
    const model = { id: "cloud:" + cloudId, name, cloud: true, cloudId, contextLength: null, routes: [{ label: "高速线路", model: routeModel }] };
    return {
      ctx: {
        emit() {}, getWin: () => null, getConfig: () => cfg,
        library: { models: [model], getModel: () => model, currentRoute: () => ({ model, route: model.routes[0], routeIdx: 0 }) },
        cloud: { view: () => ({}), chat: async () => ({ content: "ok", toolCalls: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, finishReason: "stop" }) },
        baseDir: dir,
      },
    };
  };
  const g = new Agent(mk("gemini-3.1-pro", "Gemini-3.1-Pro", "gemini-3.1-pro").ctx, null, true);
  assert.equal(g.jsonMode, true, "Gemini 应从未标记的文本协议起步");
  g.stop();
  const mm = new Agent(mk("guanfang-minimax-m4", "MiniMax M4", "MiniMax-M4").ctx, null, true);
  assert.equal(mm.jsonMode, false, "MiniMax 应保持原生工具调用");
  mm.stop();
});

test("Qwen 的原生控制符不会漏进正文（<|message_model|> 这类碎片）", () => {
  const { stripToolMarkers, extractBareToolCalls } = require("../out/main/agent.js");
  // 实测原文：<|message_model|>glob<|content_invoke_tool_json|>{"name":"glob","args":{...}}<|end_message|>
  const raw = '<|message_model|>glob<|content_invoke_tool_json|>{"name":"glob","args":{"pattern":"**/*.ts"}}<|end_message|>';
  const parsed = extractBareToolCalls(raw, { n: 0 });
  assert.deepEqual(parsed.calls.map((c) => c.name), ["glob"], "控制符里的调用必须被解析成真调用");
  assert.equal(stripToolMarkers(parsed.cleaned, true), "", "解析后屏幕上不能留控制符");
  const withLead = "我来帮你查找。" + raw;
  const p2 = extractBareToolCalls(withLead, { n: 0 });
  assert.equal(stripToolMarkers(p2.cleaned, true), "我来帮你查找。", "句末孤立的工具名也要清掉");
  // 正常竖线文本不能被误伤
  assert.equal(stripToolMarkers("a | b 和 c", true), "a | b 和 c");
});

test("上游额度用尽的报错能被识别（MiniMax 会以 429 包在 502 里回来）", () => {
  assert.equal(isUpstreamQuotaMsg('{"detail":"上游异常 HTTP 429：{...\\"message\\":\\"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)\\"}"}'), true);
  assert.equal(isUpstreamQuotaMsg("当前额度已用尽"), true);
  assert.equal(isUpstreamQuotaMsg("上游异常 HTTP 502：error code: 502"), false);
  assert.equal(isUpstreamQuotaMsg("上游异常 HTTP 400：invalid thinking.type"), false);
});

test("真实发请求时参数落地：M3 带 effort=off 与 tools，Gemini 不带 tools 且走文本协议", async () => {
  const mk = (cloudId, name, routeModel) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywind-req-"));
    fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
    const cfg = {
      workdir: path.join(dir, "ws"), accessMode: "full", disableFC: false, maxSteps: 12,
      disabledTools: [], reasoningEffort: "high", currentModel: { id: "cloud:" + cloudId, route: 0 },
    };
    const model = { id: "cloud:" + cloudId, name, cloud: true, cloudId, contextLength: null, routes: [{ label: "高速线路", model: routeModel }] };
    const seen = {};
    return {
      seen,
      ctx: {
        emit() {}, getWin: () => null, getConfig: () => cfg,
        library: {
          models: [model], getModel: () => model,
          currentRoute: () => ({ model, route: model.routes[0], routeIdx: 0 }),
          routeOrder: () => [{ model, route: model.routes[0], routeIdx: 0 }],
        },
        cloud: {
          view: () => ({}),
          chat: async (o) => { Object.assign(seen, o); return { content: "ok", toolCalls: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, finishReason: "stop" }; },
        },
        baseDir: dir,
      },
    };
  };

  const m3 = mk("guanfang-MiniMax-M3", "MiniMax M3", "MiniMax-M3");
  const a3 = new Agent(m3.ctx, null, true);
  a3.history = [{ role: "user", content: "你好" }];
  await a3.callLLM("system");
  assert.equal(m3.seen.effort, "off", "M3 必须强制 effort=off，否则上游 400");
  assert.ok(Array.isArray(m3.seen.tools) && m3.seen.tools.length > 0, "M3 应携带原生工具定义");
  a3.stop();

  const m4 = mk("guanfang-minimax-m4", "MiniMax M4", "MiniMax-M4");
  const a4 = new Agent(m4.ctx, null, true);
  a4.history = [{ role: "user", content: "你好" }];
  await a4.callLLM("system");
  assert.equal(m4.seen.effort, "high", "M4 不应被强制改推理等级");
  assert.ok(Array.isArray(m4.seen.tools) && m4.seen.tools.length > 0);
  a4.stop();

  const gm = mk("gemini-3.1-pro", "Gemini-3.1-Pro", "gemini-3.1-pro");
  const ag = new Agent(gm.ctx, null, true);
  ag.history = [{ role: "user", content: "你好" }];
  await ag.callLLM("system");
  assert.equal(gm.seen.tools, undefined, "Gemini 不应携带 tools（通道传不到，只会白跑）");
  ag.stop();
});

test("模型列表：MiniMax 三家固定最前，其余按可用性排", () => {
  const mk = (id, name, routes) => ({ id, name, cloud: true, routes });
  const list = [
    mk("cloud:glm", "GLM-5.3-Flash", [{ model: "z-ai/glm", health: { status: 33.33, latencyMs: 1254 }, locked: false }]),
    mk("cloud:guanfang-MiniMax-M3", "MiniMax M3", [{ model: "MiniMax-M3", health: { status: 100, latencyMs: 2928 }, locked: false }]),
    mk("cloud:kimi", "Kimi-K3.1-Pro", [{ model: "moonshotai/kimi", health: { status: 50, latencyMs: 18200 }, locked: false }]),
    mk("cloud:guanfang-MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", [{ model: "MiniMax-M3.1-Flash", health: { status: 100, latencyMs: 2406 }, locked: false }]),
    mk("cloud:grok", "Grok-4.6", [{ model: "grok-4.6", health: { status: 100, latencyMs: 13211 }, locked: false }]),
    mk("cloud:guanfang-minimax-m4", "MiniMax M4", [{ model: "MiniMax-M4", health: { status: 100, latencyMs: 2518 }, locked: false }]),
    mk("custom:local", "本地小模型", [{ model: "gguf", health: null, locked: false }]),
    mk("cloud:locked", "全锁模型", [{ model: "x", health: { status: 99, latencyMs: 500 }, locked: true }]),
  ];
  const out = sortModels(list).map((m) => m.name);
  assert.deepEqual(out.slice(0, 3), ["MiniMax M4", "MiniMax M3.1 Flash", "MiniMax M3"], "MiniMax 三家必须排最前且按 M4→M3.1→M3");
  assert.ok(out.indexOf("Grok-4.6") < out.indexOf("Kimi-K3.1-Pro"), "成功率高的应排前面");
  assert.ok(out.indexOf("Kimi-K3.1-Pro") < out.indexOf("GLM-5.3-Flash"), "成功率低的后置");
  assert.equal(out[out.length - 1], "全锁模型", "不可用的线路排最后");
  // 原数组不能被就地改写（调用方可能还在用）
  assert.equal(list[0].name, "GLM-5.3-Flash");
});
