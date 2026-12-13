/**
 * 云端通道传输层：必须把 tools 原样透传给服务端，并能把 SSE 里的 tool_calls 分片拼回来。
 * 这里用假 fetch 拦住请求，只验证「发出去的请求体」和「收进来的调用」这两件事。
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { CloudAccount } = require("../out/main/cloud.js");

function readyAccount() {
  const acct = new CloudAccount({});
  acct.token = "test-token";
  acct.expiresAt = Date.now() + 3600_000;
  return acct;
}

function sse(chunks) {
  const body = new ReadableStream({
    start(ctrl) {
      const enc = new TextEncoder();
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("云端请求体透传 tools，并能解析 SSE tool_calls 分片", async () => {
  const realFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), body: JSON.parse(String(init.body)) };
    return sse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"wri","arguments":"{\\"file_"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"te","arguments":"path\\":\\"a.txt\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  };
  try {
    const acct = readyAccount();
    const tools = [{ type: "function", function: { name: "write", parameters: { type: "object" } } }];
    const res = await acct.chat({
      modelId: "mock-cloud-1", route: 0,
      messages: [{ role: "user", content: "hi" }],
      tools,
      signal: new AbortController().signal,
      onDelta() {}, onReasoning() {},
    });
    assert.ok(captured.url.endsWith("/api/ai/chat"), "应打到统一对话入口");
    assert.deepEqual(captured.body.tools, tools, "tools 必须出现在请求体里");
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, "write", "分片的 name 要拼起来");
    assert.equal(res.toolCalls[0].args, '{"file_path":"a.txt"}', "分片的 arguments 要拼起来");
    assert.equal(res.finishReason, "tool_calls");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("不带 tools 时请求体里不出现 tools 字段（文本协议模式）", async () => {
  const realFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = JSON.parse(String(init.body));
    return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  };
  try {
    const acct = readyAccount();
    await acct.chat({
      modelId: "mock-cloud-1", route: 0,
      messages: [{ role: "user", content: "hi" }],
      signal: new AbortController().signal,
      onDelta() {}, onReasoning() {},
    });
    assert.equal("tools" in captured, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
