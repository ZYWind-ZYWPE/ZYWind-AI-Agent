const test = require("node:test");
const assert = require("node:assert/strict");

const { extractBareToolCalls, extractXmlToolCalls, stripToolMarkers, stripBareToolBlocks, parseToolCallBlocks, cleanCallShells, repairLooseJson, sampleToolArgs } = require("../out/main/agent.js");
const { normalizeToolArgs } = require("../out/main/tools.js");

test("调用被抽走后只剩 [ , , ] / 空代码块时清干净，正常代码块保留", () => {
  assert.equal(cleanCallShells("好的。\n```json\n[\n,\n,\n]\n```").trim(), "好的。");
  assert.equal(cleanCallShells("```\n[ , ]\n```").trim(), "");
  assert.match(cleanCallShells("示例：\n```js\nconst a = 1;\n```"), /const a = 1/);
});

test("手写 JSON 容错：尾逗号 / 中文引号 / 单引号也能解析", () => {
  const a = extractBareToolCalls('[{"tool":"write","args":{"path":"a.txt","content":"x",},}]', { n: 0 });
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].name, "write");
  const b = extractBareToolCalls('[{“tool”:“write”,“args”:{“path”:“b.txt”,“content”:“y”}}]', { n: 0 });
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].name, "write");
  assert.equal(repairLooseJson('{"a":1,}'), '{"a":1}');
});

test("纠正提示的示例按工具生成必填字段", () => {
  const a = sampleToolArgs("write");
  assert.ok(a.file_path);
  assert.ok(a.content);
  const b = sampleToolArgs("pwsh");
  assert.ok(b.command);
});

test("模型最常用的 ```json [{\"tool\",\"args\"}] 调用能被识别并清干净", () => {
  const content = '我先添加一页。\n```json\n[{"tool":"ppt_add_slide","args":{"path":"a.pptx","slide":{"layout":"content","title":"x"}}}]\n```';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.found, true);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].name, "ppt_add_slide");
  assert.equal(JSON.parse(r.calls[0].args).slide.title, "x");
  assert.equal(stripToolMarkers(r.cleaned, true), "我先添加一页。");
  assert.equal(stripToolMarkers("```json\n[]\n```", true), "");
});

test("参数被写成字符串、OpenAI function 包裹也能解析", () => {
  const a = extractBareToolCalls('{"tool":"read","args":"{\\"file_path\\":\\"a.txt\\"}"}', { n: 0 });
  assert.equal(a.calls.length, 1);
  assert.equal(JSON.parse(a.calls[0].args).file_path, "a.txt");
  const b = extractBareToolCalls('{"function":{"name":"read","arguments":{"file_path":"b.txt"}}}', { n: 0 });
  assert.equal(b.calls.length, 1);
  assert.equal(JSON.parse(b.calls[0].args).file_path, "b.txt");
});

test("<tool_call> 标准块能解析（多块 + tool-call 变体）", () => {
  const content = '先读文件。\n<tool_call>\n{"name":"read","arguments":{"file_path":"a.txt"}}\n</tool_call>\n' +
    '<tool-call>{"name":"todo_write","arguments":{"todos":[]}}</tool-call>';
  const calls = parseToolCallBlocks(content);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "read");
  assert.equal(JSON.parse(calls[0].args).file_path, "a.txt");
  assert.equal(calls[1].name, "todo_write");
  assert.equal(stripToolMarkers(content, true), "先读文件。");
});

test("统一参数校验：缺必填报错、可纠正类型自动纠正、未知工具明确拒绝", () => {
  const miss = normalizeToolArgs("read", {});
  assert.ok(miss.error && miss.error.includes("file_path"));
  const num = normalizeToolArgs("read", { file_path: 123 });
  assert.equal(num.error, undefined);
  assert.equal(num.args.file_path, "123");
  const nested = normalizeToolArgs("ppt_add_slide", {
    path: "a.pptx", slide: '{"layout":"content","title":"x"}',
  });
  assert.equal(nested.error, undefined);
  assert.equal(nested.args.slide.layout, "content");
  const unknown = normalizeToolArgs("no_such_tool", {});
  assert.ok(unknown.error && unknown.error.includes("不存在"));
});


