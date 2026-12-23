import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveItems, mergeTileItems, normalizeLabels, tileGrid } from './resolve.js';

const fx = (f) => JSON.parse(fs.readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8'));
const W = 1000, H = 1000;
const mark = (number, gx, gy) => ({ kind: 'mark', number, gx, gy });
const label = (text, number, forNo, gx, gy) => ({ kind: 'label', text, number, for: forNo, gx, gy });

test('same number in an other-side label = two sheets; different number = the partner location', () => {
  const { decals } = resolveItems([
    mark('35', 0.2, 0.2), label('另一边', '35', '35', 0.24, 0.2),
    mark('17', 0.5, 0.5), label('另一边', '22', '17', 0.54, 0.5),
    mark('5', 0.8, 0.8), label('両側', undefined, '5', 0.83, 0.8),
  ], W, H);
  const by = (n) => decals.filter((d) => d.number === n);
  assert.equal(by('35').length, 1);
  assert.equal(by('35')[0].count, 2);
  assert.equal(by('22')[0].oppositeOf, '17');
  assert.ok(Math.abs(by('22')[0].gx - 0.54) < 1e-9, 'partner sits at the label');
  assert.equal(by('5')[0].count, 2);
});

test('反対側は ⑱: the partner is its own circled mark next to the label', () => {
  const { decals } = resolveItems([mark('17', 0.3, 0.3), label('反対側は', undefined, '17', 0.3, 0.33), mark('18', 0.3, 0.36)], W, H);
  assert.equal(decals.find((d) => d.number === '18').oppositeOf, '17');
  assert.equal(decals.length, 2);
});

test('runner letter + circled number is a part, not a decal; label pieces are joined', () => {
  const { decals } = resolveItems([mark('10', 0.4, 0.4), label('D', undefined, '10', 0.37, 0.4), mark('3', 0.1, 0.1)], W, H);
  assert.deepEqual(decals.map((d) => d.number), ['3']);
  const joined = normalizeLabels([label('侧面', undefined, '7', 0.5, 0.5), label('', '8', '7', 0.52, 0.5)], W, H);
  assert.deepEqual(joined.map((l) => [l.text, l.number]), [['侧面', '8']]);
  assert.equal(normalizeLabels([label('侧面:13', undefined, '12', 0.5, 0.5)], W, H)[0].number, '13');
});

test('tile overlap duplicates are merged and the grid covers the page', () => {
  const m = mergeTileItems([mark('9', 0.5, 0.5), mark('9', 0.505, 0.5), mark('9', 0.7, 0.5)], W, H);
  assert.equal(m.length, 2);
  const g = tileGrid(1399, 2000);
  assert.equal(g.length, 9);
  assert.equal(Math.max(...g.map((t) => t.x + t.w)), 1399);
  assert.equal(Math.max(...g.map((t) => t.y + t.h)), 2000);
});

// Regression against the real trial (raw model items saved from tools/localai-bench) and the references.
function score(decals, truth, W, H) {
  const pairs = [];
  decals.forEach((p, i) => truth.forEach((t, j) => {
    if (p.number === t.number) pairs.push([Math.hypot((p.gx - t.x) * W, (p.gy - t.y) * H), i, j]);
  }));
  pairs.sort((a, b) => a[0] - b[0]);
  const up = new Set(), ut = new Set();
  let matched = 0, count = 0, opp = 0;
  for (const [d, i, j] of pairs) {
    if (up.has(i) || ut.has(j) || d > 0.05 * W) continue;
    up.add(i); ut.add(j); matched++;
    if (decals[i].count === (truth[j].count ?? 1)) count++;
    if ((decals[i].oppositeOf ?? '') === (truth[j].oppositeOf ?? '')) opp++;
  }
  return { matched, count, opp, extra: decals.length - matched };
}

test('real trial: wing zero decal page (107 marks, Bandai 両側 / 反対側は)', () => {
  const { W, H, items } = fx('localai-items-wing16.json');
  const s = score(resolveItems(items, W, H).decals, fx('wing-decal-p16.json').pages[0].decals, W, H);
  assert.ok(s.matched >= 106, JSON.stringify(s));
  assert.ok(s.count >= 105 && s.opp >= 104, JSON.stringify(s));
  assert.ok(s.extra <= 4, JSON.stringify(s));
});

test('real trial: aftermarket decal page (58, Chinese 另一边 / 侧面 text numbers)', () => {
  const { W, H, items } = fx('localai-items-cam11.json');
  const s = score(resolveItems(items, W, H).decals, fx('wing-cam-decal-d2p11.json').pages[0].decals, W, H);
  assert.ok(s.matched >= 57 && s.count >= 56 && s.opp >= 56, JSON.stringify(s));
  assert.ok(s.extra <= 3, JSON.stringify(s));
});
