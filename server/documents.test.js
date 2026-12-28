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

test('setPageRoles marks many pages of one kit, all or nothing', async () => {
  const { setPageRoles } = await import('./kits.js');
  const db = openDb(':memory:');
  const mk = (name) => {
    const k = Number(db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES (?, '', '')").run(name).lastInsertRowid);
    const d = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'pdf', 'd', 1)").run(k).lastInsertRowid);
    const f = Number(db.prepare("INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 1, 'x', 1)").run(d, name).lastInsertRowid);
    const ids = [1, 2, 3].map((n) => Number(db.prepare('INSERT INTO page (document_id, page_no, source_file_id, width, height) VALUES (?, ?, ?, 1, 1)').run(d, n, f).lastInsertRowid));
    return { k, ids };
  };
  const [a, b] = [mk('a'), mk('b')];
  const roles = (x) => x.ids.map((id) => db.prepare('SELECT role FROM page WHERE id = ?').get(id).role);
  setPageRoles(db, a.k, [{ id: a.ids[0], role: 'assembly' }, { id: a.ids[2], role: 'decal' }]);
  assert.deepEqual(roles(a), ['assembly', 'other', 'decal']);
  assert.throws(() => setPageRoles(db, a.k, [{ id: a.ids[1], role: 'decal' }, { id: b.ids[0], role: 'decal' }]), (e) => e.status === 404);
  assert.throws(() => setPageRoles(db, a.k, [{ id: a.ids[1], role: 'x' }]), (e) => e.status === 400);
  assert.deepEqual([roles(a), roles(b)], [['assembly', 'other', 'decal'], ['other', 'other', 'other']]);
});

test('a page can be both assembly and decal; migration 9 keeps the old roles and leaves a copy', async () => {
  const [{ MIGRATIONS }, { DatabaseSync }, fs, os, path] = await Promise.all([import('./db.js'), import('node:sqlite'), import('node:fs'), import('node:os'), import('node:path')]);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-mig-')), 'kitlog.db');
  const old = new DatabaseSync(file);
  for (const m of MIGRATIONS.slice(0, 8)) old.exec(m.sql ?? m);
  old.exec(`PRAGMA user_version = 8;
    INSERT INTO kit (id, name, created_at, updated_at) VALUES (1, 'k', '', '');
    INSERT INTO document (id, kit_id, kind, title, seq) VALUES (1, 1, 'pdf', 'd', 1);
    INSERT INTO source_file (id, document_id, rel_path, size, fingerprint, seq) VALUES (1, 1, 'a.pdf', 1, 'x', 1);
    INSERT INTO page (id, document_id, page_no, role, source_file_id, width, height) VALUES (1, 1, 1, 'assembly', 1, 1, 1), (2, 1, 2, 'decal', 1, 1, 1), (3, 1, 3, 'other', 1, 1, 1);
    INSERT INTO decal_location (page_id, number, x, y) VALUES (2, '7', 0.5, 0.5);`);
  old.close();
  const db = openDb(file);
  assert.deepEqual(getKit(db, 1).documents[0].pages.map((p) => p.role), ['assembly', 'decal', 'other']);
  assert.equal(getKit(db, 1).decal_total, 1);
  db.exec("UPDATE page SET role = 'both' WHERE id = 1");
  assert.throws(() => db.exec("UPDATE page SET role = 'x' WHERE id = 1"));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  const dir = path.join(path.dirname(file), 'backup');
  assert.equal(fs.readdirSync(dir).length, 1);
  openDb(file).close(); // up to date: no second copy
  assert.equal(fs.readdirSync(dir).length, 1);
});
