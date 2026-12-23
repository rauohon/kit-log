import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb, nowIso } from './db.js';
import { getKit } from './kits.js';
import {
  importDecals, listDecals, addDecal, updateDecal, deleteDecal, setDecalProgress, reviewDecals, addMark, deleteMark,
} from './decals.js';

const real = fs.readFileSync(new URL('./fixtures/wing-cam-decal-d2p11.json', import.meta.url), 'utf8');

// kit with two documents (16 and 11 pages) like the real wing-zero kit; doc 2 page 11 is the decal page
function seed(db) {
  const now = nowIso();
  // id 11 = the fixture's kitId, so there is no kitId warning
  const kitId = 11;
  db.prepare("INSERT INTO kit (id, name, created_at, updated_at) VALUES (11, '윙제로커스텀', ?, ?)").run(now, now);
  [16, 11].forEach((n, di) => {
    const docId = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'images', ?, ?)").run(kitId, `doc${di + 1}`, di + 1).lastInsertRowid);
    for (let p = 1; p <= n; p++) {
      const fileId = Number(db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 1, ?, ?)').run(docId, `k/${di}/${p}.jpg`, `${di}-${p}`, p).lastInsertRowid);
      db.prepare('INSERT INTO page (document_id, page_no, source_file_id, width, height, role) VALUES (?, ?, ?, 1696, 2400, ?)')
        .run(docId, p, fileId, di === 1 && p === 11 ? 'decal' : 'other');
    }
  });
  return kitId;
}

const decalPageId = (db, kitId) => getKit(db, kitId).documents[1].pages[10].id;

test('import stores every location, links oppositeOf, and sets the status', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  const r = importDecals(db, kitId, real);
  assert.equal(r.added, 58);
  assert.equal(r.pages, 1);
  const list = listDecals(db, kitId);
  assert.equal(list.status, 'imported');
  assert.equal(list.locations.length, 58);
  const byId = new Map(list.locations.map((l) => [l.id, l]));
  const two = list.locations.find((l) => l.number === '2');
  assert.equal(byId.get(two.opposite_of_id).number, '1');
  assert.equal(list.locations.filter((l) => l.count === 2).length, 20);
  const kit = getKit(db, kitId);
  assert.equal(kit.decal_total, 58 + 20);
  assert.equal(kit.decal_done, 0);
});

test('invalid JSON is refused and nothing is stored', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  assert.throws(() => importDecals(db, kitId, '{"kind":"decal","pages":[{"doc":9,"page":1,"decals":[]}]}'), /검증 오류/);
  assert.equal(listDecals(db, kitId).locations.length, 0);
  assert.equal(listDecals(db, kitId).status, 'none');
});

test('progress is kept across re-import when the location barely moved', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importDecals(db, kitId, real);
  const locs = listDecals(db, kitId).locations;
  const one = locs.find((l) => l.number === '1');
  const pair = locs.find((l) => l.number === '35' && l.count === 2);
  setDecalProgress(db, one.id, 1);
  setDecalProgress(db, pair.id, 2);

  // second AI answer: everything nudged up by 0.008 (the drift seen in the real result), "1" dropped
  const data = JSON.parse(real);
  data.pages[0].decals = data.pages[0].decals.filter((d) => d.number !== '1').map((d) => ({ ...d, y: d.y - 0.008 }));
  data.pages[0].decals.find((d) => d.id === 'd2p11-002').oppositeOf = undefined;
  const r = importDecals(db, kitId, JSON.stringify(data));
  assert.equal(r.kept, 57);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 1);
  assert.equal(r.keptDone, 1);
  assert.equal(r.lostDone, 1);
  const after = listDecals(db, kitId).locations;
  const pairAfter = after.find((l) => l.id === pair.id);
  assert.equal(pairAfter.done, 2);
  assert.ok(Math.abs(pairAfter.y - (pair.y - 0.008)) < 1e-9);
  assert.equal(getKit(db, kitId).decal_done, 2);
});

test('review edits: add, move, change count clamps progress, delete, review completes', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importDecals(db, kitId, real);
  const pageId = decalPageId(db, kitId);
  const added = addDecal(db, pageId, { number: '40', x: 0.5, y: 0.5 });
  assert.equal(added.reviewed, 1);
  assert.throws(() => addDecal(db, pageId, { number: '', x: 0.5, y: 0.5 }), /번호/);
  assert.throws(() => addDecal(db, pageId, { number: '1', x: 1.5, y: 0.5 }), /0~1/);

  const pair = listDecals(db, kitId).locations.find((l) => l.count === 2);
  setDecalProgress(db, pair.id, 2);
  const moved = updateDecal(db, pair.id, { x: 0.3, y: 0.31, count: 1 });
  assert.equal(moved.x, 0.3);
  assert.equal(moved.done, 1);
  assert.throws(() => setDecalProgress(db, pair.id, 2), /0~1/);
  assert.equal(setDecalProgress(db, pair.id, 0).done, 0);

  assert.ok(deleteDecal(db, added.id));
  assert.ok(!deleteDecal(db, added.id));

  const done = reviewDecals(db, kitId);
  assert.equal(done.status, 'reviewed');
  assert.ok(done.job.reviewed_at);
  assert.ok(done.locations.every((l) => l.reviewed === 1));
});

test('free slashes are stored per page and can be removed', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  const pageId = decalPageId(db, kitId);
  const m = addMark(db, pageId, { x1: 0.1, y1: 0.1, x2: 0.12, y2: 0.08 });
  assert.equal(listDecals(db, kitId).marks.length, 1);
  assert.throws(() => addMark(db, pageId, { x1: 0.1, y1: 0.1, x2: 2, y2: 0 }), /x2/);
  assert.ok(deleteMark(db, m.id));
  assert.equal(listDecals(db, kitId).marks.length, 0);
});
