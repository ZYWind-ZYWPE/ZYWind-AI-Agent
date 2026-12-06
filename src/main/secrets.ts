/**
 * 本机敏感字符串加密：AES-256-GCM，密钥单独存放（文件仅当前用户可读）并带完整性校验。
 * 说明：比系统 DPAPI 更可控——部分环境下 DPAPI 跨进程解密会失败，导致令牌丢失。
 * 旧版本遗留的 "enc:"（DPAPI）数据仍尽力兼容读取。
 */
import { app, safeStorage } from "electron";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

let cachedKey: Buffer | null = null;

function keyFile(): string {
  return path.join(app.getPath("userData"), ".zyqf.key");
}

function key(): Buffer {
  if (cachedKey) return cachedKey;
  try {
    const p = keyFile();
    if (fs.existsSync(p)) {
      const b = Buffer.from(fs.readFileSync(p, "utf-8").trim(), "hex");
      if (b.length === 32) { cachedKey = b; return b; }
    }
    const k = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, k.toString("hex"), { encoding: "utf-8", mode: 0o600 });
    cachedKey = k;
    return k;
  } catch {
    // 极端情况下（目录不可写）退化为按用户名+机器名派生，保证仍可解密本机数据
    cachedKey = crypto.createHash("sha256").update("zyqf|" + (process.env.USERNAME || "") + "|" + os.hostname()).digest();
    return cachedKey;
  }
}

export function encryptText(text: string): string {
  if (!text) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return "aes:" + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function decryptText(stored: string): string {
  const raw = String(stored || "");
  if (!raw) return "";
  if (raw.startsWith("aes:")) {
    try {
      const buf = Buffer.from(raw.slice(4), "base64");
      if (buf.length < 29) return "";
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const body = buf.subarray(28);
      const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(body), d.final()]).toString("utf8");
    } catch {
      return "";
    }
  }
  if (raw.startsWith("enc:")) {
    // 旧格式：系统 DPAPI，尽力兼容
    try { return safeStorage.decryptString(Buffer.from(raw.slice(4), "base64")); } catch { return ""; }
  }
  return "";
}
