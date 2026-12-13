/* 全链路自验：本地模拟 LLM（OpenAI 兼容 SSE）→ 竹影清风AI工作台（ZYWindAIAgent）完成真实任务 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
// 默认用开发依赖里的 electron（把项目目录作为 app 传入）；验证安装包时用 ZYWINDAIAGENT_EXE 指定 exe
const RELEASE_EXE = path.join(ROOT, "Release", "win-unpacked", "ZYWindAIAgent.exe");
const DEV_ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const EXE = process.env.ZYWINDAIAGENT_EXE || (fs.existsSync(DEV_ELECTRON) ? DEV_ELECTRON : RELEASE_EXE);
const APP = process.env.ZYWINDAIAGENT_APP || (EXE === DEV_ELECTRON ? ROOT : "");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zywindaiagent-check-"));
const WD = path.join(TMP, "workspace");
fs.mkdirSync(WD, { recursive: true });

// 临时模型库（指向本地模拟服务）
const PORT = 18765;
// SMALL_CONTEXT=1 时把上限设为 600 token，用于验证 90% 自动压缩
const CONTEXT_LIMIT = process.env.SMALL_CONTEXT === "1" ? 600 : 32768;
// SELFCHECK_JSON=1（或 --json）时禁用原生 Function Calling，走正文 JSON 协议（验证降级通道）
const JSON_MODE = process.env.SELFCHECK_JSON === "1" || process.argv.includes("--json");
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
  currentModel: { id: "mock", route: 0 }, customModels: [], extraSystem: "", disableFC: JSON_MODE,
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
    // 工具结果：原生 FC 走 tool 角色；JSON 协议降级后以 user 角色「[工具 xxx 返回]」回传
    const resultMsgs = (j.messages || []).filter((m) =>
      m.role === "tool" || (m.role === "user" && typeof m.content === "string" && m.content.startsWith("[工具 ")));
    const toolMsgs = resultMsgs.map((m) => String(m.content || ""));
    // 本轮之前模型调用过哪些工具（原生 FC 看 tool_calls；JSON 协议看回传的工具结果前缀）
    const called = (name) => {
      const viaCalls = (j.messages || [])
        .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
        .reduce((n, m) => n + m.tool_calls.filter((t) => t && t.function && t.function.name === name).length, 0);
      const viaJson = toolMsgs.filter((t) => t.startsWith("[工具 " + name + " 返回]")).length;
      return viaCalls + viaJson;
    };
    const hasBadCall = toolMsgs.some((t) => /工具调用参数错误/.test(t));
    const tc = (id, name, args, index = 0) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
    const C = {
      todo: called("todo_write"), write: called("write"), read: called("read"), edit: called("edit"),
      glob: called("glob"), present: called("present"), bad: hasBadCall ? 1 : 0,
      pwsh: called("pwsh"), jobs: called("job_list"),
    };
    let content = "", toolCalls = [];
    if (!C.todo) {
      content = "好的，我先建立任务清单。";
      toolCalls = [tc("call_todo", "todo_write", { todos: [
        { content: "写 smoke.txt", status: "in_progress" },
        { content: "改内容并校验", status: "pending" },
      ] })];
    } else if (!C.write) {
      content = "现在写文件。";
      toolCalls = [tc("call_write", "write", { file_path: "smoke.txt", content: "hello" })];
    } else if (!C.read) {
      content = "读一下确认写对了。";
      toolCalls = [tc("call_read", "read", { file_path: "smoke.txt" })];
    } else if (!C.edit) {
      content = "现在替换文件里的内容。";
      toolCalls = [tc("call_edit", "edit", { file_path: "smoke.txt", old_string: "hello", new_string: "hello zywindaiagent" })];
    } else if (!C.glob) {
      content = "并行查找文件、搜索内容，并加载技能。";
      toolCalls = [
        tc("call_glob", "glob", { pattern: "*.txt" }, 0),
        tc("call_grep", "grep", { pattern: "zywindaiagent", include: "*.txt" }, 1),
        tc("call_skill", "skill", { action: "load", name: "代码审查清单" }, 2),
      ];
    } else if (!C.present) {
      content = "把结果声明为交付物。";
      toolCalls = [tc("call_present", "present", { files: [{ path: "smoke.txt", description: "自验产物" }] })];
    } else if (!C.bad) {
      // 故意只传 file_path，验证参数错误能回传给模型并在 UI 显示报错
      content = "再试一次，故意漏掉参数看看反馈。";
      toolCalls = [tc("call_bad", "write", { file_path: "smoke.txt" })];
    } else if (!C.pwsh) {
      content = "执行命令验证。";
      toolCalls = [tc("call_cmd", "pwsh", { command: "echo zywindaiagent" })];
    } else if (!C.jobs) {
      content = "看看后台任务列表。";
      toolCalls = [tc("call_jobs", "job_list", {})];
    } else {
      content = "任务完成：建清单、写文件、读回、改写、并行检索、加载技能、声明交付、参数纠错、命令验证、后台任务查询全部走通。";
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (obj) => res.write("data: " + JSON.stringify(obj) + "\n\n");
    send({ choices: [{ delta: { reasoning_content: "模拟思考过程..." } }] });
    // JSON 协议降级：把调用写进正文的 ```json 代码块，由 Agent 的兜底解析执行
    const payload = JSON_MODE && toolCalls.length
      ? content + "\n```json\n" + JSON.stringify(toolCalls.map((c) => ({
          tool: c.function.name, args: JSON.parse(c.function.arguments || "{}"),
        }))) + "\n```"
      : content;
    for (const ch of payload) send({ choices: [{ delta: { content: ch } }] });
    if (!JSON_MODE) {
      for (const tc of toolCalls) {
        send({ choices: [{ delta: { tool_calls: [tc] } }] });
      }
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
        // 单窗口设计：没有多标签栏也算通过（tabs 恒为 0）
        return (j.before.tabs === 2 && j.after.tabs === 1 && j.before.convs === j.after.convs) ||
          (j.noTabs === true && j.before.tabs === 0 && j.before.convs === j.after.convs);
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
      mpOk = j.shown && j.testBtns > 0 && j.tested && j.formShown && j.previewOk &&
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
    // 技能体系：系统提示里必须有可用技能目录（名称为准），skill 工具能按名加载正文
    const skillOk = sysLog.includes("个技能（以下是目录") && sysLog.includes("代码审查清单") &&
      (sysLog.includes("## 审查顺序") || sysLog.includes("## 使用场景"));
    let toolUiOk = false;
    try {
      const line = out.split("\n").find((l) => l.startsWith("TURN_UI_OK "));
      const j = JSON.parse(line.slice("TURN_UI_OK ".length));
      // JSON 协议降级时正文与工具结果都是普通消息，动作行重建方式不同：只校验核心不变量
      toolUiOk = JSON_MODE
        ? j.spinLeft === 0 && j.errBoxes >= 1 && j.artifactCards >= 1 && j.turnArtifacts >= 1 &&
          j.ansSeq && j.ansSeq.answers >= 3 && j.ansSeq.ansLast === true && j.split >= 1 &&
          j.proc >= 1 && j.procInner >= 1
        : j.addBadges >= 2 && j.delBadges >= 2 && j.exitBadges >= 1 && j.errBoxes >= 1 &&
          j.spinLeft === 0 && j.artifactCards >= 1 && j.turnArtifacts >= 1 &&
          j.ansSeq && j.ansSeq.answers >= 3 && j.ansSeq.interleaved === true && j.ansSeq.ansLast === true &&
          j.split >= 1 && String(j.splitTxt).includes("MockModel · 测试线路") && String(j.splitTxt).includes("MockModel · 备用线路") &&
          j.proc >= 1 && j.procInner >= 1;
    } catch { /* 判定失败 */ }
    const errFeedbackOk = sysLog.includes("工具调用参数错误") && sysLog.includes("参数 [content]");
    // 访问限制：三档触发器颜色互不相同且已降饱和、每档都有语义图标、
    // 菜单项一律墨色（不带模式色）、对话框里也有一个同步的同一控件
    let accessOk = false;
    try {
      const line = out.split("\n").find((l) => l.startsWith("ACCESS_COLOR "));
      const j = JSON.parse(line.slice("ACCESS_COLOR ".length));
      const btn = j.btn || {};
      const menuColors = Object.values(j.menu || {});
      accessOk = btn.full && btn.full !== btn.workspace && btn.workspace !== btn.readonly && btn.full !== btn.readonly &&
        j.icon && j.icon.full === true && j.icon.workspace === true && j.icon.readonly === true &&
        j.menuNeutral === true && menuColors.length >= 3 && new Set(menuColors).size === 1 &&
        j.chat && j.chat.present === true && j.chat.synced === true && j.chat.color === btn.full &&
        [btn.full, btn.workspace, btn.readonly].every((c) => !/rgb\((220, 38, 38|21, 128, 61|37, 99, 235)\)/.test(String(c)));
    } catch { /* 判定失败 */ }
    const ok = out.includes("SMOKE_TASK_DONE") && out.includes("MULTI_OK") &&
      out.includes("MODEL_PER_SESSION") && out.includes("TOOLSWITCH_OK") && mpOk &&
      ctxOk && ctxJsonOk && tabOk && out.includes("TURN_UI_OK") &&
      memOk && injectOk && visionOk && feedbackOk && skillOk && toolUiOk && errFeedbackOk && accessOk &&
      out.includes("VIEW_TOOL_OK true") && out.includes('"attach":true') && out.includes('"ctxDockInWrap":true') &&
      out.includes('"noHeader":true') && out.includes('"userMenu":true') &&
      out.includes("EVENT tool_start") && out.includes("EVENT artifact") &&
      out.includes("EVENT task_update") && out.includes("EVENT delta") &&
      out.includes("EVENT think") && fs.existsSync(smokeFile) &&
      fs.readFileSync(smokeFile, "utf-8") === "hello zywindaiagent";
    console.log(out.split("\n").filter((l) => /^(SMOKE|MULTI|MODEL_|TOOLSWITCH|CONTEXT|TAB_CLOSE|TURN_UI|MEMORY|VIEW_TOOL|ACCESS_COLOR|EVENT)/.test(l)).join("\n"));
    console.log("smoke.txt:", fs.existsSync(smokeFile) ? fs.readFileSync(smokeFile, "utf-8") : "不存在");
    console.log(ok ? "FULLCHAIN_OK" : "FULLCHAIN_FAIL");
    if (!ok) {
      console.log("--- raw output ---\n" + out.slice(0, 4000));
      process.exitCode = 1;
    }
  });
});
