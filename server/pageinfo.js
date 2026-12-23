// Page count and intrinsic size per page. Sizes only fix the aspect ratio;
// overlay coordinates are normalized 0..1, so units (PDF points vs pixels) don't matter.
import fs from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { imageSizeFromFile } from 'image-size/fromFile';

export async function pdfPages(absPath) {
  const data = new Uint8Array(await fs.readFile(absPath));
  const task = getDocument({ data, isEvalSupported: false, disableFontFace: true });
  const doc = await task.promise;
  try {
    const labels = await doc.getPageLabels();
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const p = await doc.getPage(i);
      const vp = p.getViewport({ scale: 1 });
      pages.push({ filePage: i, width: vp.width, height: vp.height, printedNo: labels?.[i - 1] || null });
      p.cleanup();
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

// Browsers apply EXIF orientation when displaying, so report the displayed size.
export async function imagePage(absPath) {
  const s = await imageSizeFromFile(absPath);
  const rotated = s.orientation >= 5 && s.orientation <= 8;
  return { filePage: 1, width: rotated ? s.height : s.width, height: rotated ? s.width : s.height, printedNo: null };
}