test("裸 JSON 工具调用能被识别并从正文里去掉", () => {
  const content = '现在我来添加内容。\n{"name": "ppt_add_slide", "arguments": {"path": "C:\\\\a.pptx", "slide": {"layout": "content", "title": "一、素养目标", "bullets": ["甲", "乙"]}}}';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.found, true);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].name, "ppt_add_slide");
  assert.equal(JSON.parse(r.calls[0].args).slide.title, "一、素养目标");
  assert.equal(r.cleaned.includes('"name"'), false);
  assert.equal(r.cleaned.trim(), "现在我来添加内容。");
});

test("裸 JSON 调用数组也能逐个识别", () => {
  const content = '[{"name":"todo_write","arguments":{"tasks":[{"content":"甲","status":"doing"}]}},{"name":"read","arguments":{"path":"a.txt"}}]';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[0].name, "todo_write");
  assert.equal(r.calls[1].name, "read");
});

test("被截断的裸 JSON 不会当成正常正文，也不会解析出假调用", () => {
  const content = '开始制作。\n{"name": "ppt_add_slide", "arguments": {"path": "C:\\\\a.pptx", "slide": {"title": "一、';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.found, true);
  assert.equal(r.calls.length, 0);
  assert.equal(r.cleaned.trim(), "开始制作。");
});

test("TOOL{...} 协议残片会被清掉（含漏掉 @@ 的裸形式）", () => {
  const bare = 'TOOL{"read":{"path":"a.txt"}}@@';
  assert.equal(stripToolMarkers(bare, true), "");
  const withText = '好的。\nTOOL{"read":{"path":"a.txt"}}@@\n继续。';
  assert.equal(stripToolMarkers(withText, true), "好的。\n继续。");
});

test("参数对象错写成 TOOL{path...} 时不会解析出多个假工具", () => {
  const content = 'TOOL{"path":"C:\\\\a.pptx","title":"摩尔质量","accent":"#2E6E5A","slides":[]}';
  assert.equal(stripToolMarkers(content, true), "");
  assert.equal(extractBareToolCalls(content, { n: 0 }).calls.length, 0);
});

test("嵌套 JSON 的裸 TOOL 块按花括号配对整段删除", () => {
  const s = 'a\nTOOL{"ppt_create":{"slides":[{"layout":"content","title":"x"}]}}\nb';
  assert.equal(stripBareToolBlocks(s), "a\nb");
});

test("行首「工具名{参数}」也能识别为调用并从正文删掉", () => {
  const content = '我先更新任务清单。\ntodo_write{"tasks":[{"content":"读取课件","status":"done"}]}\n继续。';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].name, "todo_write");
  assert.equal(JSON.parse(r.calls[0].args).tasks.length, 1);
  assert.equal(r.cleaned.includes("todo_write"), false);
});

test("裸 JSON 调用后紧跟的正文不会被吞掉", () => {
  const content = '{"name":"read","arguments":{"path":"a.txt"}}\n读完就继续做下一页。';
  const r = extractBareToolCalls(content, { n: 0 });
  assert.equal(r.calls.length, 1);
  assert.equal(r.cleaned, "读完就继续做下一页。");
});

test("伪 XML 协议（toolName + toolArguments）能识别为调用并从正文清掉", () => {
  const content = '现在添加这一页。<toolName>ppt_add_slide</toolName><toolArguments>{"path":"a.pptx","slide":{"layout":"content","title":"x"}}</toolArguments>';
  const r = extractXmlToolCalls(content, { n: 0 });
  assert.equal(r.found, true);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].name, "ppt_add_slide");
  assert.equal(JSON.parse(r.calls[0].args).slide.title, "x");
  assert.equal(stripToolMarkers(content, true), "现在添加这一页。");
});

test("只剩 Data>工具名</toolName> 残片时正文清空，不残留协议文字", () => {
  assert.equal(stripToolMarkers("Data>ppt_add_slide</toolName>", true), "");
  assert.equal(stripToolMarkers("让我添加页面。 Data>ppt_add_slide</toolName>", true), "让我添加页面。");
});

test("只有工具名没有参数：识别为协议失败但不产生调用", () => {
  const r = extractXmlToolCalls("<toolName>ppt_add_slide</toolName>", { n: 0 });
  assert.equal(r.found, true);
  assert.equal(r.calls.length, 0);
});
