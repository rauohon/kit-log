// Page → image for the external AI. Long edge 2400px: small decal numbers stay readable
// (1000px blurs them; docs §06). Images smaller than that are not upscaled.
// Format: JPG by default — a colour scan as PNG is ~9MB per page (measured 2026-11-17), which
// AI chat uploads may reject or silently downscale (and downscaling blurs the numbers).
import { getPdf, notesMode } from './pdf.js';

export const LONG_EDGE = 2400;

// Deterministic output size from the stored page size, so prompts can state it without rendering.
export function exportSize(page, kind) {
  const long = Math.max(page.width, page.height);
  const s = kind === 'pdf' ? LONG_EDGE / long : Math.min(1, LONG_EDGE / long);
  return { width: Math.round(page.width * s), height: Math.round(page.height * s) };
}

const unsafe = /[\\/:*?"<>|\s]+/g;
export const safeName = (s) => s.replace(unsafe, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'kit';

// "<kit>_d<doc>_p<page>.<ext>" — doc/page are exactly what the AI must echo back in the JSON.
export const FORMATS = {
  jpg: { label: 'JPG (작음)', mime: 'image/jpeg', ext: 'jpg', quality: 0.9 },
  png: { label: 'PNG (무손실)', mime: 'image/png', ext: 'png' },
};
export const exportFileName = (kitName, docSeq, pageNo, format = 'jpg') =>
  `${safeName(kitName)}_d${docSeq}_p${String(pageNo).padStart(3, '0')}.${FORMATS[format].ext}`;

async function canvasToBytes(canvas, format) {
  const f = FORMATS[format];
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('이미지 변환 실패'))), f.mime, f.quality));
  return new Uint8Array(await blob.arrayBuffer());
}

// For an AI to read, so notes drawn on top of the PDF are always left out (they cover the numbers).
export async function renderPageImage(page, kind, format = 'jpg') {
  const { width, height } = exportSize(page, kind);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  if (kind === 'pdf') {
    const doc = await getPdf(page.source_file_id);
    const p = await doc.getPage(page.file_page);
    const viewport = p.getViewport({ scale: width / p.getViewport({ scale: 1 }).width });
    await p.render({ canvas, viewport, annotationMode: notesMode(false) }).promise;
  } else {
    const img = new Image();
    img.decoding = 'async';
    img.src = `/api/files/${page.source_file_id}`;
    await img.decode(); // EXIF orientation is applied by the browser, matching the stored size
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);
  }
  return canvasToBytes(canvas, format);
}

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
