/**
 * 统一视觉处理层：让支持视觉的模型真正“看清”图片。
 *
 * 设计目标（对齐主流视觉模型的最佳实践）：
 * 1. detail 分级：low 快速粗看 / auto 常规 / high 高分辨率细看 / tile 超大图分块精读
 * 2. 智能缩放：不再把 20MB 原图整张 base64 塞进上下文，按最长边限制重采样，省 token 且更稳
 * 3. 局部裁剪：x/y/w/h 支持像素或百分比，把感兴趣区域放大到模型可辨识的尺寸
 * 4. 分块精读：超大截图/设计稿按 tile 切块，每块独立成图，细节不丢
 * 5. token 预算：按模型的 512 分块规则估算用量，工具层可据此拒绝超限请求
 * 6. 元信息回传：尺寸/格式/缩放/估算 token 一并给模型，让它知道自己在看什么
 *
 * 图像处理优先用 Electron 内置 nativeImage（零新增依赖），纯 Node 环境自动降级为原图透传。
 */
import fs from "fs";
import path from "path";
import { memoryRoot } from "./memory";

export type DetailLevel = "low" | "auto" | "high" | "tile";

export interface ImageSize { width: number; height: number; format: string }
export interface CropRect { x: number; y: number; width: number; height: number }

export interface VisionImage {
  url: string;          // OpenAI 兼容 data URL
  name: string;         // 文件名 / 分块名
  width: number;
  height: number;
  detail: DetailLevel;
  tokens: number;       // 估算图片 token
  note: string;         // 处理说明（缩放 / 裁剪 / 分块）
}

export interface VisionResult {
  images: VisionImage[];
  totalTokens: number;
  lines: string[];      // 给模型看的文字元信息
}

const SUPPORTED = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const MIME: Record<string, string> = {
  png: "image/png", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
};
/** 各 detail 级别的最长边上限。low 省 token，high 保细节，auto 折中。 */
const DETAIL_MAX_EDGE: Record<DetailLevel, number> = {
  low: 512, auto: 1568, high: 2048, tile: 2048,
};
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_IMAGES = 12;
const MAX_TILES = 16;
const TILE_SIZE = 1400;
const TILE_OVERLAP = 120;

/** Electron nativeImage 可能为 null（纯 Node 自验环境） */
let nativeImage: any = null;
try { nativeImage = require("electron").nativeImage || null; } catch { /* 纯 Node 环境降级 */ }

export function isSupportedImage(file: string): boolean {
  return SUPPORTED.test(String(file || ""));
}

/** 从文件头读取图片尺寸，零依赖、不解码，用于 detail 决策与 token 估算 */
export function imageSize(file: string): ImageSize | null {
  try {
    const head = Buffer.alloc(64);
    const fd = fs.openSync(file, "r");
    const n = fs.readSync(fd, head, 0, 64, 0);
    fs.closeSync(fd);
    if (n < 12) return null;

    // PNG: IHDR 中 width@16 height@20（大端）
    if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      return n >= 24 ? { width: head.readUInt32BE(16), height: head.readUInt32BE(20), format: "png" } : null;
    }
    // GIF: width@6 height@8（小端 16 位）
    const gif = head.subarray(0, 6).toString("ascii");
    if (gif === "GIF87a" || gif === "GIF89a") {
      return { width: head.readUInt16LE(6), height: head.readUInt16LE(8), format: "gif" };
    }
    // BMP: width@18 height@22（小端 32 位，高度可为负表示顶行在下）
    if (head[0] === 0x42 && head[1] === 0x4D) {
      return { width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)), format: "bmp" };
    }
    // WebP: RIFF/WEBP + VP8 / VP8L / VP8X 三种编码的尺寸位置不同
    if (head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") {
      const kind = head.subarray(12, 16).toString("ascii");
      if (kind === "VP8 ") return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff, format: "webp" };
      if (kind === "VP8L") {
        const bits = head.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: "webp" };
      }
      if (kind === "VP8X") return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1, format: "webp" };
    }
    // JPEG: 顺序扫描 SOF 标记（C0-C3 / C5-C7 / C9-CB / CD-CF）
    if (head[0] === 0xff && head[1] === 0xd8) {
      const buf = fs.readFileSync(file);
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m === 0xd9 || m === 0xda) break;
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        const sof = (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) ||
          (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
        if (sof) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), format: "jpeg" };
        i += 2 + len;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 按主流视觉模型的 512px 分块规则估算图片 token */
export function estimateTokens(width: number, height: number, detail: DetailLevel): number {
  if (detail === "low") return 85;
  const scale = Math.min(1, 2048 / Math.max(width, height, 1));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const tiles = Math.ceil(w / 512) * Math.ceil(h / 512);
  return 85 + tiles * 100;
}

