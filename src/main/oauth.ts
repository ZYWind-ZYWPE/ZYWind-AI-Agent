/**
 * OOBE 登录窗口：内置浏览器加载统一登录页，PKCE + 127.0.0.1 回环接收授权码。
 * - 登录窗口使用独立的内存会话（非 persist: 分区），关闭即清空 Cookie/缓存。
 * - 只允许停留在登录域名与本机回调上，禁止跳转到其它站点。
 * - 桌面端始终不接触密码与验证码，只拿到一次性授权码。
 */
import { BrowserWindow } from "electron";
import http from "http";
import crypto from "crypto";

const AUTH_ORIGIN = "https://auth.zyqf.dpdns.org";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface LoginOutcome {
  ok: boolean;
  code?: string;
  verifier?: string;
  error?: string;
}

function page(title: string, text: string, color: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;height:100dvh;display:grid;place-items:center;background:#f1f4ef;
font-family:"PingFang SC","Microsoft YaHei",sans-serif;color:#26302c}
.box{text-align:center;padding:34px 40px;background:#fbfaf4;border:1px solid #dde5dc;border-radius:18px}
.mark{width:46px;height:46px;margin:0 auto 14px;border-radius:50%;display:grid;place-items:center;background:${color}22;color:${color};font-size:24px}
b{font-size:17px;display:block;margin-bottom:6px}p{margin:0;font-size:13px;color:#6b7a72}</style></head>
<body><div class="box"><div class="mark">${color === "#2f7d63" ? "✓" : "!"}</div><b>${title}</b><p>${text}</p></div></body></html>`;
}

export function openLoginWindow(parent: BrowserWindow | null): Promise<LoginOutcome> {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  return new Promise<LoginOutcome>((resolve) => {
    let settled = false;
    let server: http.Server | null = null;
    let win: BrowserWindow | null = null;

    const finish = (out: LoginOutcome): void => {
      if (settled) return;
      settled = true;
      try { server?.close(); } catch { /* 忽略 */ }
      server = null;
      if (out.ok) {
        setTimeout(() => {
          try { if (win && !win.isDestroyed()) win.close(); } catch { /* 忽略 */ }
        }, 500);
      }
      resolve(out);
    };

    server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const send = (status: number, html: string): void => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" });
        res.end(html);
      };
      if (u.pathname !== "/callback") { send(404, page("页面不存在", "请回到应用重新登录。", "#b3402f")); return; }
      if ((u.searchParams.get("state") || "") !== state) {
        send(400, page("请求已失效", "登录请求已失效，请回到应用重试。", "#b3402f"));
        return;
      }
      const err = u.searchParams.get("error") || "";
      const code = u.searchParams.get("code") || "";
      if (err || !code) {
        send(400, page("未完成登录", "授权被取消，请回到应用重试。", "#b3402f"));
        finish({ ok: false, error: err || "授权已取消" });
        return;
      }
      send(200, page("登录成功", "正在返回竹影清风AI工作台，本窗口即将关闭。", "#2f7d63"));
      finish({ ok: true, code, verifier });
    });

    server.on("error", (e: any) => finish({ ok: false, error: "本机回调端口启动失败：" + (e?.message || e) }));
    server.listen(0, "127.0.0.1", () => {
      const port = (server!.address() as any).port;
      const redirect = `http://127.0.0.1:${port}/callback`;
      const q = new URLSearchParams({
        client_id: "desktop",
        redirect_uri: redirect,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      win = new BrowserWindow({
        parent: parent && !parent.isDestroyed() ? parent : undefined,
        modal: !!(parent && !parent.isDestroyed()),
        width: 1020,
        height: 790,
        minWidth: 900,
        minHeight: 660,
        title: "登录竹影清风",
        backgroundColor: "#f1f4ef",
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          partition: "zyqf-login",
        },
      });
      win.setMenuBarVisibility(false);
      win.once("ready-to-show", () => { try { win?.show(); } catch { /* 忽略 */ } });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (e, to) => {
        if (!to.startsWith(AUTH_ORIGIN + "/") && !to.startsWith(redirect)) e.preventDefault();
      });
      win.on("closed", () => { win = null; finish({ ok: false, error: "已取消登录" }); });
      win.loadURL(AUTH_ORIGIN + "/?" + q.toString()).catch((e: any) => {
        finish({ ok: false, error: e?.message || "登录页加载失败" });
      });
    });
  });
}
