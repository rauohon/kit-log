// "모두 완료로 표시": check off what is left of a kit in one go (a kit built before its analysis was added),
// and take back exactly that. Progress that was there before is never touched, by marking or by undoing.
import { tx, nowIso } from './db.js';
import { getKit } from './kits.js';

const fail = (status, msg) => Object.assign(new Error(msg), { status });
const KIT_DECALS = `SELECT dl.id FROM decal_location dl JOIN page p ON p.id = dl.page_id
  JOIN document d ON d.id = p.document_id WHERE d.kit_id = ?`;

// → { kit, steps, decals, undo }: how many steps / decal sheets this marked, and what undoMarkDone needs
export function markAllDone(db, kitId, { steps = false, decals = false } = {}) {
  const before = getKit(db, kitId);
  if (!before) throw fail(404, 'not found');
  if (steps !== true && decals !== true) throw fail(400, '조립과 데칼 중 하나는 골라야 합니다');
  return tx(db, () => {
    const at = nowIso();
    const undo = { at, steps: [], decals: [] };
    if (steps === true) {
      // "이어서" continuations are rows of their own and are checked off with the rest
      undo.steps = db.prepare(
        `SELECT s.id FROM assembly_step s LEFT JOIN step_progress sp ON sp.step_id = s.id
         WHERE s.kit_id = ? AND COALESCE(sp.completed, 0) = 0`,
      ).all(kitId).map((r) => r.id);
      const put = db.prepare(
        `INSERT INTO step_progress (step_id, completed, completed_at) VALUES (?, 1, ?)
         ON CONFLICT (step_id) DO UPDATE SET completed = 1, completed_at = excluded.completed_at`,
      );
      for (const id of undo.steps) put.run(id, at);
    }
    if (decals === true) {
      const rows = db.prepare(
        `SELECT dl.id, dl.count, COALESCE(pr.done_count, 0) AS done FROM decal_location dl
         LEFT JOIN decal_progress pr ON pr.decal_location_id = dl.id
         WHERE dl.id IN (${KIT_DECALS}) AND COALESCE(pr.done_count, 0) < dl.count`,
      ).all(kitId);
      const put = db.prepare(
        `INSERT INTO decal_progress (decal_location_id, done_count, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (decal_location_id) DO UPDATE SET done_count = excluded.done_count, updated_at = excluded.updated_at`,
      );
      for (const r of rows) put.run(r.id, r.count, at);
      undo.decals = rows.map(({ id, done }) => ({ id, done })); // done: 1 of 2 sheets may have been on already
    }
    const kit = getKit(db, kitId);
    return { kit, steps: kit.step_done - before.step_done, decals: kit.decal_done - before.decal_done, undo };
  });
}

// Only rows still carrying the time stamp of that marking go back: anything changed since then stays.
export function undoMarkDone(db, kitId, undo) {
  if (!getKit(db, kitId)) throw fail(404, 'not found');
  const ok = undo && typeof undo.at === 'string' && Array.isArray(undo.steps) && undo.steps.every(Number.isInteger)
    && Array.isArray(undo.decals) && undo.decals.every((d) => Number.isInteger(d?.id) && Number.isInteger(d.done) && d.done >= 0);
  if (!ok) throw fail(400, '되돌릴 내용이 올바르지 않습니다');
  return tx(db, () => {
    const delStep = db.prepare(
      `DELETE FROM step_progress WHERE step_id = ? AND completed_at = ?
       AND step_id IN (SELECT id FROM assembly_step WHERE kit_id = ?)`,
    );
    for (const id of undo.steps) delStep.run(id, undo.at, kitId);
    const where = `WHERE decal_location_id = ? AND updated_at = ? AND decal_location_id IN (${KIT_DECALS})`;
    const delDecal = db.prepare(`DELETE FROM decal_progress ${where}`);
    const setDecal = db.prepare(`UPDATE decal_progress SET done_count = MIN(done_count, ?) ${where}`);
    for (const d of undo.decals) {
      if (d.done) setDecal.run(d.done, d.id, undo.at, kitId);
      else delDecal.run(d.id, undo.at, kitId);
    }
    return { kit: getKit(db, kitId) };
  });
}
