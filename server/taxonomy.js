// Classification: manufacturer and series (one per kit), tags (many per kit).
// Entities are created on first use by name; names are unique case-insensitively.
import { tx, nowIso } from './db.js';

export const KINDS = { manufacturer: 'manufacturer', series: 'series', tag: 'tag' };
const httpError = (status, message) => Object.assign(new Error(message), { status });

function table(kind) {
  const t = KINDS[kind];
  if (!t) throw httpError(404, `unknown kind: ${kind}`);
  return t;
}

const clean = (name) => (typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '');

// Returns the id for `name`, creating it if needed. Empty name → null.
export function ensureEntity(db, kind, name) {
  const t = table(kind);
  const n = clean(name);
  if (!n) return null;
  const found = db.prepare(`SELECT id FROM ${t} WHERE name = ?`).get(n);
  if (found) return found.id;
  return Number(db.prepare(`INSERT INTO ${t} (name) VALUES (?)`).run(n).lastInsertRowid);
}

export function kitTags(db, kitId) {
  return db
    .prepare('SELECT t.name FROM kit_tag kt JOIN tag t ON t.id = kt.tag_id WHERE kt.kit_id = ? ORDER BY t.name')
    .all(kitId)
    .map((r) => r.name);
}

export function setKitTags(db, kitId, names) {
  db.prepare('DELETE FROM kit_tag WHERE kit_id = ?').run(kitId);
  addKitTags(db, kitId, names);
}

export function addKitTags(db, kitId, names) {
  const ins = db.prepare('INSERT OR IGNORE INTO kit_tag (kit_id, tag_id) VALUES (?, ?)');
  for (const n of names) {
    const id = ensureEntity(db, 'tag', n);
    if (id) ins.run(kitId, id);
  }
}

export function removeKitTags(db, kitId, names) {
  const del = db.prepare('DELETE FROM kit_tag WHERE kit_id = ? AND tag_id = (SELECT id FROM tag WHERE name = ?)');
  for (const n of names) del.run(kitId, clean(n));
}

// Everything the UI needs for pickers, filters and the management screen.
export function listTaxonomy(db) {
  const count = (t, col) =>
    db.prepare(`SELECT e.id, e.name, (SELECT COUNT(*) FROM kit k WHERE k.${col} = e.id) AS kit_count FROM ${t} e ORDER BY e.name`).all();
  return {
    manufacturer: count('manufacturer', 'manufacturer_id'),
    series: count('series', 'series_id'),
    tag: db.prepare('SELECT t.id, t.name, (SELECT COUNT(*) FROM kit_tag kt WHERE kt.tag_id = t.id) AS kit_count FROM tag t ORDER BY t.name').all(),
    grade: db.prepare("SELECT DISTINCT grade FROM kit WHERE trim(COALESCE(grade, '')) <> '' ORDER BY grade").all().map((r) => r.grade),
  };
}

// Rename; if another entity already has that name, merge into it (move references, delete this one).
export function renameEntity(db, kind, id, name) {
  const t = table(kind);
  const n = clean(name);
  if (!n) throw httpError(400, '이름이 비었습니다');
  return tx(db, () => {
    if (!db.prepare(`SELECT 1 FROM ${t} WHERE id = ?`).get(id)) throw httpError(404, 'not found');
    const other = db.prepare(`SELECT id FROM ${t} WHERE name = ? AND id <> ?`).get(n, id);
    if (!other) {
      db.prepare(`UPDATE ${t} SET name = ? WHERE id = ?`).run(n, id);
      return { id, merged: false };
    }
    if (kind === 'tag') {
      db.prepare('INSERT OR IGNORE INTO kit_tag (kit_id, tag_id) SELECT kit_id, ? FROM kit_tag WHERE tag_id = ?').run(other.id, id);
    } else {
      db.prepare(`UPDATE kit SET ${kind}_id = ? WHERE ${kind}_id = ?`).run(other.id, id);
    }
    db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id);
    return { id: other.id, merged: true };
  });
}

// Kits keep existing; their reference is cleared (FK ON DELETE SET NULL / CASCADE on kit_tag).
export function deleteEntity(db, kind, id) {
  const t = table(kind);
  if (!db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id).changes) throw httpError(404, 'not found');
}

// Bulk edit from the kit list. set: { manufacturer?, series?, grade?, build_status? } (null clears),
// addTags / removeTags: names.
export function bulkUpdate(db, kitIds, { set = {}, addTags = [], removeTags = [] }) {
  if (!Array.isArray(kitIds) || !kitIds.length) throw httpError(400, 'kitIds required');
  return tx(db, () => {
    const cols = [];
    const args = [];
    if ('manufacturer' in set) {
      cols.push('manufacturer_id = ?');
      args.push(ensureEntity(db, 'manufacturer', set.manufacturer));
    }
    if ('series' in set) {
      cols.push('series_id = ?');
      args.push(ensureEntity(db, 'series', set.series));
    }
    if ('grade' in set) {
      cols.push('grade = ?');
      args.push(clean(set.grade) || null);
    }
    if ('build_status' in set) {
      if (!['incomplete', 'complete'].includes(set.build_status)) throw httpError(400, 'invalid build_status');
      cols.push('build_status = ?');
      args.push(set.build_status);
    }
    const upd = cols.length ? db.prepare(`UPDATE kit SET ${cols.join(', ')}, updated_at = ? WHERE id = ?`) : null;
    const now = nowIso();
    let n = 0;
    for (const id of kitIds) {
      if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(id)) continue;
      if (upd) upd.run(...args, now, id);
      addKitTags(db, id, addTags);
      removeKitTags(db, id, removeTags);
      n++;
    }
    return { updated: n };
  });
}
