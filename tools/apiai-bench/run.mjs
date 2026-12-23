// D0 (docs/kitlog_service_plan.html §A): run the local-AI pipeline on the Claude API for one kit and
// measure accuracy + cost. Works on a COPY of the DB — the real data/kitlog.db is never opened for writing.
//
//   node tools/apiai-bench/run.mjs   (key: config.json "anthropicApiKey", or env ANTHROPIC_API_KEY)
//   e.g. node tools/apiai-bench/run.mjs --kit 11 [--model claude-opus-5-5] [--effort low]
//        [--stages classify,parts,locate,decals] [--pages 4,5,16] [--out <dir>]
//
// What it does:
//   1. copies data/kitlog.db (+ -wal, -shm) into <out>/db/
//   2. in the copy: page roles of the kit → 'other' (so "쪽 종류 판단" runs like for a new user),
//      unless --keep-roles; --pages limits the run to those page numbers (doc 1) for a cheap first try
//   3. runs analyzeKit with the Claude client (skipExisting off: every page is read again)
//   4. writes the copy's results as schema-1.1 JSON (<out>/answers/) and scores them against the
//      ORIGINAL DB with tools/chatai-bench/compare.mjs; prints tokens, cost, time
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../server/db.js';
import { loadConfig } from '../../server/config.js';
import { getKit } from '../../server/kits.js';
import { analyzeKit } from '../../server/ai/pipeline.js';
import { claudeClient, DEFAULT_CLAUDE_MODEL } from '../../server/ai/claude.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (name, def = null) => { const i = args.indexOf(name); return i < 0 ? def : args[i + 1]; };
const flag = (name) => args.includes(name);
const kitId = Number(opt('--kit'));
const model = opt('--model', DEFAULT_CLAUDE_MODEL);
const effort = opt('--effort', 'low');
const stages = (opt('--stages', 'classify,parts,locate,decals')).split(',');
const onlyPages = opt('--pages') ? new Set(opt('--pages').split(',').map(Number)) : null;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const out = path.resolve(opt('--out', path.join(ROOT, 'tools/apiai-bench/runs', `kit${kitId}_${model}_${effort}_${stamp}`)));
if (!kitId) { console.error('usage: node tools/apiai-bench/run.mjs --kit <id> [--model ..] [--effort ..] [--stages ..] [--pages ..]'); process.exit(1); }
const config = loadConfig();
const apiKey = process.env.ANTHROPIC_API_KEY || config.anthropicApiKey; // config.json (this PC only) or env
if (!apiKey) { console.error('API 키가 없습니다: config.json의 "anthropicApiKey" 또는 환경 변수 ANTHROPIC_API_KEY'); process.exit(1); }
const srcDir = path.join(ROOT, config.dataDir === 'data' ? 'data' : config.dataDir);
fs.mkdirSync(path.join(out, 'db'), { recursive: true });
fs.mkdirSync(path.join(out, 'answers'), { recursive: true });
for (const suf of ['', '-wal', '-shm']) {
  const f = path.join(srcDir, 'kitlog.db' + suf);
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(out, 'db', 'kitlog.db' + suf));
}
const refDb = path.join(out, 'db', 'reference.db'); // untouched copy for scoring
fs.copyFileSync(path.join(out, 'db', 'kitlog.db'), refDb);
for (const suf of ['-wal', '-shm']) if (fs.existsSync(path.join(out, 'db', 'kitlog.db' + suf))) fs.copyFileSync(path.join(out, 'db', 'kitlog.db' + suf), refDb + suf);

const db = openDb(path.join(out, 'db', 'kitlog.db'));
const kit0 = getKit(db, kitId);
if (!kit0) throw new Error(`kit ${kitId} 없음`);
console.log(`키트 ${kitId} ${kit0.name} · 모델 ${model} · effort ${effort} · 단계 ${stages.join(',')}${onlyPages ? ` · 쪽 ${[...onlyPages].join(',')}` : ''}`);
console.log(`작업 폴더 ${out}`);

const pageIds = kit0.documents.flatMap((d) => d.pages);
const roleBefore = new Map(pageIds.map((p) => [p.id, p.role]));
const inRun = (p) => !onlyPages || (kit0.documents[0].pages.includes(p) && onlyPages.has(p.page_no));
if (!flag('--keep-roles')) for (const p of pageIds) if (inRun(p)) db.prepare("UPDATE page SET role = 'other' WHERE id = ?").run(p.id);

const ai = claudeClient({ apiKey, model, effort });
const st = await ai.status();
if (!st.ok) { console.error(st.msg); process.exit(1); }

