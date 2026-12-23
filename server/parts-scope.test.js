import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, nowIso, MIGRATIONS, migrate } from './db.js';
import { importParts, getParts, setStepDone } from './parts.js';

// kit with three documents of two pages each
function seed(db) {
  const now = nowIso();
  const kitId = Number(db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES ('bundle', ?, ?)").run(now, now).lastInsertRowid);
  for (let d = 1; d <= 3; d++) {
    const docId = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'pdf', ?, ?)").run(kitId, `doc${d}`, d).lastInsertRowid);
    const fileId = Number(db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 1, ?, 1)').run(docId, `b/${d}.pdf`, `f${d}`).lastInsertRowid);
    for (let p = 1; p <= 2; p++) db.prepare("INSERT INTO page (document_id, page_no, source_file_id, file_page, width, height, role) VALUES (?, ?, ?, ?, 600, 800, 'assembly')").run(docId, p, fileId, p);
  }
  return kitId;
}
const json = (kitId, pages) => JSON.stringify({ schemaVersion: '1.1', kind: 'parts', kitId: `kit-${kitId}`, pages });

test('a document that restarts step numbers is another product: own steps, own runners', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  const r = importParts(db, kitId, json(kitId, [
    { doc: 1, page: 1, steps: [{ step: '01-1', parts: ['A1', 'A2'] }] },
    { doc: 1, page: 2, steps: [{ step: '02-1', parts: ['A3'] }] },
    { doc: 2, page: 1, steps: [{ step: '01-1', parts: ['A1', 'B1'] }] }, // aftermarket: numbering restarts
    { doc: 3, page: 1, steps: [{ step: '03-1', parts: ['A4'] }] }, // continues doc 1 → same product
  ]));
  assert.equal(r.warnings.filter((w) => /에도 있습니다/.test(w.msg)).length, 0, 'same step number in two documents is fine');
  const p = getParts(db, kitId);
  const runners = p.runners.map((x) => `${x.docSeq ?? '*'}:${x.name}:${x.total}`);
  assert.deepEqual(runners, ['*:A:4', '2:A:1', '2:B:1']);
  // completing the main kit's 01-1 does not touch the aftermarket's 01-1
  const main011 = p.steps.find((s) => s.step_no === '01-1' && s.doc_seq === 1);
  const after = setStepDone(db, main011.id, true);
  assert.equal(after.runners.find((x) => x.name === 'A' && x.documentId === null).done, 2);
  assert.equal(after.runners.find((x) => x.name === 'A' && x.docSeq === 2).done, 0);
  assert.equal(after.steps.find((s) => s.step_no === '01-1' && s.doc_seq === 2).completed, 0);
});

test('re-reading one document keeps completion per document', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, json(kitId, [
    { doc: 1, page: 1, steps: [{ step: '01-1', parts: ['A1'] }] },
    { doc: 2, page: 1, steps: [{ step: '01-1', parts: ['A1'] }] },
  ]));
  let p = getParts(db, kitId);
  setStepDone(db, p.steps.find((s) => s.doc_seq === 2).id, true);
  const r = importParts(db, kitId, json(kitId, [{ doc: 1, page: 1, steps: [{ step: '01-1', parts: ['A1', 'A2'] }] }]));
  assert.equal(r.keptDone, 0, "doc 1's 01-1 was never done");
  p = getParts(db, kitId);
  assert.equal(p.steps.find((s) => s.doc_seq === 2).completed, 1, "doc 2's 01-1 untouched");
  assert.equal(p.steps.length, 2);
});

test('sections are per document', () => {
  const db = openDb(':memory:');
  const kitId = seed(db);
  importParts(db, kitId, json(kitId, [
    { doc: 1, page: 1, sections: [{ section: '01', title: 'HEAD' }], steps: [{ step: '01-1', parts: ['A1'] }] },
    { doc: 2, page: 1, sections: [{ section: '01', title: 'WING' }], steps: [{ step: '01-1', parts: ['A1'] }] },
  ]));
  assert.deepEqual(getParts(db, kitId).sections.map((s) => s.title).sort(), ['HEAD', 'WING']);
});

test('migration 5 keeps existing runners, parts and sections', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (let v = 0; v < 4; v++) db.exec(MIGRATIONS[v]);
  db.exec('PRAGMA user_version = 4');
  const now = nowIso();
  db.exec(`INSERT INTO kit (id, name, created_at, updated_at) VALUES (1, 'k', '${now}', '${now}')`);
  db.exec("INSERT INTO document (id, kit_id, kind, title, seq) VALUES (1, 1, 'pdf', 'd', 1)");
  db.exec("INSERT INTO source_file (id, document_id, rel_path, size, fingerprint, seq) VALUES (1, 1, 'x.pdf', 1, 'f', 1)");
  db.exec('INSERT INTO page (id, document_id, page_no, source_file_id, width, height) VALUES (1, 1, 1, 1, 1, 1)');
  db.exec("INSERT INTO assembly_step (id, kit_id, page_id, step_no, seq) VALUES (1, 1, 1, '01-1', 0)");
  db.exec("INSERT INTO runner (id, kit_id, name, confirmed_max, confirmed_at) VALUES (7, 1, 'H', 22, '2026-11-18')");
  db.exec('INSERT INTO step_part (step_id, runner_id, part_no) VALUES (1, 7, 4)');
  db.exec("INSERT INTO part_note (runner_id, part_no, status) VALUES (7, 5, 'spare')");
  db.exec("INSERT INTO assembly_section (kit_id, section, title, page_id) VALUES (1, '01', 'HEAD', 1)");
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
  assert.deepEqual({ ...db.prepare('SELECT id, document_id, name, confirmed_max FROM runner').get() }, { id: 7, document_id: null, name: 'H', confirmed_max: 22 });
  assert.equal(db.prepare('SELECT runner_id FROM step_part').get().runner_id, 7);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM part_note').get().n, 1);
  assert.equal(db.prepare('SELECT document_id FROM assembly_section').get().document_id, 1);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, 'foreign keys back on');
  // cascades still work through the rebuilt tables
  db.exec('DELETE FROM kit WHERE id = 1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runner').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_part').get().n, 0);
});
