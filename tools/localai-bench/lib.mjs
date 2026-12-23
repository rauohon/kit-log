// Turn raw "mark" / "label" items (as the model saw them, in page fractions gx, gy) into decals
// with count / opposite_of, using Kitlog's reading rules. Deterministic — the model only reports.

const BOTH = /両側|对侧相同|對側相同|both|same/i;
const CIRCLED_OTHER = /反対側|other side/i; // the other side's number is a circled mark of its own
const OTHER =/另一边|另一邊|侧面|側面|对侧|對側|反対側|other side/i;

// Labels arrive in pieces: "另一边" and "35" as two items, or the number inside the text ("侧面:8").
function normalizeLabels(labels, W, H) {
  const px = (a, b) => Math.hypot((a.gx - b.gx) * W, (a.gy - b.gy) * H);
  const L = labels.map((l) => {
    const text = String(l.text ?? '');
    const inText = /(\d+)/.exec(text);
    return {
      gx: l.gx, gy: l.gy,
      for: l.for != null ? String(l.for).trim() : '',
      number: l.number != null && String(l.number).trim() ? String(l.number).trim() : inText ? inText[1] : '',
      text: text.replace(/[\d:：\s]+/g, ''),
    };
  });
  // join a text-only piece with a number-only piece next to it (same owner)
  const used = new Set();
  const out = [];
  L.forEach((a, i) => {
    if (used.has(i)) return;
    const m = { ...a };
    L.forEach((b, j) => {
      if (j === i || used.has(j) || px(a, b) > 50) return;
      if (b.for && a.for && b.for !== a.for) return;
      if (!m.number && b.number) { m.number = b.number; used.add(j); }
      else if (!m.text && b.text) { m.text = b.text; used.add(j); }
    });
    used.add(i);
    out.push(m);
  });
  // drop exact repeats
  return out.filter((l, i) => !out.slice(0, i).some((o) => o.number === l.number && o.text === l.text && px(o, l) < 25));
}

export function resolveItems(items, W, H) {
  const px = (a, b) => Math.hypot((a.gx - b.gx) * W, (a.gy - b.gy) * H);
  const marks = items.filter((i) => i.kind === 'mark' && i.number).map((m) => ({ number: String(m.number).trim(), gx: m.gx, gy: m.gy, count: 1, opposite_of: '' }));
  const nearestMark = (pt, num, maxPx) => {
    let best = null, bd = Infinity;
    for (const m of marks) {
      if (num != null && m.number !== num) continue;
      const d = px(m, pt);
      if (d < bd && d <= maxPx) [best, bd] = [m, d];
    }
    return best;
  };
  const extra = [];
  const unresolved = [];
  for (const l of normalizeLabels(items.filter((i) => i.kind === 'label'), W, H)) {
    // "C①", "D⑩": a runner letter in front of a circled number is a PART number from an assembly
    // drawing on the same page, not a decal → drop that mark
    if (/^[A-Z]{1,2}\d?$/.test(l.text) && !l.number) {
      const m = (l.for && nearestMark(l, l.for, 80)) || nearestMark(l, null, 60);
      if (m) marks.splice(marks.indexOf(m), 1);
      continue;
    }
    const both = BOTH.test(l.text);
    const other = OTHER.test(l.text);
    if (!both && !other && !l.number) continue; // stray text ("中羽毛", "C")
    // owner: the mark the model says it belongs to, else the nearest one
    let owner = (l.for && nearestMark(l, l.for, 200)) || null;
    // a label's own number printed in a circle (反対側は ⑱) must not be taken as its owner
    if (!owner) {
      const cands = marks.filter((m) => m.number !== l.number || !l.number).sort((a, b) => px(a, l) - px(b, l));
      owner = cands[0] && px(cands[0], l) <= 120 ? cands[0] : null;
    }
    if (!owner) { unresolved.push(l); continue; }
    if (both || (l.number && l.number === owner.number)) { owner.count = 2; continue; }
    if (!l.number) {
      // "反対側は ⑱": the other side's number is its own circled mark right next to the label
      // ("另一边:N" / "侧面:N" always print the number in the label; a missing one was just not read)
      const next = CIRCLED_OTHER.test(l.text) && marks.filter((m) => m !== owner).sort((a, b) => px(a, l) - px(b, l))[0];
      if (next && px(next, l) <= 90 && px(next, l) < px(owner, l) * 1.5 + 30) next.opposite_of = owner.number;
      else unresolved.push(l);
      continue;
    }
    const own = nearestMark(l, l.number, 60);
    if (own && own !== owner) own.opposite_of = owner.number;
    else extra.push({ number: l.number, gx: l.gx, gy: l.gy, count: 1, opposite_of: owner.number });
  }
  const decals = [...marks, ...extra].map((d) => ({ number: d.number, count: d.count, opposite_of: d.opposite_of || undefined, point_2d: [d.gx * 1000, d.gy * 1000] }));
  return { decals, unresolved };
}

export function scoreDecals(pred, truth, W, H) {
  const T = truth.map((d) => ({ ...d, sec: d.section ?? '' }));
  const P = pred.map((d) => ({ number: String(d.number).trim(), count: d.count ?? 1, opp: d.opposite_of ? String(d.opposite_of).trim() : '', x: d.point_2d?.[0] / 1000, y: d.point_2d?.[1] / 1000 }))
    .filter((d) => Number.isFinite(d.x) && Number.isFinite(d.y));
  const pairs = [];
  P.forEach((p, i) => T.forEach((t, j) => {
    if (p.number !== t.number) return;
    pairs.push([Math.hypot((p.x - t.x) * W, (p.y - t.y) * H), i, j]);
  }));
  pairs.sort((a, b) => a[0] - b[0]);
  const usedP = new Set(), usedT = new Set(), dists = [];
  let countOk = 0, oppOk = 0;
  const countBad = [], oppBad = [];
  for (const [d, i, j] of pairs) {
    if (usedP.has(i) || usedT.has(j) || d > 0.05 * W) continue;
    usedP.add(i); usedT.add(j); dists.push(d);
    if (P[i].count === (T[j].count ?? 1)) countOk++; else countBad.push(`${T[j].number}(${P[i].count}≠${T[j].count ?? 1})`);
    if (P[i].opp === (T[j].oppositeOf ?? '')) oppOk++; else oppBad.push(`${T[j].number}(${P[i].opp || '-'}≠${T[j].oppositeOf ?? '-'})`);
  }
  dists.sort((a, b) => a - b);
  return {
    truth: T.length, predicted: P.length, matched: dists.length,
    within20px: dists.filter((d) => d <= 20).length, within40px: dists.filter((d) => d <= 40).length,
    medianPx: dists.length ? Math.round(dists[Math.floor(dists.length / 2)]) : null,
    countAgree: countOk, oppositeAgree: oppOk,
    missed: T.filter((_, j) => !usedT.has(j)).map((t) => t.number).join(' '),
    extra: P.filter((_, i) => !usedP.has(i)).map((p) => p.number).join(' '),
    countBad: countBad.join(' '), oppBad: oppBad.join(' '),
  };
}
