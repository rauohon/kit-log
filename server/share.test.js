import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { exportShare, previewShare, importShare } from './share.js';
import { importParts, getParts, setStepDone, confirmRunner, addPartSpot, savePartSpots, reviewParts } from './parts.js';
import { importDecals, listDecals, setDecalProgress } from './decals.js';
import { getKit } from './kits.js';

function makeKit(db, { name = '키트', docs = [3], tag = 'x', ratio = 1 } = {}) {
  const now = '2026-01-01T00:00:00Z';
  const kitId = Number(db.prepare("INSERT INTO kit (name, note, created_at, updated_at) VALUES (?, '비밀 메모', ?, ?)").run(name, now, now).lastInsertRowid);
  docs.forEach((n, i) => {
    const d = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'pdf', ?, ?)").run(kitId, `내파일이름${i}`, i + 1).lastInsertRowid);
    const f = Number(db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 10, ?, 1)').run(d, `C-secret/${name}/${i}.pdf`, `${tag}${i}`).lastInsertRowid);
    for (let p = 1; p <= n; p++) db.prepare('INSERT INTO page (document_id, page_no, source_file_id, file_page, width, height) VALUES (?, ?, ?, ?, ?, 300)').run(d, p, f, p, 200 * ratio);
  });
  return kitId;
}
const J = (kind, pages) => ({ schemaVersion: '1.1', kind, pages });
function filled(db, opt) {
  const id = makeKit(db, opt);
  importParts(db, id, J('parts', [
    { page: 1, sections: [{ section: '1', title: 'HEAD', runners: ['A', 'D1', 'BASE D'] }], steps: [{ step: '1-1', x: 0.1, y: 0.2, parts: ['A1', 'A1', 'D1-2'] }, { step: '1-2', repeat: 2, parts: ['BaseD-3'] }] },
    { page: 2, steps: [{ step: '1-3', parts: ['A4'] }] },
  ]));
  importDecals(db, id, J('decal', [{ page: 3, decals: [{ id: 'a', number: '1', x: 0.2, y: 0.2, count: 2 }, { id: 'b', number: '2', section: 'B', x: 0.6, y: 0.6 }, { id: 'c', number: '3', section: 'B', x: 0.7, y: 0.6, oppositeOf: '2' }] }]));
  const [p1, p2] = getKit(db, id).documents[0].pages;
  savePartSpots(db, p1.id, [{ label: 'A1', x: 0.3, y: 0.3 }]);
  savePartSpots(db, p2.id, []);
  addPartSpot(db, p1.id, { label: 'D1-2', x: 0.4, y: 0.4 });
  return id;
}

test('a share file restores the same data in another database and holds nothing personal', () => {
  const a = openDb(':memory:');
  const src = filled(a);
  setStepDone(a, getParts(a, src).steps[0].id, true);
  setDecalProgress(a, listDecals(a, src).locations[0].id, 1);
  confirmRunner(a, getParts(a, src).runners[0].id, 9);
  reviewParts(a, src);
  const text = JSON.stringify(exportShare(a, src));
  for (const s of ['비밀', '내파일이름', 'secret', 'completed', 'confirmed', '"done']) assert.ok(!text.includes(s), s);

  const b = openDb(':memory:');
  const dst = makeKit(b, { name: '받는 키트' });
  const p = previewShare(b, dst, JSON.parse(text));
  assert.equal(p.documents[0].match.quality, 'same');
  assert.deepEqual(p.incoming, { steps: 3, decals: 3, spots: 2 });
  assert.deepEqual(p.reviewed, { parts: true, decals: false });
  importShare(b, dst, JSON.parse(text));
  const back = exportShare(b, dst);
  assert.deepEqual(back.documents, JSON.parse(text).documents);
  assert.equal(getKit(b, dst).parts_parse_status, 'imported'); // the receiver still has to review
  assert.equal(getParts(b, dst).steps.filter((s) => s.completed).length, 0);
  assert.ok(getParts(b, dst).runners.every((r) => !r.confirmed_max && r.discard !== 'yes'));
});

test('importing over existing results keeps progress, drops old readings and writes a backup', () => {
  const db = openDb(':memory:');
  const share = exportShare(db, filled(db));
  const dst = makeKit(db, { name: 'b', tag: 'y' });
  importParts(db, dst, J('parts', [{ page: 1, steps: [{ step: '1-1', parts: ['Z9'] }] }, { page: 3, steps: [{ step: '9-9', parts: ['Q1'] }] }]));
  setStepDone(db, getParts(db, dst).steps[0].id, true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-share-'));
  const r = importShare(db, dst, share, { backupDir: dir });
  const g = getParts(db, dst);
  assert.deepEqual(g.steps.map((s) => [s.step_no, !!s.completed]), [['1-1', true], ['1-2', false], ['1-3', false]]);
  assert.ok(!g.runners.some((x) => ['Z', 'Q'].includes(x.name)));
  const old = openDb(path.join(dir, r.backup));
  assert.ok(getParts(old, dst).runners.some((x) => x.name === 'Z'));
  old.close();
});

test('documents match by file, then by page count; a different length is skipped', () => {
  const db = openDb(':memory:');
  const share = exportShare(db, filled(db, { docs: [3, 2] }));
  const swapped = makeKit(db, { name: 's', docs: [2, 3], tag: 'q', ratio: 1.2 });
  const p = previewShare(db, swapped, share);
  assert.deepEqual(p.documents.map((d) => [d.match.title, d.match.quality, d.match.offShape]), [['내파일이름1', 'similar', 3], ['내파일이름0', 'similar', 2]]);
  importShare(db, swapped, share);
  assert.equal(getParts(db, swapped).steps[0].document_id, getKit(db, swapped).documents[1].id);
  const other = makeKit(db, { name: 'o', docs: [7], tag: 'o' });
  assert.equal(previewShare(db, other, share).canImport, false);
  assert.throws(() => importShare(db, other, share), /쪽 수/);
});

test('a broken or foreign file changes nothing', () => {
  const db = openDb(':memory:');
  const share = exportShare(db, filled(db));
  const dst = filled(db, { name: 'b', tag: 'y' });
  const before = JSON.stringify(exportShare(db, dst));
  const bad = structuredClone(share);
  bad.documents[0].pages[2].decals[0].x = 5;
  assert.throws(() => importShare(db, dst, bad), /오류가 1개/);
  for (const f of [null, {}, [], { ...share, version: 2 }, { ...share, documents: [{}] }, { ...share, documents: [{ files: [], pages: [{ width: 1, height: 1, role: 'x' }] }] }]) assert.throws(() => previewShare(db, dst, f), (e) => e.status === 400);
  assert.equal(JSON.stringify(exportShare(db, dst)), before);
  assert.throws(() => exportShare(db, makeKit(db, { name: 'empty', tag: 'e' })), /공유할 데이터가 없습니다/);
});