/** 百分比（"25%" / 0.25）或像素统一换算成裁剪矩形，并夹到图片边界内 */
export function resolveCrop(crop: any, width: number, height: number): CropRect | null {
  if (!crop || typeof crop !== "object") return null;
  const num = (v: any, base: number): number => {
    if (typeof v === "string" && v.trim().endsWith("%")) return Math.round(parseFloat(v) / 100 * base);
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    // 0~1 的小数按百分比处理（如 0.5 = 一半），像素坐标通常远大于 1
    return n > 0 && n <= 1 ? Math.round(n * base) : Math.round(n);
  };
  const x = Math.max(0, Math.min(width - 1, num(crop.x ?? 0, width)));
  const y = Math.max(0, Math.min(height - 1, num(crop.y ?? 0, height)));
  const w = Math.max(1, Math.min(width - x, num(crop.width ?? width - x, width)));
  const h = Math.max(1, Math.min(height - y, num(crop.height ?? height - y, height)));
  return { x, y, width: w, height: h };
}

/** 超大图分块：带重叠，避免边缘细节在切缝处丢失 */
export function tileRects(width: number, height: number, tile = TILE_SIZE, overlap = TILE_OVERLAP): CropRect[] {
  const out: CropRect[] = [];
  const stepX = Math.max(1, tile - overlap);
  const stepY = Math.max(1, tile - overlap);
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      out.push({ x, y, width: Math.min(tile, width - x), height: Math.min(tile, height - y) });
      if (out.length >= MAX_TILES) return out;
    }
  }
  return out.length ? out : [{ x: 0, y: 0, width, height }];
}

function toDataUrl(buf: Buffer, mime: string): string {
  return `data:${mime};base64,${buf.toString("base64")}`;
}

/** 单图处理：裁剪 → 按 detail 最长边缩放 → data URL，附带元信息 */
export function loadImage(file: string, detail: DetailLevel = "auto", crop?: CropRect): VisionImage | null {
  const size = imageSize(file);
  if (!size) return null;
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { return null; }
  if (bytes > MAX_BYTES) return null;

  let w = size.width;
  let h = size.height;
  let buf: Buffer;
  let mime = MIME[size.format] || "image/png";
  const notes: string[] = [];

  // nativeImage 可用时做裁剪/重采样；不可用则原图透传（保证功能不崩）
  if (nativeImage) {
    try {
      let img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) {
        if (crop) {
          img = img.crop({ x: crop.x, y: crop.y, width: crop.width, height: crop.height });
          w = crop.width; h = crop.height;
          notes.push(`裁剪 ${w}×${h}`);
        }
        const maxEdge = DETAIL_MAX_EDGE[detail];
        if (Math.max(w, h) > maxEdge) {
          const scale = maxEdge / Math.max(w, h);
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          img = img.resize({ width: tw, height: th, quality: "best" });
          const rs = img.getSize();
          w = rs.width || tw; h = rs.height || th;
          notes.push(`缩放至 ${w}×${h}`);
        }
        buf = img.toPNG();
        mime = "image/png";
      } else {
        buf = fs.readFileSync(file);
      }
    } catch {
      buf = fs.readFileSync(file);
    }
  } else {
    buf = fs.readFileSync(file);
    if (crop) notes.push("局部裁剪需 Electron 图像处理，已传原图");
  }

  // 裁剪后 nativeImage 尺寸可能与请求不同，以实际 buf 为准重新估算
  const effDetail: DetailLevel = detail === "tile" ? "high" : detail;
  return {
    url: toDataUrl(buf, mime),
    name: path.basename(file),
    width: w, height: h,
    detail: effDetail,
    tokens: estimateTokens(w, h, effDetail),
    note: notes.join("，") || `原图 ${w}×${h}`,
  };
}

/** 分块精读：把超大图切成多张独立图片，每块都能被模型高分辨率辨识 */
export function loadImageTiles(file: string): VisionImage[] {
  const size = imageSize(file);
  if (!size) return [];
  const rects = tileRects(size.width, size.height);
  const out: VisionImage[] = [];
  for (let i = 0; i < rects.length; i++) {
    const img = loadImage(file, "high", rects[i]);
    if (!img) continue;
    img.name = `${path.basename(file)} · 区块${i + 1}/${rects.length} (${rects[i].x},${rects[i].y})`;
    img.note = `分块精读 ${rects[i].width}×${rects[i].height}，${img.note}`;
    out.push(img);
  }
  return out;
}

/** 下载网络图片到工作目录的 uploads（带超时/大小上限/协议白名单） */
export async function downloadImage(url: string, workdir: string): Promise<string | null> {
  let u: URL;
  try { u = new URL(String(url || "")); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(u.toString(), {
      signal: ctrl.signal,
      headers: { "user-agent": "ZYWindAIAgent/1.0", accept: "image/*" },
    });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return null;
    const ext = SUPPORTED.test(u.pathname) ? path.extname(u.pathname).toLowerCase() : ".png";
    const dir = path.join(memoryRoot(workdir), "uploads");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, Date.now() + "_net_" + Math.random().toString(36).slice(2, 6) + ext);
    fs.writeFileSync(p, buf);
    return p;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const VISION_LIMITS = { MAX_IMAGES, MAX_TILES, TILE_SIZE, MAX_BYTES };
