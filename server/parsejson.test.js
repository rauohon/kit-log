import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateResult, parsePart, fixRunnerSplit, fixRunnerWord, runnerKey, summaryToJson } from './parsejson.js';

// Real extraction results from the 2026-11-17 AI trial (MGSD Wing Zero EW), see docs §06.
const decalFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/wing-decal-p16.json', import.meta.url), 'utf8'));
const partsFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/wing-parts-p4.json', import.meta.url), 'utf8'));

// Minimal kit shape as returned by getKit: one 16-page document, p16 = decal, p4 = assembly.
function kit({ docs = 1 } = {}) {
  const pages = (n) => Array.from({ length: n }, (_, i) => ({ page_no: i + 1, role: i === 15 ? 'decal' : i === 3 ? 'assembly' : 'other' }));
  return { id: 1, documents: Array.from({ length: docs }, (_, i) => ({ title: `doc${i + 1}`, pages: pages(16) })) };
}
const clone = (o) => JSON.parse(JSON.stringify(o));

test('parsePart reads plain and digit-bearing runner names', () => {
  assert.deepEqual(parsePart('A13'), { runner: 'A', partNo: 13 });
  assert.deepEqual(parsePart('d1-1'), { runner: 'D1', partNo: 1 });
  assert.deepEqual(parsePart(' H 4 '), { runner: 'H', partNo: 4 });
  assert.equal(parsePart('13A'), null);
  assert.deepEqual(parsePart('D1①'), { runner: 'D1', partNo: 1 });
});

test('parsePart reads letter runners with a hyphen and copied circled numbers', () => {
  assert.deepEqual(parsePart('PG-1'), { runner: 'PG', partNo: 1 }); // Kotobukiya polycap runner
  assert.deepEqual(parsePart('pg-12'), { runner: 'PG', partNo: 12 });
  assert.deepEqual(parsePart('H①'), { runner: 'H', partNo: 1 });
  assert.deepEqual(parsePart('Z2④'), { runner: 'Z2', partNo: 4 });
  assert.deepEqual(parsePart('Z2⑬'), { runner: 'Z2', partNo: 13 });
  assert.deepEqual(parsePart('A㉑'), { runner: 'A', partNo: 21 });
  assert.equal(parsePart('PG-'), null);
  assert.equal(parsePart('-1'), null);
  assert.equal(parsePart('①'), null);
  // a two-digit number the model wrote one circle per digit (⑩ = 0), as on 천막 p70
  assert.deepEqual(parsePart('O3⑤⑨'), { runner: 'O3', partNo: 59 });
  assert.deepEqual(parsePart('O3⑥⑩'), { runner: 'O3', partNo: 60 });
  assert.deepEqual(parsePart('N3③⑩'), { runner: 'N3', partNo: 30 });
  assert.deepEqual(parsePart('N3②④'), { runner: 'N3', partNo: 24 });
});

test('fixRunnerSplit restores the dropped hyphen of a digit-bearing runner from the section runner lists', () => {
  const known = new Set(['A1', 'A3', 'B', 'P1', 'P2', 'O3', 'W1', 'BASED'].map(runnerKey));
  const fix = (s) => fixRunnerSplit(parsePart(s), known);
  assert.deepEqual(fix('P116'), { runner: 'P1', partNo: 16 });
  assert.deepEqual(fix('P26'), { runner: 'P2', partNo: 6 });
  assert.deepEqual(fix('O36'), { runner: 'O3', partNo: 6 });
  assert.deepEqual(fix('P1-16'), { runner: 'P1', partNo: 16 }); // already right
  assert.deepEqual(fix('B12'), { runner: 'B', partNo: 12 }); // B itself is listed
  assert.deepEqual(fix('P10'), { runner: 'P', partNo: 10 }); // would be P1-0: no part 0
  assert.deepEqual(fix('W5'), { runner: 'W', partNo: 5 }); // one digit: nothing to split
  assert.deepEqual(fix('Q11'), { runner: 'Q', partNo: 11 }); // Q1 not listed
  assert.equal(runnerKey('Base D'), 'BASED');
});

test('the real decal trial result validates cleanly', () => {
  const r = validateResult(kit(), 'decal', decalFixture);
  assert.deepEqual(r.errors, []);
  assert.equal(r.summary.decals, 107);
  assert.equal(r.ok, true);
});

test('the real parts trial result validates and collects runners', () => {
  const r = validateResult(kit(), 'parts', partsFixture);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  const s = summaryToJson(r.summary);
  assert.equal(s.steps, 6);
  assert.equal(s.parts, 30);
  assert.deepEqual(s.runners.D1, [1, 2, 3, 4]);
});

test('a fenced chat answer is accepted as text', () => {
  const text = '```json\n' + JSON.stringify(decalFixture) + '\n```';
  assert.equal(validateResult(kit(), 'decal', text).ok, true);
});

test('syntax errors and wrong shapes are reported, not thrown', () => {
  assert.match(validateResult(kit(), 'decal', '{ "pages": [ }').errors[0].msg, /JSON 문법 오류/);
  assert.match(validateResult(kit(), 'decal', '[]').errors[0].msg, /객체/);
  assert.equal(validateResult(kit(), 'decal', { schemaVersion: '1.1', pages: [] }).errors[0].path, 'pages');
});

