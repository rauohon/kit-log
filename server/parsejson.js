// Validation of AI result JSON (schema 1.1, docs/kitlog_mvp_plan.html §05).
// Pages are addressed as { doc, page }: doc = document order in the kit (1-based, default 1),
// page = page order inside that document (1-based) — the same numbers the export filenames carry.
// Returns { ok, errors[], warnings[], summary, data } (data = the parsed object) and never throws on bad input.

const PART_RE = /^([A-Z]+)-?(\d+)$|^([A-Z]+\d+)-(\d+)$/; // A13, PG-1 | D1-1

// circled numbers as printed: ①-⑳, ㉑-㉟, ㊱-㊿ → 1..50
const circled = (ch) => {
  const c = ch.codePointAt(0);
  if (c >= 0x2460 && c <= 0x2473) return c - 0x2460 + 1;
  if (c >= 0x3251 && c <= 0x325f) return c - 0x3251 + 21;
  return c - 0x32b1 + 36; // 0x32b1..0x32bf
};

const isInt = (v) => Number.isInteger(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

import { hasRole } from './roles.js';

export function parsePart(raw) {
  // The model sometimes copies the circle itself: H① → H1, Z2④ → Z2-4 (a digit-bearing runner takes a hyphen).
  // A number past what one Unicode circle holds comes out one circle per digit, ⑩ standing for a 0:
  // O3⑤⑨ is O3-59 and N3③⑩ is N3-30 (천막 2026-11-27, checked against the page).
  const s = String(raw).trim()
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCodePoint(ch.codePointAt(0) - 0xfee0)) // full-width
    .replace(/[‐‑‒–—−－]/g, '-')
    .toUpperCase().replace(/\s+/g, '')
    .replace(/(\d?)([①-⑳㉑-㉟㊱-㊿]+)$/u, (_, d, run) => {
      const n = [...run].map((ch, i) => (i > 0 && circled(ch) === 10 ? '0' : String(circled(ch)))).join('');
      return `${d}${d ? '-' : ''}${n}`;
    });
  const m = PART_RE.exec(s);
  if (!m) {
    // any other runner name, as long as a hyphen sets the number apart: "BASE-D-16" → BASED 16, "部品D-3"
    const w = /^(\p{L}[\p{L}\d._/-]*)-(\d+)$/u.exec(s);
    return w ? { runner: w[1].replace(/[._/-]/g, ''), partNo: Number(w[2]) } : null;
  }
  return m[1] ? { runner: m[1], partNo: Number(m[2]) } : { runner: m[3], partNo: Number(m[4]) };
}

// runner names compared without case or spaces ("Base D" = "BASED")
export const runnerKey = (name) => String(name).toUpperCase().replace(/\s+/g, '');

// The model drops the hyphen of a digit-bearing runner: P1⑯ comes back "P116", read as runner P, part 116.
// With the runners the manual lists for its sections (`known`, runnerKey'd), "P116" is P1-16 when P1 is
// listed and P is not. Anything else is returned unchanged.
export function fixRunnerSplit(p, known) {
  if (!p || /\d/.test(p.runner) || known.has(p.runner)) return p;
  const digits = String(p.partNo);
  if (digits.length < 2 || digits[1] === '0' || !known.has(p.runner + digits[0])) return p;
  return { runner: p.runner + digits[0], partNo: Number(digits.slice(1)) };
}

// The model shortens a runner whose name is a word: "BaseD⑯" comes back "D16" (크샤트리아 stand, 2026-12-23).
// `listed` = the runners printed for this section (runnerKey'd). When it has no D but exactly one name that is
// a word + D, the part is on that one. Only for a word of 3+ letters: a missing W next to ZW is more likely a
// list that was read incompletely, and guessing there would book the part on the wrong runner.
export function fixRunnerWord(p, listed) {
  if (!p || !listed?.size || listed.has(p.runner)) return p;
  const hits = [...listed].filter((n) => n.endsWith(p.runner) && /^\p{L}{3,}$/u.test(n.slice(0, -p.runner.length)));
  return hits.length === 1 ? { ...p, runner: hits[0] } : p;
}

