// Server-side page rendering for the local AI (no browser needed): PDF pages via PDF.js on
// @napi-rs/canvas (prebuilt binaries, PDF.js's own Node canvas), photos with EXIF orientation applied
// so the result matches the page size stored at import (pageinfo.js) and what the viewer shows.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { imageSize } from 'image-size';

const require = createRequire(import.meta.url);
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const asDir = (p) => p.replace(/\\/g, '/') + '/';
const PDF_OPTS = {
  isEvalSupported: false,
  disableFontFace: true, // glyphs drawn as paths: no system fonts needed
  standardFontDataUrl: asDir(path.join(PDFJS_DIR, 'standard_fonts')),
  cMapUrl: asDir(path.join(PDFJS_DIR, 'cmaps')),
  cMapPacked: true,
};

// One open PDF at a time is enough: a job walks one document page by page.
let open = null; // { abs, task, doc }
async function pdfDoc(abs) {
  if (open?.abs === abs) return open.doc;
  await closePdf();
  const task = getDocument({ ...PDF_OPTS, data: new Uint8Array(await fs.readFile(abs)) });
  open = { abs, task, doc: await task.promise };
  return open.doc;
}
export async function closePdf() {
  const o = open;
  open = null;
  if (o) await o.task.destroy();
}

// EXIF orientation → canvas transform for an image drawn at (0,0) with displayed size (w, h)
const ORIENT = {
  2: (w) => [-1, 0, 0, 1, w, 0],
  3: (w, h) => [-1, 0, 0, -1, w, h],
  4: (w, h) => [1, 0, 0, -1, 0, h],
  5: () => [0, 1, 1, 0, 0, 0],
  6: (w) => [0, 1, -1, 0, w, 0],
  7: (w, h) => [0, -1, -1, 0, w, h],
  8: (w, h) => [0, -1, 1, 0, 0, h],
};

// 0 = AnnotationMode.DISABLE: pen notes added on top of the PDF (slashes over decal numbers…) are left
// out, so the AI reads the printed page. The file itself is not changed.
const NO_NOTES = 0;

// Render a page so its long edge is `longEdge` px (images are never upscaled). Returns a canvas.
export async function renderPage(abs, kind, filePage, longEdge) {
  if (kind === 'pdf') {
    const doc = await pdfDoc(abs);
    const p = await doc.getPage(filePage);
    const base = p.getViewport({ scale: 1 });
    const viewport = p.getViewport({ scale: longEdge / Math.max(base.width, base.height) });
    const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await p.render({ canvas, canvasContext: ctx, viewport, annotationMode: NO_NOTES }).promise;
    p.cleanup();
    return canvas;
  }
  const buf = await fs.readFile(abs);
  const raw = imageSize(buf);
  const img = await loadImage(buf);
  const o = raw.orientation ?? 1;
  const swap = o >= 5 && o <= 8;
  const W0 = swap ? raw.height : raw.width; // displayed size
  const H0 = swap ? raw.width : raw.height;
  // the decoder may already have applied the rotation: then the decoded size is the displayed size
  const already = swap ? img.width === W0 && img.width !== raw.width : false;
  const s = Math.min(1, longEdge / Math.max(W0, H0));
  const canvas = createCanvas(Math.round(W0 * s), Math.round(H0 * s));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(s, s);
  if (ORIENT[o] && !already) ctx.transform(...ORIENT[o](W0, H0));
  ctx.drawImage(img, 0, 0);
  return canvas;
}

// A region of a canvas (pixels), scaled — for tiles and zoomed re-reads.
export function crop(src, x, y, w, h, scale = 1) {
  x = Math.max(0, Math.min(src.width - w, Math.round(x)));
  y = Math.max(0, Math.min(src.height - h, Math.round(y)));
  const c = createCanvas(Math.round(w * scale), Math.round(h * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
  return { canvas: c, x, y };
}

export const toPng = (canvas) => canvas.encode('png');
