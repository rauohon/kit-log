// PDF.js setup. The legacy build carries polyfills (the modern build relies on very new
// JS such as Map.prototype.getOrInsertComputed that the installed Edge may lack).
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// One loading task per source file. Manuals are large (up to ~340MB), so PDF.js should
// fetch byte ranges on demand (server answers Range requests) instead of reading it all.
const cache = new Map();

export function getPdf(sourceFileId) {
  if (!cache.has(sourceFileId)) {
    const task = pdfjs.getDocument({
      url: `/api/files/${sourceFileId}`,
      disableAutoFetch: true,
      rangeChunkSize: 1 << 20,
      isEvalSupported: false,
    });
    cache.set(sourceFileId, task);
    task.promise.catch(() => cache.delete(sourceFileId));
  }
  return cache.get(sourceFileId).promise;
}

// Notes people add on top of a PDF (pen strokes, highlights, text boxes) are annotations, separate from
// the printed page, so they can be left out when drawing. Notes baked into a scan cannot.
export const notesMode = (show) => (show ? pdfjs.AnnotationMode.ENABLE : pdfjs.AnnotationMode.DISABLE);
const NOT_NOTES = new Set(['Link', 'Popup', 'Widget']);
export async function hasNotes(pdfPage) {
  return (await pdfPage.getAnnotations()).some((a) => !NOT_NOTES.has(a.subtype));
}

// Keep memory bounded when switching between many manuals.
export function releaseAllExcept(keepIds) {
  for (const [id, task] of cache) {
    if (!keepIds.includes(id)) {
      task.destroy();
      cache.delete(id);
    }
  }
}
