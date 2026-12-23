// Share file: one kit's checked data (steps, parts, decal and part positions) as JSON, for another person
// who has the same manual. No file names or paths, no notes and no progress. The manual itself is added by
// sharezip.js when the sender wants that.
// The runner check ("확인 완료") and spare marks are left out on purpose: "버려도 됨" must rest on the
// receiver's own look at their own runner, not on the sender's.
import fs from 'node:fs';
import path from 'node:path';
import { tx, nowIso } from './db.js';
import { getKit } from './kits.js';
import { importParts, partLabel } from './parts.js';
import { importDecals } from './decals.js';
import { parsePart, validateResult } from './parsejson.js';

export const FORMAT = 'kitlog-share';
export const VERSION = 1;
const fail = (status, msg, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const in01 = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isInt = (v, min = 1) => Number.isInteger(v) && v >= min;
const ROLES = ['decal', 'assembly', 'other'];

export function exportShare(db, kitId) {
  const kit = getKit(db, kitId);
  if (!kit) throw fail(404, 'not found');
  const files = db.prepare('SELECT size, fingerprint FROM source_file WHERE document_id = ? ORDER BY seq');
  const steps = db.prepare('SELECT id, step_no, repeat, x, y FROM assembly_step WHERE page_id = ? ORDER BY seq, id');
  const parts = db.prepare('SELECT r.name, sp.part_no, sp.qty FROM step_part sp JOIN runner r ON r.id = sp.runner_id WHERE sp.step_id = ? ORDER BY sp.id');
  const sections = db.prepare('SELECT section, title, runners FROM assembly_section WHERE page_id = ? ORDER BY id');
  const decals = db.prepare(
    `SELECT a.section, a.number, a.x, a.y, a.count, b.number AS opposite FROM decal_location a
     LEFT JOIN decal_location b ON b.id = a.opposite_of_id WHERE a.page_id = ? ORDER BY a.id`,
  );
  const spots = db.prepare('SELECT label, x, y, manual FROM part_spot WHERE page_id = ? ORDER BY y, x');
  const searched = db.prepare('SELECT spots_at FROM page WHERE id = ?');

  const documents = kit.documents.map((d) => ({
    kind: d.kind,
    files: files.all(d.id).map((f) => ({ size: f.size, fingerprint: f.fingerprint })),
    pages: d.pages.map((p) => {
      const st = steps.all(p.id).map((s) => ({
        step: s.step_no,
        ...(s.repeat > 1 && { repeat: s.repeat }),
        ...(s.x != null && s.y != null && { x: s.x, y: s.y }),
        parts: parts.all(s.id).flatMap((q) => Array(q.qty).fill(`${q.name}-${q.part_no}`)),
      }));
      const se = sections.all(p.id).map((s) => ({ section: s.section, ...(s.title && { title: s.title }), ...(s.runners && { runners: JSON.parse(s.runners) }) }));
      const de = decals.all(p.id).map((r) => ({ ...(r.section && { section: r.section }), number: r.number, x: r.x, y: r.y, ...(r.count > 1 && { count: r.count }), ...(r.opposite && { oppositeOf: r.opposite }) }));
      const sp = spots.all(p.id).map((r) => ({ label: r.label, x: r.x, y: r.y, ...(r.manual && { fixed: true }) }));
      return {
        width: p.width,
        height: p.height,
        role: p.role,
        ...(se.length && { sections: se }),
        ...(st.length && { steps: st }),
        ...(de.length && { decals: de }),
        ...((sp.length || searched.get(p.id).spots_at) && { spots: sp }),
      };
    }),
  }));
  if (!documents.some((d) => d.pages.some((p) => p.steps || p.decals))) throw fail(400, '공유할 데이터가 없습니다. 먼저 부품이나 데칼 결과를 등록하세요.');
  return {
    format: FORMAT,
    version: VERSION,
    kit: { name: kit.name, manufacturer: kit.manufacturer, series: kit.series, grade: kit.grade },
    reviewed: { parts: kit.parts_parse_status === 'reviewed', decals: kit.decal_parse_status === 'reviewed' },
    documents,
  };
}

// The file comes from another person: check its shape before anything reads it.
export function checkShare(share) {
  if (!share || typeof share !== 'object' || share.format !== FORMAT) throw fail(400, 'Kitlog 공유 파일이 아닙니다');
  if (share.version !== VERSION) throw fail(400, `이 버전의 Kitlog에서 읽을 수 없는 공유 파일입니다 (형식 ${share.version}). Kitlog를 새 버전으로 바꿔 보세요.`);
  const ok = Array.isArray(share.documents) && share.documents.length && share.documents.every((d) =>
    d && Array.isArray(d.files) && d.files.every((f) => f && typeof f.fingerprint === 'string') &&
    Array.isArray(d.pages) && d.pages.length && d.pages.every((p) =>
      p && p.width > 0 && p.height > 0 && ROLES.includes(p.role) &&
      ['sections', 'steps', 'decals', 'spots'].every((k) => p[k] === undefined || Array.isArray(p[k]))));
  if (!ok) throw fail(400, '공유 파일의 내용이 올바르지 않습니다');
}

// Which of my documents is each shared one? Same files first, then same page count with the same page shapes.
function matchDocuments(kit, fileRows, share) {
  const free = new Set(kit.documents);
  const out = share.documents.map(() => null);
  const key = (files) => files.map((f) => f.fingerprint).join('|');
  share.documents.forEach((sd, i) => {
    const hit = [...free].find((d) => sd.files.length && key(fileRows(d.id)) === key(sd.files) && d.pages.length === sd.pages.length);
    if (hit) { out[i] = { doc: hit, quality: 'same' }; free.delete(hit); }
  });
  const offShape = (d, sd) => d.pages.filter((p, k) => Math.abs((p.width / p.height) / (sd.pages[k].width / sd.pages[k].height) - 1) > 0.03).length;
  share.documents.forEach((sd, i) => {
    if (out[i]) return;
    const [hit] = [...free].filter((d) => d.pages.length === sd.pages.length).map((d) => ({ d, off: offShape(d, sd) })).sort((a, b) => a.off - b.off);
    if (hit) { out[i] = { doc: hit.d, quality: 'similar', offShape: hit.off }; free.delete(hit.d); }
  });
  return out;
}

// Two schema-1.1 results in this kit's own page addresses. Pages that have old data but nothing in the file
// go in empty, so the matched documents end up as in the file and not as a mix of two readings.
function toResults(db, kit, share, matches) {
  const has = { parts: share.documents.some((d) => d.pages.some((p) => p.steps?.length)), decals: share.documents.some((d) => d.pages.some((p) => p.decals?.length)) };
  const oldSteps = new Set(db.prepare('SELECT DISTINCT page_id FROM assembly_step WHERE kit_id = ?').all(kit.id).map((r) => r.page_id));
  const oldDecal = db.prepare('SELECT 1 FROM decal_location WHERE page_id = ? LIMIT 1');
  const parts = [];
  const decal = [];
  share.documents.forEach((sd, i) => {
    if (!matches[i]) return;
    const { doc } = matches[i];
    const at = kit.documents.indexOf(doc) + 1;
    sd.pages.forEach((p, k) => {
      const page = doc.pages[k];
      if (has.parts && (p.steps?.length || p.sections?.length || oldSteps.has(page.id))) parts.push({ doc: at, page: k + 1, ...(p.sections && { sections: p.sections }), steps: p.steps ?? [] });
      if (has.decals && (p.decals?.length || oldDecal.get(page.id))) decal.push({ doc: at, page: k + 1, decals: (p.decals ?? []).map((d, n) => ({ ...d, id: `s${n + 1}` })) });
    });
  });
  const wrap = (kind, pages) => (pages.length ? { schemaVersion: '1.1', kind, kitId: `kit-${kit.id}`, pages } : null);
  return { parts: wrap('parts', parts), decal: wrap('decal', decal) };
}

function plan(db, kitId, share) {
  const kit = getKit(db, kitId);
  if (!kit) throw fail(404, 'not found');
  checkShare(share);
  const files = db.prepare('SELECT fingerprint FROM source_file WHERE document_id = ? ORDER BY seq');
  const matches = matchDocuments(kit, (id) => files.all(id), share);
  const results = toResults(db, kit, share, matches);
  const errors = [];
  for (const [kind, data] of [['parts', results.parts], ['decal', results.decal]]) if (data) errors.push(...validateResult(kit, kind, data).errors);
  if (errors.length) throw fail(400, `공유 파일의 내용에 오류가 ${errors.length}개 있어 가져올 수 없습니다`, { errors: errors.slice(0, 20) });
  return { kit, matches, results };
}

export function previewShare(db, kitId, share) {
  const { kit, matches } = plan(db, kitId, share);
  const used = share.documents.filter((_, i) => matches[i]).flatMap((d) => d.pages);
  const sum = (f) => used.reduce((n, p) => n + f(p), 0);
  return {
    kit: share.kit ?? {},
    reviewed: { parts: !!share.reviewed?.parts, decals: !!share.reviewed?.decals },
    documents: share.documents.map((d, i) => ({
      pages: d.pages.length,
      match: matches[i] && { title: matches[i].doc.title, quality: matches[i].quality, offShape: matches[i].offShape ?? 0 },
    })),
    myPages: kit.documents.map((d) => ({ title: d.title, pages: d.pages.length })),
    incoming: { steps: sum((p) => p.steps?.length ?? 0), decals: sum((p) => p.decals?.length ?? 0), spots: sum((p) => p.spots?.length ?? 0) },
    current: { steps: kit.step_total, stepsDone: kit.step_done, decals: kit.decal_total, decalsDone: kit.decal_done },
    canImport: matches.some(Boolean),
  };
}

// backupDir: where a copy of the database goes first when this kit already has results to replace.
export function importShare(db, kitId, share, { backupDir } = {}) {
  const { kit, matches, results } = plan(db, kitId, share);
  if (!matches.some(Boolean)) throw fail(400, '이 키트의 매뉴얼과 쪽 수가 맞는 문서가 없습니다');
  let backup = null;
  if (backupDir && (kit.step_total || kit.decal_total)) {
    fs.mkdirSync(backupDir, { recursive: true });
    backup = path.join(backupDir, `kitlog-before-share-${nowIso().replace(/[:.]/g, '-')}.db`);
    db.prepare('VACUUM INTO ?').run(backup);
  }
  return tx(db, () => {
    const setRole = db.prepare('UPDATE page SET role = ? WHERE id = ?');
    const delSections = db.prepare('DELETE FROM assembly_section WHERE document_id = ?');
    const delSpots = db.prepare('DELETE FROM part_spot WHERE page_id = ?');
    const insSpot = db.prepare('INSERT INTO part_spot (page_id, label, x, y, manual) VALUES (?, ?, ?, ?, ?)');
    const setSearched = db.prepare('UPDATE page SET spots_at = ? WHERE id = ?');
    share.documents.forEach((sd, i) => {
      if (!matches[i]) return;
      if (results.parts) delSections.run(matches[i].doc.id);
      sd.pages.forEach((p, k) => p.role !== 'other' && setRole.run(p.role, matches[i].doc.pages[k].id));
    });
    const out = { parts: null, decals: null, spots: 0, backup: backup && path.basename(backup) };
    // checked data: part names are taken as they are, without the repairs meant for raw AI answers
    if (results.parts) out.parts = importParts(db, kitId, results.parts, { asIs: true });
    if (results.decal) out.decals = importDecals(db, kitId, results.decal);
    if (results.parts) {
      share.documents.forEach((sd, i) => matches[i] && sd.pages.forEach((p, k) => {
        const pageId = matches[i].doc.pages[k].id;
        delSpots.run(pageId);
        setSearched.run(p.spots ? nowIso() : null, pageId);
        for (const s of p.spots ?? []) {
          const q = parsePart(s?.label);
          if (!q || !isInt(q.partNo) || !in01(s.x) || !in01(s.y)) continue;
          insSpot.run(pageId, partLabel(q.runner, q.partNo), s.x, s.y, s.fixed ? 1 : 0);
          out.spots++;
        }
      }));
    }
    return out;
  });
}
