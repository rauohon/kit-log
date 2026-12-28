// Small page pictures for the page-marking screen. PDF pages are drawn one or two at a time, latest asked
// first, so what is on screen now comes before what was scrolled past.
import { getPdf } from './pdf.js';

const WIDTH = 420; // px; enough to tell a decal page from an assembly page at the largest size
const queue = [];
let running = 0;

async function draw(page) {
  const doc = await getPdf(page.source_file_id);
  const p = await doc.getPage(page.file_page);
  const viewport = p.getViewport({ scale: WIDTH / p.getViewport({ scale: 1 }).width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await p.render({ canvas, viewport }).promise;
  p.cleanup();
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
  canvas.width = 0; // free the bitmap now, a manual can have 150 pages
  if (!blob) throw new Error('그림을 만들지 못했습니다');
  return URL.createObjectURL(blob);
}
function next() {
  while (running < 2 && queue.length) {
    const job = queue.pop();
    running++;
    draw(job.page).then(job.resolve, job.reject).finally(() => { running--; next(); });
  }
}
// → { promise: object URL (the caller revokes it), cancel() } — cancel works until drawing starts
export function requestThumb(page) {
  const job = { page };
  const promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
  queue.push(job);
  next();
  return { promise, cancel: () => { const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1); return i >= 0; } };
}
