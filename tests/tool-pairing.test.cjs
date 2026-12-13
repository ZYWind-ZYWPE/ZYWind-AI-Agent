/**
 * 出站消息的工具配对回归测试：
 * 「tool 消息缺少 tool_call_id」「tool_calls 没有结果」这两类上游 400 的成因都要被挡住。
 */
const test = require("node:test");
const assert = require("node:assert");
const { pairToolMessages } = require("../out/main/toolpair.js");

const asst = (content, calls) => ({ role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) });
const call = (id, name = "read") => ({ id, type: "function", function: { name, arguments: "{}" } });
const tool = (id, content) => ({ role: "tool", content, tool_call_id: id });

test("成对的调用与结果原样保留", () => {
  const out = pairToolMessages([
    { role: "user", content: "读一下" },
    asst(null, [call("c1")]),
    tool("c1", "文件内容"),
    asst("看完了"),
  ]);
  assert.deepStrictEqual(out.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.strictEqual(out[2].tool_call_id, "c1");
});

test("没有 tool_call_id 的 tool 消息不再发给上游（这就是那句 400 的直接来源）", () => {
  const out = pairToolMessages([
    { role: "user", content: "读一下" },
    asst(null, [call("c1")]),
    { role: "tool", content: "结果丢了 id" },      // 空 id
    asst("继续"),
  ]);
  assert.ok(!out.some((m) => m.role === "tool"), "孤立/无 id 的 tool 消息必须被丢掉");
  // 调用没有结果 → 整批降级成纯文本（content 为空则整条不发）
  assert.ok(!out.some((m) => m.tool_calls), "配不齐的 tool_calls 不能发");
});

test("多个调用缺一条结果时整批降级，避免「tool_call 没有结果」", () => {
  const out = pairToolMessages([
    { role: "user", content: "做两件事" },
    asst("我先做两步", [call("c1"), call("c2")]),
    tool("c1", "第一步结果"),
    asst("继续"),
  ]);
  const a = out.find((m) => m.role === "assistant");
  assert.ok(!a.tool_calls, "缺 c2 的结果，这批调用必须降级成纯文本");
  assert.ok(!out.some((m) => m.role === "tool"), "结果也不能单独发出");
});

test("id 为空的调用直接视为不可配对", () => {
  const out = pairToolMessages([asst(null, [call("")]), tool("", "x")]);
  assert.deepStrictEqual(out, []);
});

test("工具结果顺序错乱（结果跑到别的消息后面）时不发出孤立结果", () => {
  const out = pairToolMessages([
    asst(null, [call("c1")]),
    { role: "user", content: "插一句" },
    tool("c1", "迟到的结果"),
  ]);
  assert.ok(!out.some((m) => m.role === "tool"));
  assert.deepStrictEqual(out.map((m) => m.role), ["user"]);
});

test("纯文本历史原样透传（不误伤）", () => {
  const input = [
    { role: "user", content: "你好" },
    asst("你好，需要什么？"),
  ];
  assert.deepStrictEqual(pairToolMessages(input).map((m) => m.content), ["你好", "你好，需要什么？"]);
});
