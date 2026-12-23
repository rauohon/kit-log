// D0 (docs/kitlog_service_plan.html §A): score chat-AI answers against what is already in the DB
// (local AI results — a reference, not ground truth: disagreements are what a person checks).
//
//   node tools/chatai-bench/compare.mjs --db <copy of kitlog.db> --kit 22 <answer files or folders...>
//
// Answer files = the chat AI's reply saved as-is (```json fences are fine). kind (parts/decal) is read
// from the JSON. Run on a DB COPY (copy kitlog.db + -wal + -shm together); nothing is written.
// Folders are read recursively; a folder name (e.g. results/chatgpt/) becomes the "AI" label.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { validateResult, parsePart } from '../../server/parsejson.js';
import { getKit } from '../../server/kits.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const dbPath = opt('--db');
const kitId = Number(opt('--kit'));
const DECAL_DIST = Number(opt('--dist') ?? 0.03); // same mark if within 3% of the page
if (!dbPath || !kitId || !args.length) {
  console.error('usage: node tools/chatai-bench/compare.mjs --db <db copy> --kit <id> [--dist 0.03] <files|dirs...>');
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const kit = getKit(db, kitId);
if (!kit) throw new Error(`kit ${kitId} not found`);

const label = (runner, no) => (/\d/.test(runner) ? `${runner}-${no}` : `${runner}${no}`);
const pageOf = (docNo, pageNo) => kit.documents[(docNo ?? 1) - 1]?.pages[pageNo - 1];

// ---- reference from the DB ----
function refSteps(pageId) {
  const steps = db.prepare('SELECT id, step_no, repeat FROM assembly_step WHERE page_id = ? ORDER BY seq').all(pageId);
  const partsStmt = db.prepare('SELECT r.name, sp.part_no, sp.qty FROM step_part sp JOIN runner r ON r.id = sp.runner_id WHERE sp.step_id = ?');
  return steps.map((s) => ({
    step: s.step_no, repeat: s.repeat,
    parts: partsStmt.all(s.id).flatMap((p) => Array(p.qty).fill(label(p.name, p.part_no))),
  }));
}
function refDecals(pageId) {
  const rows = db.prepare('SELECT id, section, number, x, y, count, opposite_of_id FROM decal_location WHERE page_id = ?').all(pageId);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return rows.map((r) => ({ section: r.section ?? '', number: String(r.number), x: r.x, y: r.y, count: r.count ?? 1, oppositeOf: r.opposite_of_id ? String(byId.get(r.opposite_of_id)?.number ?? '') : '' }));
}

// multiset difference a - b
function minus(a, b) {
  const left = [...b];
  return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; });
}

function compareParts(pg, page) {
  const ref = refSteps(page.id);
  const got = (pg.steps ?? []).map((s) => ({
    step: String(s.step).trim(), repeat: s.repeat ?? 1,
    parts: (s.parts ?? []).map((p) => { const q = parsePart(p); return q ? label(q.runner, q.partNo) : `?${p}`; }),
  }));
  const r = { refSteps: ref.length, gotSteps: got.length, refParts: 0, gotParts: 0, sameParts: 0, notes: [] };
  const refBy = new Map(ref.map((s) => [s.step, s]));
  const gotBy = new Map(got.map((s) => [s.step, s]));
  for (const s of ref) r.refParts += s.parts.length;
  for (const s of got) r.gotParts += s.parts.length;
  for (const s of ref) if (!gotBy.has(s.step)) r.notes.push(`단계 ${s.step}: 채팅 AI에 없음 (로컬 ${s.parts.join(' ')})`);
  for (const s of got) {
    const o = refBy.get(s.step);
    if (!o) { r.notes.push(`단계 ${s.step}: 로컬에 없음 (채팅 ${s.parts.join(' ')})`); continue; }
    const onlyRef = minus(o.parts, s.parts);
    const onlyGot = minus(s.parts, o.parts);
    r.sameParts += s.parts.length - onlyGot.length;
    if (onlyRef.length || onlyGot.length) r.notes.push(`단계 ${s.step}: 로컬만 [${onlyRef.join(' ')}] · 채팅만 [${onlyGot.join(' ')}]`);
    if ((o.repeat ?? 1) !== (s.repeat ?? 1)) r.notes.push(`단계 ${s.step}: 반복 로컬 ×${o.repeat} · 채팅 ×${s.repeat}`);
  }
  return r;
}

