const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { executeTool, splitMeta, TOOL_SCHEMAS } = require("../out/main/tools.js");

function makeHost(workdir, baseDir, confirm = true) {
  return {
    workdir,
    baseDir,
    emit() {},
    async askConfirm() { return confirm; },
    getConfig() {
      return {
        accessMode: "full",
        disabledTools: [],
      };
    },
    setTasks() {},
  };
}

function stdoutOf(result) {
  const text = splitMeta(result).text;
  const match = text.match(/标准输出：\n([\s\S]*?)(?:\n标准错误：|$)/);
  assert.ok(match, "命令结果应包含标准输出");
  return match[1].trim();
}

test("run_command 的工具 schema 保持 command 必填并新增可选 stdin", () => {
  const schema = TOOL_SCHEMAS.find((item) => item.function.name === "run_command");
  assert.ok(schema);
  assert.deepEqual(schema.function.parameters.required, ["command"]);
  assert.equal(schema.function.parameters.properties.stdin.type, "string");
});

test("run_command 将多行 UTF-8 stdin 原样传给子进程", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const script = path.join(dir, "read-stdin.cjs");
  fs.writeFileSync(script, [
    "let text = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', chunk => text += chunk);",
    "process.stdin.on('end', () => console.log(JSON.stringify({ text })));",
  ].join("\n"), "utf-8");

  const input = "第一行\r\n第二行\n第三行";
  const result = await executeTool(makeHost(dir, dir), "run_command", {
    command: `"${process.execPath}" "${script}"`,
    stdin: input,
  });
  const parsed = splitMeta(result);
  assert.equal(parsed.meta.kind, "command");
  assert.equal(parsed.meta.exitCode, 0);
  assert.equal(parsed.meta.stdinBytes, Buffer.byteLength(input, "utf-8"));
  assert.equal(parsed.meta.stdinLines, 3);
  assert.deepEqual(JSON.parse(stdoutOf(result)), { text: input });
});

test("run_command 未提供 stdin 时也会立即关闭输入流", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const script = path.join(dir, "read-stdin.cjs");
  fs.writeFileSync(script, [
    "let text = '';",
    "process.stdin.on('data', chunk => text += chunk);",
    "process.stdin.on('end', () => console.log(JSON.stringify({ text })));",
  ].join("\n"), "utf-8");

  const result = await executeTool(makeHost(dir, dir), "run_command", {
    command: `"${process.execPath}" "${script}"`,
  });
  const parsed = splitMeta(result);
  assert.equal(parsed.meta.exitCode, 0);
  assert.equal(parsed.meta.stdinBytes, undefined);
  assert.deepEqual(JSON.parse(stdoutOf(result)), { text: "" });
});

test("run_command 拒绝非字符串 stdin", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const result = await executeTool(makeHost(dir, dir), "run_command", {
    command: "echo test",
    stdin: { text: "not supported" },
  });
  const parsed = splitMeta(result);
  assert.equal(parsed.meta.kind, "error");
  assert.match(parsed.text, /stdin|参数类型应为 string/);
});

test("run_command 允许空 stdin，并把它视为立即 EOF", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const script = path.join(dir, "read-stdin.cjs");
  fs.writeFileSync(script, [
    "let text = '';",
    "process.stdin.on('data', chunk => text += chunk);",
    "process.stdin.on('end', () => console.log(JSON.stringify({ text })));",
  ].join("\n"), "utf-8");

  const result = await executeTool(makeHost(dir, dir), "run_command", {
    command: `"${process.execPath}" "${script}"`,
    stdin: "",
  });
  const parsed = splitMeta(result);
  assert.equal(parsed.meta.exitCode, 0);
  assert.equal(parsed.meta.stdinBytes, 0);
  assert.equal(parsed.meta.stdinLines, 0);
  assert.deepEqual(JSON.parse(stdoutOf(result)), { text: "" });
});

test("run_command 在命令提前退出时忽略 stdin 的 EPIPE", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const result = await executeTool(makeHost(dir, dir), "run_command", {
    command: `"${process.execPath}" -e "process.exit(0)"`,
    stdin: "x".repeat(1024 * 1024),
  });
  const parsed = splitMeta(result);
  assert.equal(parsed.meta.kind, "command");
  assert.equal(parsed.meta.exitCode, 0);
  assert.equal(parsed.meta.error, undefined);
});

test("run_command 的审计日志不记录 stdin 原文", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-stdin-"));
  const secret = "secret-token-line-1\nsecret-token-line-2";
  await executeTool(makeHost(dir, dir), "run_command", {
    command: "echo done",
    stdin: secret,
  });
  const log = fs.readFileSync(path.join(dir, "logs", "actions.log"), "utf-8");
  assert.equal(log.includes(secret), false);
  assert.match(log, /stdin.*已省略/);
});