const t0 = Date.now();
const logLines = [];
const log = (line) => { const s = `[${((Date.now() - t0) / 1000).toFixed(0)}s] ${line}`; logLines.push(s); console.log(s); };
let lastStage = '';
const result = await analyzeKit(
  {
    db, root: config.manualRoot, ai, log,
    progress: (stage, done, total, text) => { if (stage !== lastStage || done === total) { lastStage = stage; console.log(`  · ${stage} ${done}/${total} ${text}`); } },
  },
  kitId,
  { classify: stages.includes('classify'), parts: stages.includes('parts'), locate: stages.includes('locate'), decals: stages.includes('decals'), skipExisting: false, pageIds: onlyPages ? pageIds.filter(inRun).map((p) => p.id) : undefined },
);
const secs = (Date.now() - t0) / 1000;

// ---- page kinds vs the original roles ----
const kit = getKit(db, kitId);
const roleDiff = [];
for (const p of kit.documents.flatMap((d) => d.pages)) {
  if (onlyPages && !onlyPages.has(p.page_no)) continue;
  const was = roleBefore.get(p.id);
  if (stages.includes('classify') && was !== p.role) roleDiff.push(`${p.page_no}쪽: 원래 ${was} · API ${p.role}`);
}

// ---- export the copy's results as answers ----
const lab = (r, n) => (/\d/.test(r) ? `${r}-${n}` : `${r}${n}`);
const parts = { schemaVersion: '1.1', kind: 'parts', kitId: `kit-${kitId}`, pages: [] };
const decal = { schemaVersion: '1.1', kind: 'decal', kitId: `kit-${kitId}`, pages: [] };
for (const [di, d] of kit.documents.entries()) {
  for (const p of d.pages) {
    if (onlyPages && !onlyPages.has(p.page_no)) continue;
    const steps = db.prepare('SELECT id, step_no, repeat, x, y FROM assembly_step WHERE page_id = ? ORDER BY seq').all(p.id);
    if (steps.length) parts.pages.push({ doc: di + 1, page: p.page_no, steps: steps.map((s) => ({ step: s.step_no, repeat: s.repeat, x: s.x ?? 0.5, y: s.y ?? 0.5, parts: db.prepare('SELECT r.name, sp.part_no, sp.qty FROM step_part sp JOIN runner r ON r.id = sp.runner_id WHERE sp.step_id = ?').all(s.id).flatMap((q) => Array(q.qty).fill(lab(q.name, q.part_no))) })) });
    const ds = db.prepare('SELECT id, section, number, x, y, count, opposite_of_id FROM decal_location WHERE page_id = ?').all(p.id);
    const byId = new Map(ds.map((x) => [x.id, x]));
    if (ds.length) decal.pages.push({ doc: di + 1, page: p.page_no, decals: ds.map((x, i) => ({ id: `a${i}`, number: String(x.number), ...(x.section ? { section: x.section } : {}), x: x.x, y: x.y, count: x.count ?? 1, ...(x.opposite_of_id ? { oppositeOf: String(byId.get(x.opposite_of_id)?.number ?? '') } : {}) })) });
  }
}
const ansDir = path.join(out, 'answers', 'api');
fs.mkdirSync(ansDir, { recursive: true });
if (parts.pages.length) fs.writeFileSync(path.join(ansDir, 'parts.json'), JSON.stringify(parts, null, 1));
if (decal.pages.length) fs.writeFileSync(path.join(ansDir, 'decal.json'), JSON.stringify(decal, null, 1));
const spots = db.prepare('SELECT COUNT(*) AS n FROM part_spot ps JOIN page p ON p.id = ps.page_id JOIN document d ON d.id = p.document_id WHERE d.kit_id = ?').get(kitId).n;

const u = ai.usage();
const summary = [
  `# API 시험 · 키트 ${kitId} ${kit0.name} · ${model} · effort ${effort}`,
  `- 걸린 시간 ${(secs / 60).toFixed(1)}분 · 요청 ${u.requests}회 · 입력 ${u.input.toLocaleString()} · 출력 ${u.output.toLocaleString()} 토큰 · 약 $${u.usd?.toFixed(2) ?? '?'} (목록가 기준)`,
  `- 쪽 종류 판단 ${result.classified}쪽${roleDiff.length ? ` · 원래 역할과 다름 ${roleDiff.length}: ${roleDiff.join(' | ')}` : ''}`,
  `- 부품 위치 ${spots}개 · 경고 ${result.warnings.length}`,
  ...result.warnings.slice(0, 30).map((w) => `  - ${w}`),
].join('\n');
fs.writeFileSync(path.join(out, 'summary.md'), summary + '\n\n' + logLines.join('\n') + '\n');
console.log('\n' + summary);
db.close();

console.log('\n---- 원래 DB(로컬 AI · 검수 결과) 대비 ----');
const cmp = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(ROOT, 'tools/chatai-bench/compare.mjs'), '--db', refDb, '--kit', String(kitId), ansDir], { encoding: 'utf8' });
fs.writeFileSync(path.join(out, 'compare.txt'), cmp.stdout + cmp.stderr);
console.log(cmp.stdout.split('\n# 합계')[1] ? '# 합계' + cmp.stdout.split('\n# 합계')[1] : cmp.stdout + cmp.stderr);
console.log(`자세한 대조: ${path.join(out, 'compare.txt')}`);
