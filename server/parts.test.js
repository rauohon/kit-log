import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb, nowIso } from './db.js';
import { getKit } from './kits.js';
import { importParts, getParts, setStepDone, updateStep, deleteStep, setPartNote, confirmRunner, reviewParts, repairRunnerSplit } from './parts.js';

const fixture = fs.readFileSync(new URL('./fixtures/wing-parts-p4.json', import.meta.url), 'utf8'); // kit-1, doc 1 page 4

function seed(db) {
  const now = nowIso();
  db.prepare("INSERT INTO kit (id, name, created_at, updated_at) VALUES (1, '윙건담 제로', ?, ?)").run(now, now);
  const docId = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (1, 'pdf', 'manual', 1)").run().lastInsertRowid);
  const fileId = Number(db.prepare("INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, 'w.pdf', 1, 'f', 1)").run(docId).lastInsertRowid);
  for (let p = 1; p <= 8; p++) {
    db.prepare('INSERT INTO page (document_id, page_no, source_file_id, file_page, width, height, role) VALUES (?, ?, ?, ?, 595, 842, ?)')
      .run(docId, p, fileId, p, p === 4 ? 'assembly' : 'other');
  }
  return 1;
}
const step = (r, no) => r.steps.find((s) => s.step_no === no);
const runner = (r, name) => r.runners.find((x) => x.name === name);

test('import accumulates steps, parts and runners from the assembly page', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  const res = importParts(db, kitId, fixture);
  assert.equal(res.steps, 6);
  assert.equal(res.parts, 30);
  const r = getParts(db, kitId);
  assert.equal(r.status, 'imported');
  assert.deepEqual(r.runners.map((x) => x.name), ['A', 'B', 'C', 'D1', 'E', 'H']); // F is listed but unused → not kept
  assert.deepEqual(r.sections.map((s) => [s.section, s.title]), [['01', 'HEAD UNIT'], ['02', 'CHEST UNIT']]);
  assert.equal(step(r, '01-3').section, '01');
  const h = runner(r, 'H');
  assert.deepEqual(h.parts.map((p) => p.partNo), [3, 4, 6, 7, 8]);
  assert.deepEqual(h.gaps, [1, 2, 5]);
  assert.equal(h.discard, null);
  assert.equal(r.progress.next, step(r, '01-1').id);
  const kit = getKit(db, kitId);
  assert.equal(kit.step_total, 6);
  assert.equal(kit.step_done, 0);
});

test('completing steps uses their parts; throw-away needs no gaps and is provisional until confirmed', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, fixture);
  let r = getParts(db, kitId);
  r = setStepDone(db, step(r, '01-1').id, true); // H4 E3 H3
  let h = runner(r, 'H');
  assert.equal(h.done, 2);
  assert.ok(h.parts.find((p) => p.partNo === 4).done);
  r = setStepDone(db, step(r, '02-1').id, true); // H8 H6 H7 …
  h = runner(r, 'H');
  assert.equal(h.done, 5);
  assert.equal(h.discard, null, 'gaps 1, 2, 5 still unexplained');
  for (const n of [1, 2, 5]) r = setPartNote(db, h.id, n, 'spare');
  h = runner(r, 'H');
  assert.deepEqual(h.gaps, []);
  assert.deepEqual(h.spares, [1, 2, 5]);
  assert.equal(h.discard, 'provisional');
  r = confirmRunner(db, h.id, 8);
  assert.equal(runner(r, 'H').discard, 'yes');
  // the real runner goes up to 10: 9 and 10 are unexplained again
  r = confirmRunner(db, h.id, 10);
  assert.deepEqual(runner(r, 'H').gaps, [9, 10]);
  assert.equal(runner(r, 'H').discard, null);
  // undoing a step brings the parts back
  r = setStepDone(db, step(r, '02-1').id, false);
  assert.equal(runner(r, 'H').done, 2);
  assert.equal(getKit(db, kitId).step_done, 1);
});

test('a part cut early counts as used without completing its step', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, fixture);
  let r = getParts(db, kitId);
  const d1 = runner(r, 'D1');
  r = setPartNote(db, d1.id, 1, 'used_manual');
  assert.ok(runner(r, 'D1').parts.find((p) => p.partNo === 1).manual);
  assert.equal(runner(r, 'D1').done, 1);
  r = setPartNote(db, d1.id, 1, null);
  assert.equal(runner(r, 'D1').done, 0);
  assert.throws(() => setPartNote(db, d1.id, 1, 'gone'), /status/);
});

test('re-import keeps completion by step number and reports what disappeared', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, fixture);
  let r = getParts(db, kitId);
  setStepDone(db, step(r, '01-2').id, true);
  setStepDone(db, step(r, '02-1').id, true);
  const data = JSON.parse(fixture);
  data.pages[0].steps = data.pages[0].steps.filter((s) => s.step !== '02-1');
  data.pages[0].steps[0].x = 0.1;
  data.pages[0].steps[0].y = 0.2;
  const res = importParts(db, kitId, JSON.stringify(data));
  assert.equal(res.steps, 5);
  assert.equal(res.keptDone, 1);
  assert.equal(res.removed, 1);
  assert.equal(res.lostDone, 1);
  r = getParts(db, kitId);
  assert.equal(step(r, '01-2').completed, 1);
  assert.equal(step(r, '01-1').x, 0.1);
  assert.equal(r.steps.length, 5);
});

