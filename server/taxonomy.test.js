import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, MIGRATIONS, nowIso } from './db.js';
import { getKit, listKits, updateKit } from './kits.js';
import { listTaxonomy, renameEntity, deleteEntity, bulkUpdate } from './taxonomy.js';

function kit(db, name) {
  const now = nowIso();
  return Number(db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES (?, ?, ?)").run(name, now, now).lastInsertRowid);
}

test('migration 2 turns v1 text manufacturer/series into relations', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATIONS[0]);
  db.exec('PRAGMA user_version = 1');
  const now = nowIso();
  const ins = db.prepare('INSERT INTO kit (name, series, manufacturer, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('라모라크', 'snaa', ' SNAA ', now, now);
  ins.run('퍼시발', 'snaa', 'snaa', now, now);
  ins.run('간장', null, '', now, now);
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM manufacturer').get().n, 1); // SNAA == snaa (NOCASE)
  const rows = listKits(db).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  assert.deepEqual(rows.map((r) => [r.name, r.manufacturer?.toLowerCase() ?? null, r.series]), [
    ['간장', null, null],
    ['라모라크', 'snaa', 'snaa'],
    ['퍼시발', 'snaa', 'snaa'],
  ]);
});

test('updateKit creates entities by name, reuses case-insensitively, sets tags', () => {
  const db = openDb(':memory:');
  const a = kit(db, 'A');
  const b = kit(db, 'B');
  updateKit(db, a, { manufacturer: 'Bandai', series: '건담', tags: ['개조 파츠', '도색 예정'] });
  updateKit(db, b, { manufacturer: 'BANDAI ', tags: ['도색 예정'] });
  const t = listTaxonomy(db);
  assert.deepEqual(t.manufacturer.map((m) => [m.name, m.kit_count]), [['Bandai', 2]]);
  assert.deepEqual(t.tag.map((x) => [x.name, x.kit_count]), [['개조 파츠', 1], ['도색 예정', 2]]);
  assert.deepEqual(getKit(db, a).tags, ['개조 파츠', '도색 예정']);
  updateKit(db, a, { manufacturer: null, tags: [] });
  assert.equal(getKit(db, a).manufacturer, null);
  assert.deepEqual(getKit(db, a).tags, []);
});

test('listKits filters by manufacturer, series, tag, unset, and searches tag names', () => {
  const db = openDb(':memory:');
  const a = kit(db, '라모라크');
  const b = kit(db, '크샤트리아');
  kit(db, '간장');
  updateKit(db, a, { manufacturer: 'snaa', tags: ['완성작'] });
  updateKit(db, b, { manufacturer: 'AXIS', series: '건담' });
  const t = listTaxonomy(db);
  const id = (kind, name) => t[kind].find((e) => e.name === name).id;
  assert.deepEqual(listKits(db, { manufacturer: id('manufacturer', 'snaa') }).map((k) => k.name), ['라모라크']);
  assert.deepEqual(listKits(db, { manufacturer: 'none' }).map((k) => k.name), ['간장']);
  assert.deepEqual(listKits(db, { series: id('series', '건담') }).map((k) => k.name), ['크샤트리아']);
  assert.deepEqual(listKits(db, { tag: id('tag', '완성작') }).map((k) => k.name), ['라모라크']);
  assert.deepEqual(listKits(db, { q: '완성' }).map((k) => k.name), ['라모라크']);
});

test('renameEntity merges into an existing name', () => {
  const db = openDb(':memory:');
  const a = kit(db, 'A');
  const b = kit(db, 'B');
  updateKit(db, a, { manufacturer: 'snaa', tags: ['x', 'y'] });
  updateKit(db, b, { manufacturer: 'SNAA 공방', tags: ['y2'] });
  let t = listTaxonomy(db);
  const r = renameEntity(db, 'manufacturer', t.manufacturer.find((m) => m.name === 'SNAA 공방').id, 'SNAA');
  assert.equal(r.merged, true);
  t = listTaxonomy(db);
  assert.deepEqual(t.manufacturer.map((m) => [m.name, m.kit_count]), [['snaa', 2]]);
  renameEntity(db, 'tag', t.tag.find((x) => x.name === 'y2').id, 'y');
  assert.deepEqual(getKit(db, b).tags, ['y']);
  assert.deepEqual(listTaxonomy(db).tag.map((x) => [x.name, x.kit_count]), [['x', 1], ['y', 2]]);
});

test('deleteEntity clears references but keeps kits', () => {
  const db = openDb(':memory:');
  const a = kit(db, 'A');
  updateKit(db, a, { series: '건담', tags: ['t'] });
  const t = listTaxonomy(db);
  deleteEntity(db, 'series', t.series[0].id);
  deleteEntity(db, 'tag', t.tag[0].id);
  const k = getKit(db, a);
  assert.equal(k.series, null);
  assert.deepEqual(k.tags, []);
});

test('bulkUpdate sets fields and adds/removes tags on many kits', () => {
  const db = openDb(':memory:');
  const ids = [kit(db, 'A'), kit(db, 'B'), kit(db, 'C')];
  updateKit(db, ids[2], { tags: ['old'] });
  const r = bulkUpdate(db, [...ids, 999], { set: { manufacturer: 'snaa', grade: 'MG' }, addTags: ['new'], removeTags: ['old'] });
  assert.equal(r.updated, 3);
  for (const id of ids) {
    const k = getKit(db, id);
    assert.equal(k.manufacturer, 'snaa');
    assert.equal(k.grade, 'MG');
    assert.deepEqual(k.tags, ['new']);
  }
  bulkUpdate(db, [ids[0]], { set: { manufacturer: null } });
  assert.equal(getKit(db, ids[0]).manufacturer, null);
});
