/**
 * 云端连通性排查：解密账号令牌 → 拉模型清单 → 对每个模型发一条最小请求，打印状态码与错误摘要
 * 用法：node scripts/diag-cloud.cjs [只测某个模型id子串]
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = path.join(process.env.APPDATA || "", "zywind-ai-agent");
const BASE = "https://console.zyqf.dpdns.org";

function key() {
  const hex = fs.readFileSync(path.join(DIR, ".zyqf.key"), "utf8").trim();
  return Buffer.from(hex, "hex");
}
function decrypt(raw) {
  const s = String(raw || "");
  if (!s.startsWith("aes:")) return "";
  try {
    const buf = Buffer.from(s.slice(4), "base64");
    const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), body = buf.subarray(28);
    const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  } catch { return ""; }
}

(async () => {
  const acc = JSON.parse(fs.readFileSync(path.join(DIR, "account.json"), "utf8"));
  const token = decrypt(acc.token);
  if (!token) { console.log("TOKEN_FAIL 无法解密 account.json 里的 token"); return; }
  console.log("token ok, len=" + token.length, "expiresAt=" + acc.expiresAt, "now=" + Date.now());

  let models = [];
  try {
    const r = await fetch(BASE + "/api/models", { headers: { Authorization: "Bearer " + token } });
    const j = await r.json().catch(() => ({}));
    console.log("GET /api/models -> " + r.status);
    models = j.models || j.data || j.list || [];
    if (!Array.isArray(models)) models = [];
  } catch (e) { console.log("models ERR " + e.message); return; }
  console.log("models=" + models.length);

  const filter = process.argv[2] || "";
  for (const m of models) {
    if (filter && !String(m.id).includes(filter)) continue;
    const route = (m.routes && m.routes[0]) || m.route || {};
    const body = {
      model: String(m.id),
      route: Number.isInteger(m.routeIdx) ? m.routeIdx : 0,
      messages: [{ role: "user", content: "只回复两个字：收到" }],
    };
    const t0 = Date.now();
    try {
      const r = await fetch(BASE + "/api/ai/chat", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90000),
      });
      const txt = await r.text();
      const ms = Date.now() - t0;
      const brief = txt.replace(/\s+/g, " ").slice(0, 220);
      console.log(`[${r.status}] ${m.id} ${ms}ms  ${brief}`);
    } catch (e) {
      console.log(`[ERR] ${m.id} ${Date.now() - t0}ms  ${e.name}: ${e.message}`);
    }
  }
})();
