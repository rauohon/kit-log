import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.js';
import { getKit } from './kits.js';
import { getParts, setStepDone } from './parts.js';
import { setDecalProgress } from './decals.js';
import { markAllDone, undoMarkDone } from './markdone.js';

const T = '2026-01-01T00:00:00.000Z';
// each kit: steps 1, 2, "2 (이어서)", 3 and decals ×1, ×2
function seed() {
  const db = openDb(':memory:');
  for (const k of [1, 2]) {
    db.prepare('INSERT INTO kit (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(k, `kit ${k}`, T, T);
    db.prepare("INSERT INTO document (id, kit_id, kind, title, seq) VALUES (?, ?, 'pdf', 'm', 1)").run(k, k);
    db.prepare("INSERT INTO source_file (id, document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, ?, 1, 'f', 1)").run(k, k, `${k}.pdf`);
    db.prepare('INSERT INTO page (id, document_id, page_no, source_file_id, width, height) VALUES (?, ?, 1, ?, 10, 10)').run(k, k, k);
    ['1', '2', '2 (이어서)', '3'].forEach((no, i) =>
      db.prepare('INSERT INTO assembly_step (id, kit_id, page_id, step_no, seq) VALUES (?, ?, ?, ?, ?)').run(k * 10 + i, k, k, no, i));
    [1, 2].forEach((count, i) =>
      db.prepare("INSERT INTO decal_location (id, page_id, number, x, y, count) VALUES (?, ?, '5', 0.5, 0.5, ?)").run(k * 10 + i, k, count));
  }
  return db;
}
const progress = (db) => ({
  steps: db.prepare('SELECT * FROM step_progress ORDER BY 1').all().map((r) => ({ ...r })),
  decals: db.prepare('SELECT decal_location_id AS id, done_count AS done FROM decal_progress ORDER BY 1').all().map((r) => ({ ...r })),
});
const old = (db) => db.exec(`UPDATE step_progress SET completed_at = '${T}'; UPDATE decal_progress SET updated_at = '${T}'`);

test('marking all fills the rest of this kit only, and undo restores the exact earlier progress', () => {
  const db = seed();
  setStepDone(db, 10, true);
  setDecalProgress(db, 11, 1); // 1 of 2
  setStepDone(db, 20, true);
  old(db);
  const before = progress(db);
  const r = markAllDone(db, 1, { steps: true, decals: true });
  assert.deepEqual([r.steps, r.decals], [2, 2]); // the continuation is not counted on its own
  assert.deepEqual([r.kit.step_done, r.kit.step_total, r.kit.decal_done, r.kit.decal_total], [3, 3, 3, 3]);
  assert.equal(getParts(db, 1).progress.next, null);
  assert.equal(db.prepare('SELECT completed_at AS t FROM step_progress WHERE step_id = 10').get().t, T, 'an earlier date stays');
  assert.deepEqual([getKit(db, 2).step_done, getKit(db, 2).decal_done], [1, 0]);
  undoMarkDone(db, 1, JSON.parse(JSON.stringify(r.undo)));
  assert.deepEqual(progress(db), before);
});

test('steps and decals can be marked apart', () => {
  const db = seed();
  let { kit } = markAllDone(db, 1, { steps: true });
  assert.deepEqual([kit.step_done, kit.decal_done], [3, 0]);
  ({ kit } = markAllDone(db, 2, { decals: true }));
  assert.deepEqual([kit.step_done, kit.decal_done], [0, 3]);
});

test('undo leaves what was changed after the marking, and other kits', () => {
  const db = seed();
  const { undo } = markAllDone(db, 1, { steps: true, decals: true });
  db.exec("UPDATE step_progress SET completed_at = '2099-01-01T00:00:00.000Z' WHERE step_id = 13"); // unchecked and checked again
  db.exec("UPDATE decal_progress SET updated_at = '2099-01-01T00:00:00.000Z' WHERE decal_location_id = 10");
  undoMarkDone(db, 2, undo);
  assert.equal(getKit(db, 1).step_done, 3, 'not through another kit');
  undoMarkDone(db, 1, undo);
  assert.deepEqual(progress(db).steps.map((s) => s.step_id), [13]);
  assert.deepEqual(progress(db).decals, [{ id: 10, done: 1 }]);
});

test('bad requests are refused', () => {
  const db = seed();
  assert.throws(() => markAllDone(db, 9, { steps: true }), { status: 404 });
  assert.throws(() => markAllDone(db, 1, {}), { status: 400 });
  assert.throws(() => undoMarkDone(db, 1, undefined), { status: 400 });
  assert.throws(() => undoMarkDone(db, 1, { at: T, steps: [], decals: [{ id: 10 }] }), { status: 400 });
});
