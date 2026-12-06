/* 全链路自验：本地模拟 LLM（OpenAI 兼容 SSE）→ 竹影清风AI工作台（ZYWindAIAgent）完成真实任务 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const EXE = process.env.ZYWINDAIAGENT_EXE || path.join(ROOT, "Release", "win-unpacked", "ZYWindAIAgent.exe");
const APP = process.env.ZYWINDAIAGENT_APP || "";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-check-"));
const WD = path.join(TMP, "workspace");
fs.mkdirSync(WD, { recursive: true });

// 临时模型库（指向本地模拟服务）
const PORT = 18765;
// SMALL_CONTEXT=1 时把上限设为 600 token，用于验证 90% 自动压缩
const CONTEXT_LIMIT = process.env.SMALL_CONTEXT === "1" ? 600 : 32768;
const modelsPath = path.join(TMP, "models.json");
fs.writeFileSync(modelsPath, JSON.stringify({
  models: [{
    id: "mock", name: "MockModel", routes: [{
      label: "测试线路", provider: "openai", base_url: `http://127.0.0.1:${PORT}/v1`,
      api_key: "sk-test", model_name: "mock-1", temperature: 0.1,
    }, {
      label: "备用线路", provider: "openai", base_url: `http://127.0.0.1:${PORT}/v1`,
      api_key: "sk-test", model_name: "mock-2", temperature: 0.1,
    }],
  }],
}), "utf-8");
// 临时 userData 配置
const cfgPath = path.join(TMP, "userData");
fs.mkdirSync(cfgPath, { recursive: true });
fs.writeFileSync(path.join(cfgPath, "settings.json"), JSON.stringify({
  modelsPath, workdir: WD, maxSteps: 12,
  currentModel: { id: "mock", route: 0 }, customModels: [], extraSystem: "", disableFC: false,
}), "utf-8");

const server = http.createServer((req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ data: [{ id: "mock-1", context_length: CONTEXT_LIMIT }] }));
  }
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404); return res.end("not found");
  }
  let body = "";
  req.on("data", (d) => body += d);
  req.on("end", () => {
    const j = JSON.parse(body);
    // 记录每轮系统提示 + 完整消息，用于验证约定注入与图片附件
    const sys = (j.messages || []).find((m) => m.role === "system")?.content || "";
    try {
      fs.appendFileSync(path.join(TMP, "system.log"),
        "SYS:" + sys + "\nMSG:" + JSON.stringify(j.messages || []) + "\n=====\n", "utf-8");
    } catch { /* 忽略 */ }
    const toolMsgs = (j.messages || []).filter((m) => m.role === "tool").map((m) => String(m.content || ""));
    const hasToolResult = toolMsgs.length > 0;
    const hasWritten = toolMsgs.some((t) => /已写入/.test(t));
    const hasReplaced = toolMsgs.some((t) => /已替换/.test(t));
    const hasRead = toolMsgs.some((t) => /本次第 \d+-\d+ 行/.test(t));
    const hasCmd = toolMsgs.some((t) => /退出码：0/.test(t));
    const hasBadCall = toolMsgs.some((t) => /工具调用参数错误/.test(t));
    const tc = (id, name, args) => ({ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
    let content = "", toolCalls = [];
    if (!hasToolResult) {
      content = "好的，我先建立任务清单。";
      toolCalls = [tc("call_todo", "todo_write", { tasks: [
        { title: "写 smoke.txt", status: "doing" },
        { title: "总结任务", status: "todo" },
      ] })];
    } else if (!hasWritten) {
      content = "现在写文件。";
      toolCalls = [tc("call_write", "write_file", { path: "smoke.txt", content: "hello" })];
    } else if (!hasReplaced) {
      content = "现在替换文件里的内容。";
      toolCalls = [tc("call_replace", "write_file", { path: "smoke.txt", old_text: "hello", new_text: "hello zywindaiagent" })];
    } else if (!hasRead) {
      content = "读一下确认改对了。";
      toolCalls = [tc("call_read", "read_file", { path: "smoke.txt" })];
    } else if (!hasCmd) {
      content = "执行命令验证。";
      toolCalls = [tc("call_cmd", "run_command", { command: "echo zywindaiagent" })];
    } else if (!hasBadCall) {
      // 故意只传 path，验证参数错误能回传给模型并在 UI 显示报错
      content = "再试一次，故意漏掉参数看看反馈。";
      toolCalls = [tc("call_bad", "write_file", { path: "smoke.txt" })];
    } else {
      content = "任务完成，已替换文件、拿到命令返回并验证错误反馈。";
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (obj) => res.write("data: " + JSON.stringify(obj) + "\n\n");
    send({ choices: [{ delta: { reasoning_content: "模拟思考过程..." } }] });
    for (const ch of content) send({ choices: [{ delta: { content: ch } }] });
    for (const tc of toolCalls) {
      send({ choices: [{ delta: { tool_calls: [tc] } }] });
    }
    send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(EXE, [...(APP ? [APP] : []), `--user-data=${cfgPath}`, `--dev-models=${modelsPath}`, "--smoke", "--smoke-multi", "--smoke-task"], { env, cwd: ROOT });
  let out = "";
  child.stdout.on("data", (d) => out += d.toString());
  child.stderr.on("data", (d) => out += d.toString());
  const timer = setTimeout(() => {
    console.error("自验超时");
    child.kill(); server.close(); process.exit(1);
  }, 60000);
  child.on("exit", () => {
    clearTimeout(timer);
    server.close();
    const smokeFile = path.join(WD, "smoke.txt");
    const tabOk = (() => {
      const line = out.split("\n").find((l) => l.startsWith("TAB_CLOSE_OK "));
      if (!line) return false;
      try {
        const j = JSON.parse(line.slice("TAB_CLOSE_OK ".length));
        return j.before.tabs === 2 && j.after.tabs === 1 && j.before.convs === j.after.convs;
      } catch { return false; }
    })();
    const ctxOk = (() => {
      const line = out.split("\n").find((l) => l.startsWith("CONTEXT_OK "));
      if (!line) return false;
      try {
        const j = JSON.parse(line.slice("CONTEXT_OK ".length));
        return j.max === CONTEXT_LIMIT && j.source === "provider" && j.parts === 5 &&
          j.used > 0 && j.opened && j.rows === 5;
      } catch { return false; }
    })();
    const ctxJsonOk = out.includes('SMOKE_OK models=') && out.includes("oobe=false");
    let mpOk = false;
    try {
      const line = out.split("\n").find((l) => l.startsWith("MODEL_PAGE_OK "));
      const j = JSON.parse(line.slice("MODEL_PAGE_OK ".length));
      mpOk = j.shown && j.builtin > 0 && j.testBtns > 0 && j.tested && j.formShown && j.previewOk &&
        j.customAfter === 1 && j.customFinal === 0 && j.backChat;
    } catch { /* 判定失败 */ }
    let memOk = false;
    try {
      const line = out.split("\n").find((l) => l.startsWith("MEMORY_OK "));
      const j = JSON.parse(line.slice("MEMORY_OK ".length));
      memOk = j.dir && j.longPath && j.dailyPath && j.convention && j.dailyTask && j.dailyAction && j.skillSeed;
    } catch { /* 判定失败 */ }
    let sysLog = "";
    try { sysLog = fs.readFileSync(path.join(TMP, "system.log"), "utf-8"); } catch { /* 判定失败 */ }
    const injectOk = /SYS:[\s\S]*?自验约定使用 ZYWindAIAgent 前缀[\s\S]*?\nMSG:/.test(sysLog) &&
      sysLog.split("=====").length >= 2;
    // 图片附件：落盘到 .ZYWindAIAgent/uploads，并以 image_url 片段发给模型
    const visionOk = sysLog.includes('"image_url"') && sysLog.includes("uploads");
    // 工具改造成效：读文件带行号、命令退出码/输出回传给模型；UI 显示 +N/-N 与 exit 徽标
    const feedbackOk = sysLog.includes("本次第 1-1 行") && sysLog.includes("退出码：0") && sysLog.includes("标准输出：");
    let toolUiOk = false;
    try {
      const line = out.split("\n").find((l) => l.startsWith("TURN_UI_OK "));
      const j = JSON.parse(line.slice("TURN_UI_OK ".length));
      toolUiOk = j.addBadges >= 2 && j.delBadges >= 2 && j.exitBadges >= 1 && j.errBoxes >= 1 &&
        j.spinLeft === 0 && j.artifactCards >= 1 && j.turnArtifacts >= 1 &&
        j.ansSeq && j.ansSeq.answers >= 3 && j.ansSeq.interleaved === true && j.ansSeq.ansLast === true &&
        j.split >= 1 && String(j.splitTxt).includes("MockModel · 测试线路") && String(j.splitTxt).includes("MockModel · 备用线路");
    } catch { /* 判定失败 */ }
    const errFeedbackOk = sysLog.includes("工具调用参数错误") && sysLog.includes("参数 [content, old_text]");
    const ok = out.includes("SMOKE_TASK_DONE") && out.includes("MULTI_OK") &&
      out.includes("MODEL_PER_SESSION") && out.includes("TOOLSWITCH_OK") && mpOk &&
      ctxOk && ctxJsonOk && tabOk && out.includes("TURN_UI_OK") &&
      memOk && injectOk && visionOk && feedbackOk && toolUiOk && errFeedbackOk &&
      out.includes("VIEW_TOOL_OK true") && out.includes('"attach":true') && out.includes('"ctxDockInWrap":true') &&
      out.includes('"noHeader":true') && out.includes('"userMenu":true') &&
      out.includes("EVENT tool_start") && out.includes("EVENT artifact") &&
      out.includes("EVENT task_update") && out.includes("EVENT delta") &&
      out.includes("EVENT think") && fs.existsSync(smokeFile) &&
      fs.readFileSync(smokeFile, "utf-8") === "hello zywindaiagent";
    console.log(out.split("\n").filter((l) => /^(SMOKE|MULTI|MODEL_|TOOLSWITCH|CONTEXT|TAB_CLOSE|TURN_UI|MEMORY|VIEW_TOOL|EVENT)/.test(l)).join("\n"));
    console.log("smoke.txt:", fs.existsSync(smokeFile) ? fs.readFileSync(smokeFile, "utf-8") : "不存在");
    console.log(ok ? "FULLCHAIN_OK" : "FULLCHAIN_FAIL");
    if (!ok) {
      console.log("--- raw output ---\n" + out.slice(0, 4000));
      process.exitCode = 1;
    }
  });
});
