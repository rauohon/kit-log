// Decal locations: save a validated AI result, review edits, progress (blue slash), free slashes.
// Invariants (CLAUDE.md): a number is not a key — progress belongs to a location id;
// re-importing must carry progress over instead of wiping it.
import { tx, nowIso } from './db.js';
import { validateResult } from './parsejson.js';
import { getKit } from './kits.js';

const fail = (status, msg, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const in01 = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null);

// Same section + number within this distance (page fraction) counts as the same location on re-import.
export const MATCH_DIST = 0.05;
const keyOf = (section, number) => `${str(section) ?? ''}|${String(number).trim()}`;

export function importDecals(db, kitId, json) {
  const kit = getKit(db, kitId);
  if (!kit) throw fail(404, 'not found');
  const r = validateResult(kit, 'decal', json);
  if (!r.ok) throw fail(400, `검증 오류 ${r.errors.length}개가 있어 저장하지 않았습니다`, { errors: r.errors });

  return tx(db, () => {
    const now = nowIso();
    const jobId = Number(
      db.prepare("INSERT INTO parse_job (kit_id, kind, status, raw_json, created_at, imported_at) VALUES (?, 'decal', 'imported', ?, ?, ?)")
        .run(kitId, JSON.stringify(r.data), now, now).lastInsertRowid,
    );
    const stats = { pages: 0, added: 0, kept: 0, removed: 0, keptDone: 0, lostDone: 0 };
    const oldStmt = db.prepare(
      `SELECT dl.*, COALESCE(pr.done_count, 0) AS done FROM decal_location dl
       LEFT JOIN decal_progress pr ON pr.decal_location_id = dl.id WHERE dl.page_id = ?`,
    );
    const ins = db.prepare('INSERT INTO decal_location (page_id, ext_id, section, number, x, y, count, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const upd = db.prepare('UPDATE decal_location SET ext_id = ?, section = ?, number = ?, x = ?, y = ?, count = ?, confidence = ?, opposite_of_id = NULL, reviewed = 0 WHERE id = ?');
    const clampDone = db.prepare('UPDATE decal_progress SET done_count = ?, updated_at = ? WHERE decal_location_id = ?');
    const del = db.prepare('DELETE FROM decal_location WHERE id = ?');
    const setOpp = db.prepare('UPDATE decal_location SET opposite_of_id = ? WHERE id = ?');

    for (const pg of r.data.pages) {
      const page = kit.documents[(pg.doc ?? 1) - 1].pages[pg.page - 1];
      const decals = pg.decals;
      stats.pages++;

      // greedy nearest-first matching of new marks to existing ones (same section + number)
      const old = oldStmt.all(page.id);
      const pairs = [];
      decals.forEach((d, i) =>
        old.forEach((o, j) => {
          if (keyOf(o.section, o.number) !== keyOf(d.section, d.number)) return;
          const dist = Math.hypot(o.x - d.x, o.y - d.y);
          if (dist < MATCH_DIST) pairs.push([dist, i, j]);
        }),
      );
      pairs.sort((a, b) => a[0] - b[0]);
      const newToOld = new Map();
      const usedOld = new Set();
      for (const [, i, j] of pairs) {
        if (newToOld.has(i) || usedOld.has(j)) continue;
        newToOld.set(i, j);
        usedOld.add(j);
      }
      old.forEach((o, j) => {
        if (usedOld.has(j)) return;
        del.run(o.id);
        stats.removed++;
        if (o.done) stats.lostDone++;
      });

      const ids = decals.map((d, i) => {
        const count = d.count ?? 1;
        const args = [d.id, str(d.section), d.number.trim(), d.x, d.y, count, d.confidence ?? null];
        if (newToOld.has(i)) {
          const o = old[newToOld.get(i)];
          upd.run(...args, o.id);
          if (o.done > count) clampDone.run(count, now, o.id);
          if (o.done) stats.keptDone++;
          stats.kept++;
          return o.id;
        }
        stats.added++;
        return Number(ins.run(page.id, ...args).lastInsertRowid);
      });

      // oppositeOf is a number; link to the nearest mark with that number (same section) on the page
      decals.forEach((d, i) => {
        if (!str(d.oppositeOf)) return;
        let best = -1;
        let bestDist = Infinity;
        decals.forEach((e, k) => {
          if (k === i || keyOf(e.section, e.number) !== keyOf(d.section, d.oppositeOf)) return;
          const dist = Math.hypot(e.x - d.x, e.y - d.y);
          if (dist < bestDist) [best, bestDist] = [k, dist];
        });
        if (best >= 0) setOpp.run(ids[best], ids[i]);
      });
    }

    db.prepare("UPDATE kit SET decal_parse_status = 'imported', updated_at = ? WHERE id = ?").run(now, kitId);
    return { jobId, ...stats, warnings: r.warnings };
  });
}

export function listDecals(db, kitId) {
  const kit = db.prepare('SELECT decal_parse_status FROM kit WHERE id = ?').get(kitId);
  if (!kit) return null;
  const locations = db.prepare(
    `SELECT dl.id, dl.page_id, dl.section, dl.number, dl.x, dl.y, dl.count, dl.opposite_of_id, dl.confidence, dl.reviewed,
            COALESCE(pr.done_count, 0) AS done
     FROM decal_location dl
     JOIN page p ON p.id = dl.page_id JOIN document d ON d.id = p.document_id
     LEFT JOIN decal_progress pr ON pr.decal_location_id = dl.id
     WHERE d.kit_id = ? ORDER BY d.seq, p.page_no, dl.id`,
  ).all(kitId);
  const marks = db.prepare(
    `SELECT m.id, m.page_id, m.x1, m.y1, m.x2, m.y2 FROM decal_mark m
     JOIN page p ON p.id = m.page_id JOIN document d ON d.id = p.document_id
     WHERE d.kit_id = ? AND m.decal_location_id IS NULL ORDER BY m.id`,
  ).all(kitId);
  const job = db.prepare("SELECT id, status, imported_at, reviewed_at FROM parse_job WHERE kit_id = ? AND kind = 'decal' ORDER BY id DESC LIMIT 1").get(kitId);
  return { status: kit.decal_parse_status, job: job ?? null, locations, marks };
}

const getLoc = (db, id) =>
  db.prepare(
    `SELECT dl.id, dl.page_id, dl.section, dl.number, dl.x, dl.y, dl.count, dl.opposite_of_id, dl.confidence, dl.reviewed,
            COALESCE(pr.done_count, 0) AS done
     FROM decal_location dl LEFT JOIN decal_progress pr ON pr.decal_location_id = dl.id WHERE dl.id = ?`,
  ).get(id);

function checkFields(p, partial) {
  if (!partial || p.number !== undefined) if (!str(p.number)) throw fail(400, '번호가 필요합니다');
  for (const c of ['x', 'y']) if ((!partial || p[c] !== undefined) && !in01(p[c])) throw fail(400, `${c}는 0~1 숫자여야 합니다`);
  if (p.count !== undefined && !(Number.isInteger(p.count) && p.count >= 1 && p.count <= 9)) throw fail(400, 'count는 1~9 정수여야 합니다');
}

// Manual add (review: the AI missed one). Counts as reviewed — a person placed it.
export function addDecal(db, pageId, p) {
  if (!db.prepare('SELECT 1 FROM page WHERE id = ?').get(pageId)) throw fail(404, 'page not found');
  checkFields(p, false);
  const id = db.prepare('INSERT INTO decal_location (page_id, section, number, x, y, count, reviewed) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .run(pageId, str(p.section), str(p.number), p.x, p.y, p.count ?? 1).lastInsertRowid;
  return getLoc(db, Number(id));
}

export function updateDecal(db, id, p) {
  const loc = getLoc(db, id);
  if (!loc) throw fail(404, 'not found');
  checkFields(p, true);
  return tx(db, () => {
    const sets = [];
    const args = [];
    if (p.number !== undefined) sets.push('number = ?') && args.push(str(p.number));
    if (p.section !== undefined) sets.push('section = ?') && args.push(str(p.section));
    for (const c of ['x', 'y', 'count']) if (p[c] !== undefined) sets.push(`${c} = ?`) && args.push(p[c]);
    sets.push('reviewed = 1');
    db.prepare(`UPDATE decal_location SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    if (p.count !== undefined && loc.done > p.count) {
      db.prepare('UPDATE decal_progress SET done_count = ?, updated_at = ? WHERE decal_location_id = ?').run(p.count, nowIso(), id);
    }
    return getLoc(db, id);
  });
}

export function deleteDecal(db, id) {
  return db.prepare('DELETE FROM decal_location WHERE id = ?').run(id).changes > 0;
}

// done: 0..count. 0 removes the row (no slash).
export function setDecalProgress(db, id, done) {
  const loc = getLoc(db, id);
  if (!loc) throw fail(404, 'not found');
  if (!Number.isInteger(done) || done < 0 || done > loc.count) throw fail(400, `done은 0~${loc.count} 정수여야 합니다`);
  if (done === 0) db.prepare('DELETE FROM decal_progress WHERE decal_location_id = ?').run(id);
  else
    db.prepare(
      `INSERT INTO decal_progress (decal_location_id, done_count, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (decal_location_id) DO UPDATE SET done_count = excluded.done_count, updated_at = excluded.updated_at`,
    ).run(id, done, nowIso());
  return { ...loc, done };
}

// "검수 완료": only now is the decal parse "done" (CLAUDE.md invariant).
export function reviewDecals(db, kitId) {
  if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(kitId)) throw fail(404, 'not found');
  return tx(db, () => {
    const now = nowIso();
    db.prepare(
      `UPDATE decal_location SET reviewed = 1 WHERE page_id IN
         (SELECT p.id FROM page p JOIN document d ON d.id = p.document_id WHERE d.kit_id = ?)`,
    ).run(kitId);
    const job = db.prepare("SELECT id FROM parse_job WHERE kit_id = ? AND kind = 'decal' ORDER BY id DESC LIMIT 1").get(kitId);
    if (job) db.prepare("UPDATE parse_job SET status = 'reviewed', reviewed_at = ? WHERE id = ?").run(now, job.id);
    db.prepare("UPDATE kit SET decal_parse_status = 'reviewed', updated_at = ? WHERE id = ?").run(now, kitId);
    return listDecals(db, kitId);
  });
}

// Free slash: a blue line anywhere, usable before (or without) any AI result.
export function addMark(db, pageId, m) {
  if (!db.prepare('SELECT 1 FROM page WHERE id = ?').get(pageId)) throw fail(404, 'page not found');
  for (const c of ['x1', 'y1', 'x2', 'y2']) if (!in01(m?.[c])) throw fail(400, `${c}는 0~1 숫자여야 합니다`);
  const id = Number(db.prepare('INSERT INTO decal_mark (page_id, x1, y1, x2, y2, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(pageId, m.x1, m.y1, m.x2, m.y2, nowIso()).lastInsertRowid);
  return { id, page_id: pageId, x1: m.x1, y1: m.y1, x2: m.x2, y2: m.y2 };
}

export function deleteMark(db, id) {
  return db.prepare('DELETE FROM decal_mark WHERE id = ?').run(id).changes > 0;
}