test('decal errors point at the exact field', () => {
  const bad = clone(decalFixture);
  const d = bad.pages[0].decals;
  d[0].x = 1.4;
  d[1].id = d[2].id;
  delete d[3].number;
  d[4].count = 0;
  const r = validateResult(kit(), 'decal', bad);
  const paths = r.errors.map((e) => e.path);
  assert.ok(paths.includes('pages[0].decals[0].x'));
  assert.ok(paths.includes('pages[0].decals[2].id'));
  assert.ok(paths.includes('pages[0].decals[3].number'));
  assert.ok(paths.includes('pages[0].decals[4].count'));
  assert.equal(r.ok, false);
});

test('page addressing: doc/page ranges, kind mismatch, role and kitId warnings', () => {
  const bad = clone(decalFixture);
  bad.pages[0].page = 17;
  assert.match(validateResult(kit(), 'decal', bad).errors[0].msg, /1~16/);
  bad.pages[0].page = 16;
  bad.pages[0].doc = 2;
  assert.match(validateResult(kit(), 'decal', bad).errors[0].msg, /문서 번호는 1~1/);
  assert.equal(validateResult(kit({ docs: 2 }), 'decal', bad).ok, true); // doc 2 exists now
  assert.match(validateResult(kit(), 'parts', decalFixture).errors[0].msg, /"parts" 결과를 기대/);
  const other = clone(decalFixture);
  other.pages[0].page = 5; // not tagged as a decal page
  other.kitId = 'kit-99';
  const w = validateResult(kit(), 'decal', other).warnings.map((x) => x.msg).join(' | ');
  assert.match(w, /데칼" 쪽으로 표시되어 있지 않습니다/);
  assert.match(w, /kit-1/);
});

test('decal warnings: dangling oppositeOf and near-duplicate reads', () => {
  const w = clone(decalFixture);
  const d = w.pages[0].decals;
  d.push({ id: 'x1', number: '99', x: 0.5, y: 0.5, oppositeOf: '98' });
  d.push({ id: 'x2', number: '9', x: d[0].x + 0.002, y: d[0].y });
  const msgs = validateResult(kit(), 'decal', w).warnings.map((x) => x.msg).join(' | ');
  assert.match(msgs, /짝 번호 98/);
  assert.match(msgs, /번호 9이\(가\) 거의 같은 위치/);
});

test('parts errors and section-runner warnings', () => {
  const bad = clone(partsFixture);
  bad.pages[0].steps[0].parts.push('X?');
  bad.pages[0].steps[1].parts.push('J5'); // section 01 runners: A B C D1 E H
  bad.pages[0].steps[2].repeat = 0;
  bad.pages[0].steps.push({ step: '01-1', parts: ['A1'] });
  const r = validateResult(kit(), 'parts', bad);
  assert.ok(r.errors.some((e) => e.path === 'pages[0].steps[0].parts[3]' && /읽을 수 없습니다/.test(e.msg)));
  assert.ok(r.errors.some((e) => e.path === 'pages[0].steps[2].repeat'));
  const msgs = r.warnings.map((x) => x.msg).join(' | ');
  assert.match(msgs, /J5: 섹션 01의 사용 런너 목록/);
  assert.match(msgs, /단계 01-1이\(가\)/);
});

test('a section runner list naming single parts ("PG-3") still counts as the runner', () => {
  const p = clone(partsFixture);
  p.pages[0].sections[0].runners.push('PG-3');
  p.pages[0].steps[1].parts.push('PG-5');
  const r = validateResult(kit(), 'parts', p);
  assert.ok(!r.warnings.some((w) => /PG-5: 섹션/.test(w.msg)), JSON.stringify(r.warnings));
});

test('a real AI answer from a separate chat (Chinese/diamond-style decal page) validates cleanly', () => {
  // Wing Zero custom kit, doc 2 (aftermarket wing set) page 11 — 58 marks, user-run 2026-11-17
  const real = JSON.parse(fs.readFileSync(new URL('./fixtures/wing-cam-decal-d2p11.json', import.meta.url), 'utf8'));
  const k = { id: 11, documents: [
    { title: '윙제로커스텀', pages: Array.from({ length: 16 }, (_, i) => ({ page_no: i + 1, role: 'other' })) },
    { title: 'CamScanner', pages: Array.from({ length: 11 }, (_, i) => ({ page_no: i + 1, role: i === 10 ? 'decal' : 'other' })) },
  ] };
  const r = validateResult(k, 'decal', real);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.summary.decals, 58);
});

test('parsePart reads runner names that are words', () => {
  for (const s of ['BaseD⑯', 'BaseD-16', 'Base D 16', 'BASE-D-16', 'ＢａｓｅＤ－１６']) assert.deepEqual(parsePart(s), { runner: 'BASED', partNo: 16 }, s);
  assert.deepEqual(parsePart('PCB–5'), { runner: 'PCB', partNo: 5 });
  assert.deepEqual(parsePart('部品D-3'), { runner: '部品D', partNo: 3 });
  assert.equal(parsePart('03-5'), null); // a sub-assembly reference
});

test('fixRunnerWord restores a shortened word runner only when the section list settles it', () => {
  const list = new Set(['A2', 'P2', 'BASED', 'BASEE']);
  assert.equal(fixRunnerWord(parsePart('D16'), list).runner, 'BASED');
  assert.equal(fixRunnerWord(parsePart('A2-13'), list).runner, 'A2');
  assert.equal(fixRunnerWord(parsePart('D16'), new Set(['D', 'BASED'])).runner, 'D');
  assert.equal(fixRunnerWord(parsePart('W5'), new Set(['ZW'])).runner, 'W');
  assert.equal(fixRunnerWord(parsePart('D16'), null).runner, 'D');
});
