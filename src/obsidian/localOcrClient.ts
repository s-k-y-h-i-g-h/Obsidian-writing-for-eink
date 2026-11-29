import { requestUrl, type RequestUrlResponse } from "obsidian";
import type { OcrLine } from "../core/ocrTypes";

/**
 * Self-hosted OCR client (e.g. MinerU 2.5 on your own machine).
 * Posts the stroke crop as base64 to `<url>/ocr` and gets text back.
 * Works on desktop and mobile through Obsidian's `requestUrl` (no CORS).
 */

export interface LocalOcrConfig {
  /** Base url of the OCR server, e.g. http://192.168.10.11:8300 */
  url: string;
  timeoutMs: number;
  /** "fast" = one-pass text recognition (default), "layout" = layout analysis with boxes. */
  mode?: "fast" | "layout";
}

interface ServerBlock {
  type?: string;
  content?: string;
  /** Normalized [x1, y1, x2, y2] in 0..1, if the server provides it. */
  bbox?: number[];
}

class LocalOcrError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = "LocalOcrError";
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t = 0;
  const timeout = new Promise<never>((_, reject) => {
    t = window.setTimeout(() => reject(new LocalOcrError(`The OCR server did not answer within ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => window.clearTimeout(t));
}

/** Width and height straight from the PNG header (IHDR), no decoding. */
function pngSize(buf: ArrayBuffer): { w: number; h: number } {
  if (buf.byteLength > 24) {
    const v = new DataView(buf);
    if (v.getUint32(0) === 0x89504e47) return { w: v.getUint32(16), h: v.getUint32(20) };
  }
  return { w: 1240, h: 1754 };
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Turn the server's answer into OcrLines in image coordinates. */
function toOcrLines(text: string, blocks: ServerBlock[] | undefined, w: number, h: number): OcrLine[] {
  const src: ServerBlock[] =
    blocks && blocks.length
      ? blocks.filter((b) => b.content && b.content.trim())
      : (text || "")
          .split(/\n+/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((content) => ({ content }));
  const n = Math.max(1, src.length);
  return src.map((b, i) => {
    const content = (b.content || "").trim();
    const box =
      b.bbox && b.bbox.length === 4 && b.bbox[2] > b.bbox[0] && b.bbox[3] > b.bbox[1]
        ? { x: b.bbox[0] * w, y: b.bbox[1] * h, w: Math.max(1, (b.bbox[2] - b.bbox[0]) * w), h: Math.max(1, (b.bbox[3] - b.bbox[1]) * h) }
        : { x: 0, y: (i * h) / n, w, h: h / n };
    const words = content.split(/\s+/).filter(Boolean);
    const ww = box.w / Math.max(1, words.length);
    return {
      text: content,
      box,
      words: words.map((t, j) => ({ text: t, confidence: 0.9, box: { x: box.x + j * ww, y: box.y, w: ww, h: box.h } })),
    };
  });
}

/** Recognise one PNG; returns the lines in the image's pixel coordinates. */
export async function recognizeLocal(png: ArrayBuffer, cfg: LocalOcrConfig): Promise<OcrLine[]> {
  const base = cfg.url.replace(/\/+$/, "");
  if (!base) throw new LocalOcrError("No local OCR server address is set");
  let res: RequestUrlResponse;
  try {
    res = await withTimeout(
      requestUrl({
        url: `${base}/ocr`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_b64: toBase64(png), mode: cfg.mode ?? "fast" }),
      }),
      cfg.timeoutMs,
    );
  } catch (e) {
    if (e instanceof LocalOcrError) throw e;
    throw new LocalOcrError(`Cannot reach the OCR server at ${base} (${e instanceof Error ? e.message : String(e)})`);
  }
  if (res.status >= 400) {
    throw new LocalOcrError(`OCR server error ${res.status}: ${(res.text || "").slice(0, 200)}`, res.status);
  }
  let data: { text?: string; blocks?: ServerBlock[] };
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new LocalOcrError("The OCR server answered with something that is not JSON");
  }
  const { w, h } = pngSize(png);
  return toOcrLines(data.text || "", data.blocks, w, h);
}

/** Small probe used by the settings test. */
export async function healthLocal(url: string): Promise<boolean> {
  const base = url.replace(/\/+$/, "");
  if (!base) return false;
  try {
    const res = await withTimeout(requestUrl({ url: `${base}/health` }), 8000);
    return res.status === 200;
  } catch {
    return false;
  }
}
