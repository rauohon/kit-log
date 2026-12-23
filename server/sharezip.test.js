import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { openDb } from './db.js';
import { importKit, getKit, listKits } from './kits.js';
import { importParts, getParts, setStepDone } from './parts.js';
import { exportShare } from './share.js';
import { openShareZip, shareZipInfo, importShareZip, safeFileName, RECEIVED_DIR } from './sharezip.js';

function pdf(n, note) {
  const kids = Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ');
  let b = `%PDF-1.4\n%${note}\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[${kids}]/Count ${n}>>endobj\n`;
  for (let i = 0; i < n; i++) b += `${3 + i} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 300]>>endobj\n`;
  return b + 'trailer<</Root 1 0 R>>\n%%EOF\n';
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-zip-'));

async function sender() {
  const root = tmp();
  fs.mkdirSync(path.join(root, '비밀폴더'));
  fs.writeFileSync(path.join(root, '비밀폴더/a.pdf'), pdf(2, 'a'));
  fs.writeFileSync(path.join(root, '비밀폴더/2.png'), PNG);
  fs.writeFileSync(path.join(root, '비밀폴더/10.png'), Buffer.concat([PNG, Buffer.from('x')]));
  const db = openDb(':memory:');
  const { kitId } = await importKit(db, root, { key: '비밀폴더', name: '../윙: 제로?', documents: [
    { kind: 'pdf', title: '본체', files: [{ rel: '비밀폴더/a.pdf' }] },
    { kind: 'images', title: '이미지 2장', files: [{ rel: '비밀폴더/2.png' }, { rel: '비밀폴더/10.png' }] }] });
  importParts(db, kitId, { schemaVersion: '1.1', kind: 'parts', pages: [{ page: 1, steps: [{ step: '1-1', parts: ['A1', 'D1-2'] }] }, { doc: 2, page: 2, steps: [{ step: '1-2', parts: ['A3'] }] }] });
  setStepDone(db, getParts(db, kitId).steps[0].id, true);
  const zip = path.join(tmp(), 's.zip');
  const z = await openShareZip(db, root, kitId);
  await pipeline(z.stream, fs.createWriteStream(zip));
  return { db, root, kitId, zip, bytes: z.bytes };
}

test('a zip with the manual makes the same kit elsewhere', async () => {
  const s = await sender();
  assert.equal(fs.statSync(s.zip).size, s.bytes);
  assert.equal((await shareZipInfo(s.db, s.root, s.kitId)).bytes, s.bytes);
  assert.ok(!fs.readFileSync(s.zip).includes(Buffer.from('비밀폴더')));
  const db = openDb(':memory:');
  const root = tmp();
  const r = await importShareZip(db, root, s.zip);
  const kit = getKit(db, r.kitId);
  assert.equal(kit.name, '../윙: 제로?');
  assert.deepEqual(kit.documents.map((d) => [d.title, d.pages.length]), [['본체', 2], ['이미지 2장', 2]]);
  assert.deepEqual(exportShare(db, r.kitId).documents, exportShare(s.db, s.kitId).documents);
  assert.equal(kit.step_done, 0);
  for (const f of kit.documents.flatMap((d) => d.files)) assert.ok(f.rel_path.startsWith(`${RECEIVED_DIR}/`) && fs.existsSync(path.join(root, f.rel_path)), f.rel_path);
  await assert.rejects(importShareZip(db, root, s.zip), /이미 "/);
  assert.equal(fs.readdirSync(path.join(root, RECEIVED_DIR)).length, 1);
});

test('a damaged zip leaves no kit and no folder', async () => {
  const s = await sender();
  const good = fs.readFileSync(s.zip);
  const at = good.indexOf('%PDF');
  const flipped = Buffer.from(good);
  flipped[at + 12] ^= 1;
  const entry = Buffer.from(good); // same length, other name: the listed file is not in the zip
  entry.write('9', entry.indexOf('"entry":"1-') + 9);
  const cases = [flipped, entry, good.subarray(0, good.length - 40), good.subarray(100), Buffer.from('hello'), Buffer.alloc(0)];
  for (const [i, b] of cases.entries()) {
    const db = openDb(':memory:');
    const root = tmp();
    const p = path.join(tmp(), 'x.zip');
    fs.writeFileSync(p, b);
    await assert.rejects(importShareZip(db, root, p), (e) => e.status === 400, `case ${i}`);
    assert.equal(listKits(db).length, 0);
    assert.deepEqual(fs.existsSync(path.join(root, RECEIVED_DIR)) ? fs.readdirSync(path.join(root, RECEIVED_DIR)) : [], []);
  }
});

test('names from the file cannot leave the folder', () => {
  for (const n of ['..', '.', '', 'CON', 'nul.pdf', '   ', undefined]) assert.equal(safeFileName(n, 'ok'), 'ok');
  assert.equal(safeFileName('a/..\\b:c. ', 'ok'), 'a_.._b_c');
});

test('a missing original stops the export', async () => {
  const s = await sender();
  fs.unlinkSync(path.join(s.root, '비밀폴더/2.png'));
  await assert.rejects(shareZipInfo(s.db, s.root, s.kitId), (e) => e.status === 410);
});