function compareDecals(pg, page) {
  const ref = refDecals(page.id);
  const got = (pg.decals ?? []).map((d) => ({ section: d.section ?? '', number: String(d.number).trim(), x: d.x, y: d.y, count: d.count ?? 1, oppositeOf: d.oppositeOf != null ? String(d.oppositeOf) : '' }));
  // distances in export pixels (long edge 2400 for PDFs — what the AI saw), not PDF points
  const kind = kit.documents.find((d) => d.pages.some((p) => p.id === page.id))?.kind;
  const sc = kind === "pdf" ? 2400 / Math.max(page.width, page.height) : Math.min(1, 2400 / Math.max(page.width, page.height));
  const W = page.width * sc, H = page.height * sc;
  // nearest-first pairing regardless of number, so a misread shows up as "same place, other number"
  const pairs = [];
  got.forEach((g, i) => ref.forEach((o, j) => { const d = Math.hypot(g.x - o.x, g.y - o.y); if (d < DECAL_DIST) pairs.push([d, i, j]); }));
  pairs.sort((a, b) => a[0] - b[0]);
  const gi = new Set(), rj = new Set(), matched = [];
  for (const [d, i, j] of pairs) { if (gi.has(i) || rj.has(j)) continue; gi.add(i); rj.add(j); matched.push({ d, g: got[i], o: ref[j] }); }
  const r = { ref: ref.length, got: got.length, sameNumber: 0, otherNumber: 0, countDiff: 0, oppDiff: 0, distPx: [], notes: [] };
  const fmt = (m) => `${m.section ? m.section + '-' : ''}${m.number} (${(m.x * 100).toFixed(1)}%, ${(m.y * 100).toFixed(1)}%)`;
  for (const m of matched) {
    const same = m.g.number === m.o.number && m.g.section === m.o.section;
    if (!same) { r.otherNumber++; r.notes.push(`번호 다름: 로컬 ${fmt(m.o)} · 채팅 ${m.g.number}`); continue; }
    r.sameNumber++;
    r.distPx.push(Math.hypot((m.g.x - m.o.x) * W, (m.g.y - m.o.y) * H));
    if (m.g.count !== m.o.count) { r.countDiff++; r.notes.push(`장 수 다름: ${fmt(m.o)} 로컬 ${m.o.count} · 채팅 ${m.g.count}`); }
    if (m.g.oppositeOf !== m.o.oppositeOf) { r.oppDiff++; r.notes.push(`반대쪽 짝 다름: ${fmt(m.o)} 로컬 "${m.o.oppositeOf}" · 채팅 "${m.g.oppositeOf}"`); }
  }
  ref.forEach((o, j) => { if (!rj.has(j)) r.notes.push(`채팅 AI가 못 찾음: ${fmt(o)}`); });
  got.forEach((g, i) => { if (!gi.has(i)) r.notes.push(`로컬에 없음(오답 또는 로컬이 놓침): ${fmt(g)}`); });
  r.onlyRef = ref.length - rj.size;
  r.onlyGot = got.length - gi.size;
  return r;
}

