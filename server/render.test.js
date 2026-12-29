import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderPage, closePdf } from './render.js';

// One 100x100 page: a printed black square at the lower left, a red pen note (Ink) at the upper right.
function notedPdf() {
  const stream = (dict, s) => `<< ${dict} /Length ${s.length} >>\nstream\n${s}\nendstream`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> /Contents 4 0 R /Annots [5 0 R] >>',
    stream('', '0 0 0 rg 0 0 40 40 re f'),
    '<< /Type /Annot /Subtype /Ink /F 4 /Rect [60 60 100 100] /InkList [[60 60 100 100]] /AP << /N 6 0 R >> >>',
    stream('/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Resources << >>', '1 0 0 rg 0 0 40 40 re f'),
  ];
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 7\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

test('renderPage leaves out notes drawn on top of the PDF, keeps the printed page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-render-'));
  const file = path.join(dir, 'noted.pdf');
  try {
    fs.writeFileSync(file, notedPdf(), 'latin1');
    const canvas = await renderPage(file, 'pdf', 1, 100);
    const px = (x, y) => [...canvas.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3);
    assert.deepEqual(px(20, 80), [0, 0, 0]);
    assert.deepEqual(px(80, 20), [255, 255, 255]);
  } finally {
    await closePdf();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