export function validateResult(kit, kind, input) {
  const errors = [];
  const warnings = [];
  const err = (path, msg) => errors.push({ path, msg });
  const warn = (path, msg) => warnings.push({ path, msg });

  let data = input;
  if (typeof input === 'string') {
    // tolerate a ```json fenced block pasted straight from a chat answer
    const text = input.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { ok: false, errors: [{ path: '', msg: `JSON 문법 오류: ${e.message}` }], warnings, summary: null };
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errors: [{ path: '', msg: '최상위는 객체({ ... })여야 합니다' }], warnings, summary: null };
  }

  if (data.schemaVersion !== '1.1') warn('schemaVersion', `"1.1"이 아닙니다 (${JSON.stringify(data.schemaVersion)})`);
  if (data.kind !== undefined && data.kind !== kind) err('kind', `"${kind}" 결과를 기대했는데 "${data.kind}"입니다`);
  if (data.kitId !== undefined && data.kitId !== `kit-${kit.id}`) warn('kitId', `이 키트(kit-${kit.id})와 다릅니다: ${data.kitId}`);
  if (!Array.isArray(data.pages) || !data.pages.length) {
    err('pages', '비어 있지 않은 배열이어야 합니다');
    return { ok: false, errors, warnings, summary: null };
  }

  const docs = kit.documents;
  const seenPage = new Set();
  const summary = { pages: 0, decals: 0, steps: 0, parts: 0, runners: {} };
  const seenStep = new Map();

  data.pages.forEach((pg, i) => {
    const P = `pages[${i}]`;
    if (!pg || typeof pg !== 'object') return err(P, '객체여야 합니다');
    const docNo = pg.doc ?? 1;
    if (!isInt(docNo) || docNo < 1 || docNo > docs.length) return err(`${P}.doc`, `문서 번호는 1~${docs.length}이어야 합니다 (${JSON.stringify(pg.doc)})`);
    const doc = docs[docNo - 1];
    if (!isInt(pg.page) || pg.page < 1 || pg.page > doc.pages.length) {
      return err(`${P}.page`, `"${doc.title}"의 쪽 번호는 1~${doc.pages.length}이어야 합니다 (${JSON.stringify(pg.page)})`);
    }
    const key = `${docNo}:${pg.page}`;
    if (seenPage.has(key)) warn(P, `문서 ${docNo} ${pg.page}쪽이 두 번 나옵니다`);
    seenPage.add(key);
    const page = doc.pages[pg.page - 1];
    summary.pages++;
    const wantRole = kind === 'decal' ? 'decal' : 'assembly';
    if (!hasRole(page.role, wantRole)) warn(P, `문서 ${docNo} ${pg.page}쪽은 "${wantRole === 'decal' ? '데칼' : '조립'}" 쪽으로 표시되어 있지 않습니다`);

    if (kind === 'decal') validateDecalPage(pg, P, err, warn, summary);
    else validatePartsPage(pg, P, err, warn, summary, seenStep, docNo);
  });

  return { ok: errors.length === 0, errors, warnings, summary, data };
}

function validateDecalPage(pg, P, err, warn, summary) {
  if (!Array.isArray(pg.decals)) return err(`${P}.decals`, '배열이어야 합니다');
  const ids = new Set();
  const numbers = new Set(pg.decals.map((d) => (d && isStr(d.number) ? d.number.trim() : null)).filter(Boolean));
  pg.decals.forEach((d, j) => {
    const D = `${P}.decals[${j}]`;
    if (!d || typeof d !== 'object') return err(D, '객체여야 합니다');
    if (!isStr(d.id)) err(`${D}.id`, '문자열이어야 합니다');
    else if (ids.has(d.id)) err(`${D}.id`, `id가 중복됩니다: ${d.id}`);
    else ids.add(d.id);
    if (!isStr(d.number)) err(`${D}.number`, '번호(문자열)가 필요합니다');
    for (const c of ['x', 'y']) {
      if (!isNum(d[c])) err(`${D}.${c}`, '숫자여야 합니다');
      else if (d[c] < 0 || d[c] > 1) err(`${D}.${c}`, `0~1 범위여야 합니다 (${d[c]})`);
    }
    if (d.count !== undefined && (!isInt(d.count) || d.count < 1)) err(`${D}.count`, '1 이상의 정수여야 합니다');
    if (d.section !== undefined && !isStr(d.section)) err(`${D}.section`, '문자열이어야 합니다');
    if (d.confidence !== undefined && (!isNum(d.confidence) || d.confidence < 0 || d.confidence > 1)) err(`${D}.confidence`, '0~1 숫자여야 합니다');
    if (d.oppositeOf !== undefined) {
      if (!isStr(d.oppositeOf)) err(`${D}.oppositeOf`, '번호(문자열)여야 합니다');
      else if (!numbers.has(d.oppositeOf.trim())) warn(`${D}.oppositeOf`, `짝 번호 ${d.oppositeOf}이(가) 이 쪽에 없습니다`);
    }
  });
  // same number almost on the same spot is usually a double read
  const list = pg.decals.filter((d) => d && isStr(d.number) && isNum(d.x) && isNum(d.y));
  for (let a = 0; a < list.length; a++) {
    for (let b = a + 1; b < list.length; b++) {
      if (list[a].number === list[b].number && Math.hypot(list[a].x - list[b].x, list[a].y - list[b].y) < 0.01) {
        warn(`${P}.decals`, `번호 ${list[a].number}이(가) 거의 같은 위치에 두 번 있습니다 (${list[a].id}, ${list[b].id})`);
      }
    }
  }
  summary.decals += pg.decals.length;
}

