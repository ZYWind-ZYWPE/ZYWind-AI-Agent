/**
 * 全栈项目脚手架：把"从零搭一个可跑的项目"变成一次工具调用。
 * 生成的是真实可运行的最小工程（前端 + API + 测试 + 文档），不是占位注释。
 * 绝不覆盖已存在文件（除非 overwrite=true），避免把用户代码冲掉。
 */
import fs from "fs";
import path from "path";

export type Stack = "fullstack" | "react" | "node" | "python" | "static";

export interface ScaffoldResult {
  root: string;
  files: string[];
  skipped: string[];
  run: string[];
  urls: string[];
  notes: string;
}

function safeName(name: string): string {
  const s = String(name || "app").trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return s || "app";
}

const VITE_CONFIG = `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": "http://127.0.0.1:3001" },
  },
});
`;

const TS_CONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src"]
}
`;

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>__TITLE__</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;

const MAIN_TSX = `import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
`;

const APP_TSX = `import { useEffect, useState } from "react";

type Health = { ok: boolean; service: string; time: string } | null;

export default function App() {
  const [health, setHealth] = useState<Health>(null);
  const [text, setText] = useState("");
  const [echo, setEcho] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/health").then((r) => r.json()).then(setHealth).catch((e) => setError(String(e)));
  }, []);

  async function send() {
    setError("");
    try {
      const r = await fetch("/api/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const d = await r.json();
      setEcho(d.echo || "");
    } catch (e) { setError(String(e)); }
  }

  return (
    <main className="page">
      <section className="card">
        <span className="badge">{health?.ok ? "API 已连接" : "等待 API"}</span>
        <h1>__TITLE__</h1>
        <p className="sub">React + Vite + TypeScript 前端，Node 原生 HTTP API，开箱即跑。</p>
        <div className="row">
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="输入内容试试 API" />
          <button onClick={send}>发送</button>
        </div>
        {echo && <p className="result">服务端返回：{echo}</p>}
        {error && <p className="error">{error}</p>}
        <p className="meta">{health?.service} · {health?.time}</p>
      </section>
    </main>
  );
}
`;

const STYLES_CSS = `* { box-sizing: border-box; }
body { margin: 0; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; background: #f5f7f6; color: #1f2a26; }
.page { min-height: 100vh; display: grid; place-items: center; padding: 24px; }
.card { width: min(680px, 100%); background: #fff; border-radius: 18px; padding: 36px; box-shadow: 0 12px 40px rgba(31,42,38,.08); }
.badge { display: inline-block; font-size: 12px; color: #2e6e5a; background: #e8f2ee; border-radius: 999px; padding: 4px 12px; }
h1 { margin: 14px 0 6px; font-size: 30px; }
.sub, .meta { color: #6b7770; }
.row { display: flex; gap: 10px; margin: 24px 0 12px; }
input { flex: 1; padding: 10px 14px; border: 1px solid #d8e0dc; border-radius: 10px; font-size: 14px; }
button { padding: 10px 20px; border: 0; border-radius: 10px; background: #2e6e5a; color: #fff; cursor: pointer; }
button:hover { background: #245647; }
.result { color: #2e6e5a; font-weight: 600; }
.error { color: #b42318; }
`;

const SERVER_MJS = `import http from "node:http";

const PORT = Number(process.env.PORT || 3001);

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, { ok: true, service: "__NAME__-api", time: new Date().toISOString() });
  }
  if (req.method === "POST" && url.pathname === "/api/echo") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const body = JSON.parse(raw || "{}");
      return json(res, 200, { echo: String(body.text || "") });
    } catch { return json(res, 400, { error: "JSON 格式错误" }); }
  }
  return json(res, 404, { error: "Not Found" });
});

server.listen(PORT, "127.0.0.1", () => console.log("API ready on http://127.0.0.1:" + PORT));
`;

const DEV_MJS = `import { spawn } from "node:child_process";

const children = [];
function run(label, cmd, args) {
  const c = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
  c.on("exit", (code) => { if (code && code !== 0) process.exitCode = code; });
  children.push(c);
}
run("web", "npx", ["vite"]);
run("api", "node", ["server/index.mjs"]);
process.on("SIGINT", () => { children.forEach((c) => c.kill()); process.exit(0); });
`;

const API_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const PORT = 3999;
const child = spawn(process.execPath, ["server/index.mjs"], { env: { ...process.env, PORT: String(PORT) }, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 300));

test("health", async () => {
  const r = await fetch("http://127.0.0.1:" + PORT + "/api/health");
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test("echo", async () => {
  const r = await fetch("http://127.0.0.1:" + PORT + "/api/echo", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "你好" }),
  });
  assert.equal((await r.json()).echo, "你好");
});

test.after(() => child.kill());
`;

const README = (title: string, stack: Stack) => `# ${title}

由竹影清风 AI 工作台生成的可运行工程（模板：${stack}）。

## 启动
\`\`\`bash
npm install
npm run dev
\`\`\`
- 前端：http://127.0.0.1:5173
- API：http://127.0.0.1:3001/api/health

## 测试
\`\`\`bash
npm test
\`\`\`

## 结构
- \`src/\` 前端源码
- \`server/index.mjs\` Node 原生 HTTP API（零后端依赖）
- \`vite.config.ts\` 开发代理，/api 自动转发到 3001
- \`.env.example\` 环境变量样例

## 下一步
1. 在 \`src/App.tsx\` 里替换示例页面。
2. 在 \`server/index.mjs\` 里增加路由；数据库先连再写 SQL。
3. 密钥放 \`.env\`，不要写进源码。
`;

const PY_APP = `from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI(title="__TITLE__")

class EchoIn(BaseModel):
    text: str

@app.get("/api/health")
def health():
    return {"ok": True, "service": "__NAME__-api"}

@app.post("/api/echo")
def echo(body: EchoIn):
    return {"echo": body.text}
`;

const PY_TEST = `from fastapi.testclient import TestClient
from app import app

client = TestClient(app)

def test_health():
    assert client.get("/api/health").json()["ok"] is True

def test_echo():
    assert client.post("/api/echo", json={"text": "你好"}).json()["echo"] == "你好"
`;

const STATIC_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>__TITLE__</title><link rel="stylesheet" href="styles.css"/></head>
<body><main><h1>__TITLE__</h1><p>零依赖静态站点，直接用浏览器打开即可。</p><button id="btn">点我</button><p id="out"></p></main>
<script src="app.js"></script></body></html>
`;

const STATIC_JS = `document.getElementById("btn").addEventListener("click", () => {
  document.getElementById("out").textContent = "Hello from __TITLE__!";
});
`;

const STATIC_CSS = `body { margin:0; min-height:100vh; display:grid; place-items:center; font-family:system-ui,"Microsoft YaHei",sans-serif; background:#f5f7f6; color:#1f2a26; }
main { background:#fff; padding:40px; border-radius:18px; box-shadow:0 12px 40px rgba(31,42,38,.08); text-align:center; }
button { border:0; background:#2e6e5a; color:#fff; padding:10px 20px; border-radius:10px; cursor:pointer; }
`;

/** 生成一套工程。overwrite=false 时已存在文件一律跳过。 */
export function scaffoldProject(
  root: string, stack: Stack, name: string, overwrite = false,
): ScaffoldResult {
  const st = (["fullstack", "react", "node", "python", "static"].includes(String(stack)) ? String(stack) : "fullstack") as Stack;
  const nm = safeName(name || path.basename(root));
  const title = String(name || nm);
  const files: Record<string, string> = {};
  const put = (rel: string, content: string) => { files[rel] = content.replace(/__TITLE__/g, title).replace(/__NAME__/g, nm); };

  if (st === "fullstack" || st === "react") {
    put("package.json", JSON.stringify({
      name: nm, version: "0.1.0", private: true, type: "module",
      scripts: {
        dev: st === "fullstack" ? "node scripts/dev.mjs" : "vite",
        build: "tsc --noEmit && vite build",
        preview: "vite preview",
        test: st === "fullstack" ? "node --test tests/api.test.mjs" : "echo '暂无前端单测'",
      },
      dependencies: { react: "^18.3.1", "react-dom": "^18.3.1" },
      devDependencies: { "@types/react": "^18.3.12", "@types/react-dom": "^18.3.1", "@vitejs/plugin-react": "^4.3.4", typescript: "^5.6.3", vite: "^5.4.11" },
    }, null, 2) + "\n");
    put("index.html", INDEX_HTML);
    put("vite.config.ts", VITE_CONFIG);
    put("tsconfig.json", TS_CONFIG);
    put("src/main.tsx", MAIN_TSX);
    put("src/App.tsx", APP_TSX);
    put("src/styles.css", STYLES_CSS);
    put(".gitignore", "node_modules\ndist\n.env\n*.log\n");
    put(".env.example", "PORT=3001\nVITE_API_BASE=/api\n");
  }
  if (st === "fullstack" || st === "node") {
    if (st === "node") {
      put("package.json", JSON.stringify({
        name: nm, version: "0.1.0", private: true, type: "module",
        scripts: { dev: "node server/index.mjs", start: "node server/index.mjs", test: "node --test tests/api.test.mjs" },
      }, null, 2) + "\n");
      put(".gitignore", "node_modules\n.env\n*.log\n");
      put(".env.example", "PORT=3001\n");
    }
    put("server/index.mjs", SERVER_MJS);
    put("scripts/dev.mjs", DEV_MJS);
    put("tests/api.test.mjs", API_TEST);
  }
  if (st === "python") {
    put("app.py", PY_APP);
    put("requirements.txt", "fastapi>=0.110\nuvicorn>=0.27\npytest>=8.0\nhttpx>=0.27\n");
    put("tests/test_app.py", PY_TEST);
    put(".gitignore", "__pycache__\n.venv\n*.pyc\n");
  }
  if (st === "static") {
    put("index.html", STATIC_HTML);
    put("app.js", STATIC_JS);
    put("styles.css", STATIC_CSS);
  }
  put("README.md", README(title, st));

  fs.mkdirSync(root, { recursive: true });
  const written: string[] = [];
  const skipped: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    if (fs.existsSync(target) && !overwrite) { skipped.push(rel); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
    written.push(rel);
  }
  const run = st === "python"
    ? ["python -m venv .venv", "pip install -r requirements.txt", "uvicorn app:app --reload --port 3001"]
    : st === "static" ? ["直接双击 index.html 或用 python -m http.server 5173"]
      : ["npm install", "npm run dev", "npm test"];
  const urls = st === "static" ? ["http://127.0.0.1:5173"]
    : ["http://127.0.0.1:5173", "http://127.0.0.1:3001/api/health"];
  return {
    root, files: written, skipped, run, urls,
    notes: skipped.length ? `已跳过 ${skipped.length} 个已存在文件（传 overwrite:true 才覆盖）。` : "全新工程已生成。",
  };
}
