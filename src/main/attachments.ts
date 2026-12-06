/** 附件处理：选择/拖入/粘贴的文件归一化落盘，图片转 data URL 供模型看图 */
import fs from "fs";
import path from "path";
import type { Attachment, AttachmentInput } from "./types";
import { memoryRoot } from "./memory";
import { loadImage } from "./vision";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MIME_IMAGE: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
};
const MAX_FILE = 25 * 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;

function safeName(name: string): string {
  return String(name || "附件").replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
}

function mimeOf(name: string, mime: string): string {
  if (mime && mime !== "application/octet-stream") return mime;
  return MIME_IMAGE[path.extname(name).toLowerCase()] || "application/octet-stream";
}

export function isImageName(name: string): boolean {
  return IMAGE_EXT.test(String(name || ""));
}

/** 读取本地图片为 OpenAI 兼容 data URL；非图片或超限返回 null */
export function imageDataUrl(file: string): string | null {
  if (!isImageName(file)) return null;
  try {
    const buf = fs.readFileSync(file);
    if (buf.length > MAX_IMAGE) return null;
    const mime = MIME_IMAGE[path.extname(file).toLowerCase()] || "image/png";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function dataUrlToBuffer(url: string): Buffer | null {
  const m = /^data:[^;]+;base64,([\s\S]+)$/.exec(String(url || ""));
  if (!m) return null;
  try { return Buffer.from(m[1], "base64"); } catch { return null; }
}

/** 剪贴板图片/无路径文件落到 工作目录\.ZYWindAIAgent\uploads */
export function saveUpload(workdir: string, name: string, dataUrl: string): string | null {
  const buf = dataUrlToBuffer(dataUrl);
  if (!buf || buf.length > MAX_FILE) return null;
  try {
    const dir = path.join(memoryRoot(workdir), "uploads");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, Date.now() + "_" + Math.random().toString(36).slice(2, 6) + "_" + safeName(name));
    fs.writeFileSync(p, buf);
    return p;
  } catch {
    return null;
  }
}

/** 归一化附件：补齐落盘路径，图片转 data URL */
export function prepareAttachments(workdir: string, inputs: AttachmentInput[] | undefined): Attachment[] {
  const list = Array.isArray(inputs) ? inputs.slice(0, 12) : [];
  const out: Attachment[] = [];
  for (const a of list) {
    let p = String(a.path || "").trim();
    const name = safeName(a.name || path.basename(p || "附件"));
    const mime = mimeOf(name, String(a.mime || ""));
    const size = Number(a.size) || 0;
    if (size > MAX_FILE) continue;
    try {
      if (!p || !fs.existsSync(p)) {
        const saved = saveUpload(workdir, name, String(a.dataUrl || ""));
        if (!saved) continue;
        p = saved;
      }
      const att: Attachment = { name, mime, size: size || fs.statSync(p).size, path: p };
      if (isImageName(name)) {
        // 走统一视觉处理：按 auto 级别智能缩放，避免大图原样 base64 爆 token
        const vision = loadImage(p, "auto");
        if (vision) {
          att.dataUrl = vision.url;
          att.visionInfo = `${vision.width}×${vision.height} · ${vision.detail} · ~${vision.tokens} token${vision.note ? ` · ${vision.note}` : ""}`;
        } else {
          // 视觉层读不出来时退回原图直传，保证附件不丢
          att.dataUrl = imageDataUrl(p) || undefined;
        }
      }
      out.push(att);
    } catch {
      /* 损坏附件跳过，不影响对话 */
    }
  }
  return out;
}

/** 附件信息写进用户消息正文，让模型知道路径并会用 read_file / view_image */
export function attachmentText(atts: Attachment[]): string {
  if (!atts.length) return "";
  const lines = atts.map((a) =>
    `- ${a.name}（${a.mime}，${Math.round(a.size / 1024)} KB）— ${a.path}` +
    (a.dataUrl
      ? ` [图片已随消息发送（${a.visionInfo || "auto 精度"}）；需要放大小字/局部细节时用 view_image 的 crop 或 detail:"high"]`
      : " [可用 read_file 读取内容]")
  );
  return "\n\n[用户上传的附件]\n" + lines.join("\n");
}

/** OpenAI 兼容 image_url 片段 */
export function imageParts(atts: Attachment[]): any[] {
  return atts.filter((a) => !!a.dataUrl).map((a) => ({
    type: "image_url",
    image_url: { url: a.dataUrl, detail: "auto" },
  }));
}
