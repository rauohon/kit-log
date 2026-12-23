// Kitlog's decal reading rules applied in code to what the model reported (docs §06 로컬 AI 시험):
// the model lists "mark"s (circled numbers) and "label"s (other-side / both-sides texts) as seen;
// whether a decal is two sheets or the opposite side's partner is decided here, deterministically.
// Positions are page fractions (gx, gy); W, H = rendered page size in px (distances in px).

const BOTH = /両側|对侧相同|對側相同|both|same/i;
const OTHER = /另一边|另一邊|侧面|側面|对侧|對側|反対側|other side/i;
const CIRCLED_OTHER = /反対側|other side/i; // the other side's number is a circled mark of its own (Bandai)
export const NEEDS_NUMBER = /另一边|另一邊|侧面|側面|对侧|對側/; // these labels always print a number

const dist = (a, b, W, H) => Math.hypot((a.gx - b.gx) * W, (a.gy - b.gy) * H);

// Tiles overlap: the same item comes back from two tiles a few px apart.
export function mergeTileItems(items, W, H, px = 25) {
  const out = [];
  for (const p of items) {
    const same = (m) => m.kind === p.kind && (m.number ?? '') === (p.number ?? '') && (m.text ?? '') === (p.text ?? '') && dist(m, p, W, H) < px;
    if (!out.some(same)) out.push(p);
  }
  return out;
}

// Labels arrive in pieces: "另一边" and "35" as two items, or the number inside the text ("侧面:8").
export function normalizeLabels(labels, W, H) {
  const L = labels.map((l) => {
    const text = String(l.text ?? '');
    const inText = /(\d+)/.exec(text);
    const num = l.number != null && String(l.number).trim() ? String(l.number).trim() : inText ? inText[1] : '';
    return { gx: l.gx, gy: l.gy, for: l.for != null ? String(l.for).trim() : '', number: num, text: text.replace(/[\d:：\s]+/g, '') };
  });
  const used = new Set();
  const out = [];
  L.forEach((a, i) => {
    if (used.has(i)) return;
    const m = { ...a };
    L.forEach((b, j) => {
      if (j === i || used.has(j) || dist(a, b, W, H) > 50) return;
      if (b.for && a.for && b.for !== a.for) return;
      if (!m.number && b.number) {
        m.number = b.number;
        used.add(j);
      } else if (!m.text && b.text) {
        m.text = b.text;
        used.add(j);
      }
    });
    used.add(i);
    out.push(m);
  });
  return out.filter((l, i) => !out.slice(0, i).some((o) => o.number === l.number && o.text === l.text && dist(o, l, W, H) < 25));
}

// → { decals: [{ number, gx, gy, count, oppositeOf }], unresolved: [label] }
export function resolveItems(items, W, H) {
  const marks = items
    .filter((i) => i.kind === 'mark' && String(i.number ?? '').trim())
    .map((m) => ({ number: String(m.number).trim(), gx: m.gx, gy: m.gy, count: 1, oppositeOf: null }));
  const nearestMark = (pt, num, maxPx, except) => {
    let best = null;
    let bd = Infinity;
    for (const m of marks) {
      if (m === except || (num != null && m.number !== num)) continue;
      const d = dist(m, pt, W, H);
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
    if (!both && !other && !l.number) continue; // stray text: titles, colour notes
    let owner = (l.for && nearestMark(l, l.for, 200)) || null;
    if (!owner) {
      // never take the label's own circled number (反対側は ⑱) as its owner
      const cands = marks.filter((m) => !l.number || m.number !== l.number).sort((a, b) => dist(a, l, W, H) - dist(b, l, W, H));
      owner = cands[0] && dist(cands[0], l, W, H) <= 120 ? cands[0] : null;
    }
    if (!owner) {
      unresolved.push(l);
      continue;
    }
    if (both || (l.number && l.number === owner.number)) {
      owner.count = 2;
      continue;
    }
    if (!l.number) {
      // "反対側は ⑱": the other side's number is its own circled mark right next to the label
      const next = CIRCLED_OTHER.test(l.text) ? nearestMark(l, null, 90, owner) : null;
      if (next && dist(next, l, W, H) < dist(owner, l, W, H) * 1.5 + 30) next.oppositeOf = owner.number;
      else unresolved.push(l);
      continue;
    }
    const own = nearestMark(l, l.number, 60, owner);
    if (own) own.oppositeOf = owner.number;
    else extra.push({ number: l.number, gx: l.gx, gy: l.gy, count: 1, oppositeOf: owner.number });
  }
  return { decals: [...marks, ...extra], unresolved };
}

// Overlapping tiles of a W×H page: cols × rows, each tile `overlap` shared with its neighbour.
export function tileGrid(W, H, cols = 3, rows = 3, overlap = 0.2) {
  const tw = Math.round(W / (cols - (cols - 1) * overlap));
  const th = Math.round(H / (rows - (rows - 1) * overlap));
  const tiles = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // the last column/row sits flush with the page edge (rounding must not leave a strip uncovered)
      tiles.push({
        x: c === cols - 1 ? W - tw : Math.round(c * tw * (1 - overlap)),
        y: r === rows - 1 ? H - th : Math.round(r * th * (1 - overlap)),
        w: tw,
        h: th,
      });
    }
  }
  return tiles;
}