function validatePartsPage(pg, P, err, warn, summary, seenStep, docNo) {
  const sectionRunners = new Map();
  if (pg.sections !== undefined) {
    if (!Array.isArray(pg.sections)) err(`${P}.sections`, '배열이어야 합니다');
    else
      pg.sections.forEach((s, k) => {
        const S = `${P}.sections[${k}]`;
        if (!s || !isStr(s.section)) return err(`${S}.section`, '섹션 번호(문자열)가 필요합니다');
        if (s.runners !== undefined && (!Array.isArray(s.runners) || !s.runners.every(isStr))) return err(`${S}.runners`, '문자열 배열이어야 합니다');
        if (s.runners) sectionRunners.set(s.section.trim(), new Set(s.runners.map((r) => runnerKey(r).replace(/^([A-Z]+\d*)-\d+$/, '$1')))); // "PG-3" in the list → runner PG
      });
  }
  if (!Array.isArray(pg.steps)) return err(`${P}.steps`, '배열이어야 합니다');
  pg.steps.forEach((st, j) => {
    const S = `${P}.steps[${j}]`;
    if (!st || typeof st !== 'object') return err(S, '객체여야 합니다');
    if (!isStr(st.step)) return err(`${S}.step`, '단계 번호(문자열)가 필요합니다');
    const step = st.step.trim();
    // step numbers restart per document (a kit can bundle several products)
    const sk = `${docNo}|${step}`;
    if (seenStep.has(sk)) warn(`${S}.step`, `단계 ${step}이(가) ${seenStep.get(sk)}에도 있습니다`);
    else seenStep.set(sk, S);
    if (st.repeat !== undefined && (!isInt(st.repeat) || st.repeat < 1)) err(`${S}.repeat`, '1 이상의 정수여야 합니다');
    // optional position of the printed step number (lets the viewer jump to "06-4")
    if ((st.x === undefined) !== (st.y === undefined)) warn(S, 'x, y 중 하나만 있습니다 (위치는 무시합니다)');
    for (const c of ['x', 'y']) {
      if (st[c] !== undefined && (!isNum(st[c]) || st[c] < 0 || st[c] > 1)) err(`${S}.${c}`, `0~1 숫자여야 합니다 (${st[c]})`);
    }
    if (!Array.isArray(st.parts)) return err(`${S}.parts`, '배열이어야 합니다');
    const sectionNo = step.split('-')[0];
    const allowed = sectionRunners.get(sectionNo);
    st.parts.forEach((raw, k) => {
      const parsed = parsePart(raw);
      if (!parsed) return err(`${S}.parts[${k}]`, `부품 표기를 읽을 수 없습니다: ${JSON.stringify(raw)} (예: "A13", "D1-1")`);
      if (allowed && !allowed.has(parsed.runner)) warn(`${S}.parts[${k}]`, `${raw}: 섹션 ${sectionNo}의 사용 런너 목록(${[...allowed].join(', ')})에 ${parsed.runner}이(가) 없습니다`);
      const r = (summary.runners[parsed.runner] ??= new Set());
      r.add(parsed.partNo);
      summary.parts++;
    });
    summary.steps++;
  });
}

// JSON-friendly summary (Sets → sorted arrays)
export function summaryToJson(summary) {
  if (!summary) return null;
  return {
    ...summary,
    runners: Object.fromEntries(Object.entries(summary.runners).sort().map(([k, v]) => [k, [...v].sort((a, b) => a - b)])),
  };
}
