import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { scanRoot, parseKitName } from './scan.js';
import { importKit, getKit } from './kits.js';
import { relocateMissing } from './files.js';

// Minimal valid PDF with `n` pages of 200x300pt (pdf.js tolerates the loose xref).
function tinyPdf(n) {
  const kids = Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ');
  let body = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[${kids}]/Count ${n}>>endobj\n`;
  for (let i = 0; i < n; i++) body += `${3 + i} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 300]>>endobj\n`;
  return body + 'trailer<</Root 1 0 R>>\n%%EOF\n';
}
// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-'));
  const w = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), data);
  };
  w('천막.pdf', tinyPdf(3));
  w('건담/윙제로/본체.pdf', tinyPdf(2));
  w('건담/윙제로/에칭.pdf', tinyPdf(1));
  w('건담/뉴(완)/p10.png', PNG);
  w('건담/뉴(완)/p2.png', PNG);
  w('무한신성/네메시스(완)/a.pdf', tinyPdf(1));
  w('무한신성/네메시스(완)/b.png', PNG);
  return root;
}

test('parseKitName strips (완) and marks complete', () => {
  assert.deepEqual(parseKitName('rg뉴(완)'), { name: 'rg뉴', complete: true });
  assert.deepEqual(parseKitName('크샤트리아'), { name: '크샤트리아', complete: false });
});

test('scanRoot groups folders into kits with folder, documents and natural image order', async () => {
  const root = fixture();
  const { kits } = await scanRoot(root);
  const by = Object.fromEntries(kits.map((k) => [k.key, k]));
  assert.deepEqual(Object.keys(by).sort(), ['건담/뉴(완)', '건담/윙제로', '무한신성/네메시스(완)', '천막.pdf'].sort());
  assert.equal(by['천막.pdf'].folder, null);
  assert.equal(by['건담/윙제로'].folder, '건담');
  assert.equal(by['건담/윙제로'].documents.length, 2);
  assert.ok(by['건담/윙제로'].flags.includes('multiple_pdfs'));
  const nu = by['건담/뉴(완)'];
  assert.equal(nu.buildStatus, 'complete');
  assert.deepEqual(nu.documents[0].files.map((f) => f.rel), ['건담/뉴(완)/p2.png', '건담/뉴(완)/p10.png']);
  assert.ok(by['무한신성/네메시스(완)'].flags.includes('pdf_and_images'));
});

test('importKit stores documents and pages in document order', async () => {
  const root = fixture();
  const db = openDb(':memory:');
  const { kits } = await scanRoot(root);
  const wing = kits.find((k) => k.key === '건담/윙제로');
  const r = await importKit(db, root, wing);
  assert.equal(r.pages, 3);
  const kit = getKit(db, r.kitId);
  assert.equal(kit.page_count, 3);
  assert.deepEqual(kit.documents.map((d) => d.pages.map((p) => p.page_no)), [[1, 2], [1]]);
  assert.equal(kit.documents[0].pages[0].width, 200);
});

test('relocateMissing follows a renamed folder by fingerprint', async () => {
  const root = fixture();
  const db = openDb(':memory:');
  const { kits } = await scanRoot(root);
  const r = await importKit(db, root, kits.find((k) => k.key === '건담/윙제로'));
  fs.renameSync(path.join(root, '건담/윙제로'), path.join(root, '건담/윙제로(완)'));
  const out = await relocateMissing(db, root);
  assert.equal(out.moved.length, 2);
  assert.equal(out.missing.length, 0);
  const files = getKit(db, r.kitId).documents.flatMap((d) => d.files.map((f) => f.rel_path));
  assert.ok(files.every((p) => p.startsWith('건담/윙제로(완)/')));
});

test('relocateMissing marks files that are really gone', async () => {
  const root = fixture();
  const db = openDb(':memory:');
  const { kits } = await scanRoot(root);
  await importKit(db, root, kits.find((k) => k.key === '천막.pdf'));
  // Move out of the root instead of deleting: on Windows a fresh file may be held open by
  // antivirus, and a deleted-but-held file stays visible ("delete pending").
  fs.renameSync(path.join(root, '천막.pdf'), path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-out-')), '천막.pdf'));
  const out = await relocateMissing(db, root);
  assert.equal(out.missing.length, 1);
  assert.equal(db.prepare('SELECT missing FROM source_file').get().missing, 1);
});

test('scanRoot can scan one folder inside the root with the same kit rules', async () => {
  const root = fixture();
  const one = await scanRoot(root, path.join(root, '건담', '뉴(완)'));
  assert.deepEqual(one.kits.map((k) => [k.key, k.name, k.buildStatus, k.folder]), [['건담/뉴(완)', '뉴', 'complete', '건담']]);
  const series = await scanRoot(root, path.join(root, '건담'));
  assert.deepEqual(series.kits.map((k) => k.key).sort(), ['건담/뉴(완)', '건담/윙제로']);
  // loose PDFs count as kits only at the root itself
  assert.ok(!series.kits.some((k) => k.key === '천막.pdf'));
});

test('importing more files from an already-imported folder adds them to that kit', async () => {
  const root = fixture();
  const db = openDb(':memory:');
  const { kits } = await scanRoot(root);
  const wing = kits.find((k) => k.key === '건담/윙제로');
  const first = await importKit(db, root, { ...wing, documents: [wing.documents[0]] });
  // later: the second PDF of the same folder is imported (e.g. scanned afterwards)
  const second = await importKit(db, root, { ...wing, documents: [wing.documents[1]] });
  assert.equal(second.kitId, first.kitId);
  assert.equal(second.addedToExisting, true);
  const kit = getKit(db, first.kitId);
  assert.deepEqual(kit.documents.map((d) => [d.title, d.seq]), [['본체', 1], ['에칭', 2]]);
});
