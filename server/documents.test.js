import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, nowIso } from './db.js';
import { getKit, splitKit, moveDocument, reorderDocuments, renameDocument, updateKit, mergeKit } from './kits.js';

// Build kits directly in the DB (no files needed for document operations).
function seed(db, name, docTitles) {
  const now = nowIso();
  const kitId = Number(
    db.prepare("INSERT INTO kit (name, build_status, created_at, updated_at) VALUES (?, 'complete', ?, ?)").run(name, now, now).lastInsertRowid,
  );
  updateKit(db, kitId, { series: '건담', manufacturer: 'X', tags: ['개조'] });
  const ids = docTitles.map((t, i) => {
    const docId = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'pdf', ?, ?)").run(kitId, t, i + 1).lastInsertRowid);
    const fileId = Number(db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 1, ?, 1)').run(docId, `${name}/${t}.pdf`, t).lastInsertRowid);
    db.prepare('INSERT INTO page (document_id, page_no, source_file_id, width, height) VALUES (?, 1, ?, 100, 100)').run(docId, fileId);
    return docId;
  });
  return { kitId, ids };
}

test('splitKit moves chosen documents to a new kit that inherits fields', () => {
  const db = openDb(':memory:');
  const { kitId, ids } = seed(db, '팻켓', ['건담', '샤이닝건담']);
  const newId = splitKit(db, kitId, { documentIds: [ids[1]], name: '샤이닝건담' });
  const a = getKit(db, kitId);
  const b = getKit(db, newId);
  assert.deepEqual(a.documents.map((d) => [d.title, d.seq]), [['건담', 1]]);
  assert.deepEqual(b.documents.map((d) => [d.title, d.seq]), [['샤이닝건담', 1]]);
  assert.equal(b.name, '샤이닝건담');
  assert.equal(b.series, '건담');
  assert.equal(b.manufacturer, 'X');
  assert.deepEqual(b.tags, ['개조']);
  assert.equal(b.build_status, 'complete');
  assert.equal(b.page_count, 1);
});

test('splitKit refuses to empty the source kit or take foreign documents', () => {
  const db = openDb(':memory:');
  const { kitId, ids } = seed(db, 'A', ['a1', 'a2']);
  const other = seed(db, 'B', ['b1']);
  assert.throws(() => splitKit(db, kitId, { documentIds: ids }), /하나는 남아야/);
  assert.throws(() => splitKit(db, kitId, { documentIds: [other.ids[0]] }), /이 키트의 문서가 아닙니다/);
});

test('decal data follows its document when split', () => {
  const db = openDb(':memory:');
  const { kitId, ids } = seed(db, 'A', ['a1', 'a2']);
  const pageId = db.prepare('SELECT id FROM page WHERE document_id = ?').get(ids[1]).id;
  db.prepare("INSERT INTO decal_location (page_id, number, x, y) VALUES (?, '12', 0.5, 0.5)").run(pageId);
  const newId = splitKit(db, kitId, { documentIds: [ids[1]] });
  const n = db.prepare('SELECT COUNT(*) AS n FROM decal_location dl JOIN page p ON p.id = dl.page_id JOIN document d ON d.id = p.document_id WHERE d.kit_id = ?').get(newId).n;
  assert.equal(n, 1);
});

test('document moves are refused while the kit has parts data', () => {
  const db = openDb(':memory:');
  const { kitId, ids } = seed(db, 'A', ['a1', 'a2']);
  const other = seed(db, 'B', ['b1']);
  db.prepare("INSERT INTO runner (kit_id, name) VALUES (?, 'A')").run(kitId);
  assert.throws(() => splitKit(db, kitId, { documentIds: [ids[0]] }), /부품 데이터/);
  assert.throws(() => moveDocument(db, ids[0], other.kitId), /부품 데이터/);
});

test('moveDocument appends to target and resequences the source', () => {
  const db = openDb(':memory:');
  const a = seed(db, 'A', ['a1', 'a2', 'a3']);
  const b = seed(db, 'B', ['b1']);
  moveDocument(db, a.ids[0], b.kitId);
  assert.deepEqual(getKit(db, a.kitId).documents.map((d) => [d.title, d.seq]), [['a2', 1], ['a3', 2]]);
  assert.deepEqual(getKit(db, b.kitId).documents.map((d) => [d.title, d.seq]), [['b1', 1], ['a1', 2]]);
});

test('reorderDocuments requires the full set; renameDocument trims', () => {
  const db = openDb(':memory:');
  const { kitId, ids } = seed(db, 'A', ['에칭', '본체', '개조']);
  assert.throws(() => reorderDocuments(db, kitId, [ids[1]]), /모든 문서/);
  reorderDocuments(db, kitId, [ids[1], ids[2], ids[0]]);
  renameDocument(db, ids[1], '  본체 설명서 ');
  assert.deepEqual(getKit(db, kitId).documents.map((d) => d.title), ['본체 설명서', '개조', '에칭']);
});

test('mergeKit moves all documents, unions tags, deletes the source kit', () => {
  const db = openDb(':memory:');
  const main = seed(db, '윙제로커스텀', ['본체']);
  const etch = seed(db, '윙 에칭', ['에칭', '에칭2']);
  updateKit(db, etch.kitId, { tags: ['개조', '에칭'] });
  assert.equal(mergeKit(db, etch.kitId, main.kitId), main.kitId);
  assert.equal(getKit(db, etch.kitId), null);
  const k = getKit(db, main.kitId);
  assert.deepEqual(k.documents.map((d) => [d.title, d.seq]), [['본체', 1], ['에칭', 2], ['에칭2', 3]]);
  assert.deepEqual(k.tags, ['개조', '에칭']);
  assert.equal(k.page_count, 3);
  assert.throws(() => mergeKit(db, main.kitId, main.kitId), /같은 키트/);
});