test('step edits: parts list with duplicates, repeat multiplies need, bad part rolls back, delete', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, fixture);
  let r = getParts(db, kitId);
  const s = step(r, '01-1');
  r = updateStep(db, s.id, { parts: ['H4', 'H4', 'Z1'], repeat: 2, x: 0.5, y: 0.25 });
  const p = runner(r, 'H').parts.find((x) => x.partNo === 4);
  assert.equal(p.needed, 4); // 2 in the step × repeat 2
  assert.ok(runner(r, 'Z'));
  assert.ok(!runner(r, 'E').parts.some((x) => x.partNo === 3), 'E3 removed from the step');
  assert.throws(() => updateStep(db, s.id, { parts: ['H4', '??'] }), /부품 표기/);
  assert.equal(runner(getParts(db, kitId), 'H').parts.find((x) => x.partNo === 4).needed, 4, 'unchanged after the failed edit');
  r = updateStep(db, s.id, { step: '01-1b' });
  assert.ok(step(r, '01-1b'));
  r = deleteStep(db, s.id);
  assert.equal(r.steps.length, 5);
  assert.ok(!runner(r, 'Z'), 'runner only that step used is pruned');
  r = reviewParts(db, kitId);
  assert.equal(r.status, 'reviewed');
});

test('invalid JSON is refused', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  assert.throws(() => importParts(db, kitId, '{"kind":"parts","pages":[{"page":4,"steps":[{"step":"1","parts":["?"]}]}]}'), /검증 오류/);
  assert.equal(getParts(db, kitId).steps.length, 0);
});

test('a dropped hyphen (D12 for D1-2) is restored from the section runner lists, on import and in saved data', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  const data = JSON.parse(fixture); // section 01 lists A B C D1 E H
  data.pages[0].steps[0].parts.push('D12');
  importParts(db, kitId, JSON.stringify(data));
  let r = getParts(db, kitId);
  assert.ok(!runner(r, 'D'), 'no runner D');
  assert.ok(runner(r, 'D1').parts.some((p) => p.partNo === 2));

  // data saved before the fix: runner D part 13 on step 01-1, with a part position labelled "D13"
  const s = step(r, '01-1');
  const dId = Number(db.prepare("INSERT INTO runner (kit_id, name) VALUES (?, 'D')").run(kitId).lastInsertRowid);
  db.prepare('INSERT INTO step_part (step_id, runner_id, part_no, qty) VALUES (?, ?, 13, 1)').run(s.id, dId);
  db.prepare("INSERT INTO part_spot (page_id, label, x, y) VALUES (?, 'D13', 0.5, 0.5)").run(s.page_id);
  assert.equal(repairRunnerSplit(db, kitId, { dryRun: true }).moved, 1);
  const res = repairRunnerSplit(db, kitId);
  assert.deepEqual([res.moved, res.spots], [1, 1]);
  r = getParts(db, kitId);
  assert.ok(!runner(r, 'D'), 'runner D pruned');
  assert.ok(step(r, '01-1').parts.some((p) => p.runner === 'D1' && p.partNo === 3));
  assert.equal(db.prepare('SELECT label FROM part_spot WHERE page_id = ?').get(s.page_id).label, 'D1-3');
});

test('a page-scoped import leaves a same-numbered step on another page alone', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, fixture); // page 4: 01-1 …
  db.prepare("UPDATE page SET role = 'assembly' WHERE page_no = 5").run();
  const other = { schemaVersion: '1.1', kind: 'parts', kitId: 'kit-1', pages: [{ doc: 1, page: 5, steps: [{ step: '01-1', parts: ['A1'] }] }] };
  const res = importParts(db, kitId, JSON.stringify(other));
  assert.equal(res.removed, 0);
  const r = getParts(db, kitId);
  assert.equal(r.steps.filter((s) => s.step_no === '01-1').length, 2, 'page 4 kept its 01-1');
  assert.equal(r.steps.length, 7);
});

test('"이어서" continuations fold into the step they continue: one shown step, parts merged, checked off together', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  db.prepare("UPDATE page SET role = 'assembly' WHERE page_no IN (5, 6)").run();
  const data = { schemaVersion: '1.1', kind: 'parts', kitId: 'kit-1', pages: [
    { doc: 1, page: 5, steps: [{ step: '01-1', parts: ['A1'] }] },
    { doc: 1, page: 6, steps: [{ step: '01-1 이어서', repeat: 2, parts: ['A2'] }, { step: '01-2', parts: ['A3'] }] },
  ] };
  importParts(db, kitId, JSON.stringify(data));
  let r = getParts(db, kitId);
  assert.deepEqual(r.steps.map((s) => s.step_no), ['01-1', '01-2']);
  assert.equal(r.progress.steps, 2);
  const s = step(r, '01-1');
  const a2 = s.parts.find((p) => p.partNo === 2);
  assert.equal(a2.qty, 2, 'continuation ×2 folded into qty');
  assert.equal(a2.rowQty, 1);
  assert.notEqual(a2.pageId, s.page_id, 'printed on the next page');
  assert.deepEqual(runner(r, 'A').parts.find((p) => p.partNo === 2).steps, [s.id], 'used in the shown step');
  r = setStepDone(db, s.id, true);
  assert.ok(step(r, '01-1').completed);
  assert.equal(runner(r, 'A').parts.find((p) => p.partNo === 2).used, 2, 'the continuation was checked off too');
  assert.equal(getKit(db, kitId).step_total, 2);
  assert.equal(getKit(db, kitId).step_done, 1);
  r = setStepDone(db, s.id, false);
  assert.equal(runner(r, 'A').parts.find((p) => p.partNo === 2).used, 0);
});