// ---- files ----
function* walk(p) {
  if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p).sort()) yield* walk(path.join(p, f));
  else if (/\.(json|txt)$/i.test(p)) yield p; // notes.md is for people
}
const files = args.flatMap((a) => [...walk(a)]);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const totals = new Map(); // ai → kind → sums
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  let kind = /"kind"\s*:\s*"(decal|parts)"/.exec(text)?.[1];
  if (!kind) { console.log(`\n## ${file}\n  kind를 알 수 없음 (건너뜀)`); continue; }
  const v = validateResult(kit, kind, text);
  const ai = path.basename(path.dirname(file));
  console.log(`\n## ${file}  [${ai} · ${kind}]`);
  if (!v.data) { console.log(`  JSON 읽기 실패: ${v.errors.map((e) => e.msg).join('; ')}`); continue; }
  if (v.errors.length) console.log(`  검증 오류 ${v.errors.length}: ${v.errors.slice(0, 5).map((e) => `${e.path} ${e.msg}`).join(' | ')}`);
  if (v.warnings.length) console.log(`  확인할 점 ${v.warnings.length}: ${v.warnings.slice(0, 5).map((e) => `${e.path} ${e.msg}`).join(' | ')}`);
  const t = totals.get(ai) ?? {}; totals.set(ai, t);
  const s = (t[kind] ??= { files: 0, pages: 0, errors: 0, ref: 0, got: 0, same: 0, other: 0, onlyRef: 0, onlyGot: 0, countDiff: 0, oppDiff: 0, dist: [], stepRef: 0, stepGot: 0 });
  s.files++; s.errors += v.errors.length;
  for (const pg of v.data.pages ?? []) {
    const page = pageOf(pg.doc, pg.page);
    if (!page) continue;
    s.pages++;
    if (kind === 'parts') {
      const r = compareParts(pg, page);
      s.stepRef += r.refSteps; s.stepGot += r.gotSteps; s.ref += r.refParts; s.got += r.gotParts; s.same += r.sameParts;
      console.log(`  ${pg.doc ?? 1}-${pg.page}쪽: 단계 로컬 ${r.refSteps} · 채팅 ${r.gotSteps} | 부품 로컬 ${r.refParts} · 채팅 ${r.gotParts} · 일치 ${r.sameParts}`);
      for (const n of r.notes) console.log(`      ${n}`);
    } else {
      const r = compareDecals(pg, page);
      Object.assign(s, { ref: s.ref + r.ref, got: s.got + r.got, same: s.same + r.sameNumber, other: s.other + r.otherNumber, onlyRef: s.onlyRef + r.onlyRef, onlyGot: s.onlyGot + r.onlyGot, countDiff: s.countDiff + r.countDiff, oppDiff: s.oppDiff + r.oppDiff });
      s.dist.push(...r.distPx);
      const md = median(r.distPx);
      console.log(`  ${pg.doc ?? 1}-${pg.page}쪽: 로컬 ${r.ref} · 채팅 ${r.got} | 같은 번호 ${r.sameNumber} · 다른 번호 ${r.otherNumber} · 채팅이 못 찾음 ${r.onlyRef} · 로컬에 없음 ${r.onlyGot} | 위치 차 중간값 ${md == null ? '-' : md.toFixed(0) + 'px'} (이미지 긴 변 2400 기준)`);
      for (const n of r.notes) console.log(`      ${n}`);
    }
  }
}

console.log('\n# 합계 (로컬 AI 결과 대비 — 정답이 아니라 기준. 다른 곳은 사람이 확인)');
for (const [ai, t] of totals) {
  if (t.parts) {
    const p = t.parts;
    console.log(`- ${ai} · 부품: 답 ${p.files}개 · ${p.pages}쪽 · 검증 오류 ${p.errors} | 단계 로컬 ${p.stepRef} · 채팅 ${p.stepGot} | 부품 로컬 ${p.ref} · 채팅 ${p.got} · 일치 ${p.same} (${p.ref ? ((p.same / p.ref) * 100).toFixed(1) : '-'}%)`);
  }
  if (t.decal) {
    const d = t.decal; const md = median(d.dist);
    console.log(`- ${ai} · 데칼: ${d.pages}쪽 | 로컬 ${d.ref} · 채팅 ${d.got} | 같은 번호 ${d.same} · 다른 번호 ${d.other} · 못 찾음 ${d.onlyRef} · 로컬에 없음 ${d.onlyGot} | 장 수 다름 ${d.countDiff} · 짝 다름 ${d.oppDiff} | 위치 차 중간값 ${md == null ? '-' : md.toFixed(0) + 'px'}`);
  }
}
