// Builds an animated GIF from recorded frames, with optional overlays.
import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.js";

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function drawLabel(ctx, text, W) {
  ctx.font = "600 13px system-ui, sans-serif";
  const t = text.length > 70 ? text.slice(0, 67) + "..." : text;
  const w = Math.min(W - 16, ctx.measureText(t).width + 16);
  ctx.fillStyle = "rgba(0,0,0,0.78)";
  ctx.fillRect(8, 8, w, 24);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(t, 16, 25, w - 16);
}

function drawArrow(ctx, x1, y1, x2, y2) {
  ctx.strokeStyle = "#ef4444";
  ctx.fillStyle = "#ef4444";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  const a = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - 12 * Math.cos(a - 0.4), y2 - 12 * Math.sin(a - 0.4));
  ctx.lineTo(x2 - 12 * Math.cos(a + 0.4), y2 - 12 * Math.sin(a + 0.4));
  ctx.closePath();
  ctx.fill();
}

// frames: [{ data: base64 JPEG, w, h, scale, action: { label, x, y, x2, y2, kind } }]
export async function encodeGif(frames, options = {}) {
  const o = {
    showClickIndicators: true, showDragPaths: true, showActionLabels: true,
    showProgressBar: true, showWatermark: true, quality: 10, ...options,
  };
  const W = frames[0].w, H = frames[0].h;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const maxColors = o.quality <= 5 ? 256 : o.quality <= 15 ? 192 : 96;
  const gif = GIFEncoder();

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const bmp = await createImageBitmap(new Blob([b64ToBytes(f.data)], { type: "image/jpeg" }));
    ctx.drawImage(bmp, 0, 0, W, H);
    bmp.close();
    const k = (W / f.w) * f.scale; // CSS px -> GIF px
    const a = f.action || {};
    if (o.showDragPaths && a.kind === "drag" && a.x2 != null) drawArrow(ctx, a.x * k, a.y * k, a.x2 * k, a.y2 * k);
    if (o.showClickIndicators && a.kind === "click" && a.x != null) {
      ctx.strokeStyle = "#f97316";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(a.x * k, a.y * k, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "rgba(249,115,22,0.35)";
      ctx.fill();
    }
    if (o.showActionLabels && a.label) drawLabel(ctx, a.label, W);
    if (o.showProgressBar) {
      ctx.fillStyle = "#f97316";
      ctx.fillRect(0, H - 4, Math.round((W * (i + 1)) / frames.length), 4);
    }
    if (o.showWatermark) {
      ctx.font = "600 11px system-ui, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.strokeStyle = "rgba(0,0,0,0.6)";
      ctx.lineWidth = 3;
      const t = "Open Browser";
      const tw = ctx.measureText(t).width;
      ctx.strokeText(t, W - tw - 10, H - 12);
      ctx.fillText(t, W - tw - 10, H - 12);
    }
    const { data } = ctx.getImageData(0, 0, W, H);
    const palette = quantize(data, maxColors);
    const index = applyPalette(data, palette);
    gif.writeFrame(index, W, H, { palette, delay: i === frames.length - 1 ? 2000 : 900 });
  }
  gif.finish();
  return gif.bytes();
}
