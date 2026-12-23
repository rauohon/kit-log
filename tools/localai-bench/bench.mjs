// Local VLM accuracy check against Kitlog's reference results.
// usage: node bench.mjs <model> [case ...]   cases: wing16 cam11 wing4
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SP = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HI = path.join(SP, '..', 'hi');
const model = process.argv[2] ?? 'qwen3-vl:32b-instruct';
const only = process.argv.slice(3);

const CASES = {
  wing16: { kind: 'decal', img: 'wing_p016.png', truth: 'wing-decal-p16.json' },
  cam11: { kind: 'decal', img: 'cam_p011.png', truth: 'wing-cam-decal-d2p11.json' },
  wing4: { kind: 'parts', img: 'wing_p004.png', truth: 'wing-parts-p4.json' },
};

const DECAL_PROMPT = process.env.DP ? fs.readFileSync(path.join(SP, process.env.DP), 'utf8') : `This image is a decal (marking) placement page from a plastic model kit manual.
Find EVERY decal number: a number inside a small circle or diamond at the end of a leader line, or a number written after a label such as "另一边:" / "侧面:" / "反対側は". Do not skip any; the same number may appear in several places — list each place separately.
For each one give the number as printed and the centre of its circle/diamond (or of the text when there is no border) as "point_2d": [x, y] on a 0-1000 scale of the image width and height.
If the page is divided into lettered sections (A, B, C...) where numbering restarts, add "section".
Answer with JSON only: {"decals":[{"number":"12","point_2d":[491,269]}]}`;

const PARTS_PROMPT = `This image is an assembly page from a Bandai plastic model kit manual.
For every assembly step (step numbers like "01-1", "01-3") list every part label used in that step. A part label is a runner letter followed by a part number in a circle, e.g. H④ → "H4", E③ → "E3". If the runner name has a digit (D1, D2), join with a hyphen: D1① → "D1-1". If the same part is used twice in a step, list it twice. Underlined 6 is 6 (not 9).
Also give the centre of each printed step number box as "point_2d": [x, y] on a 0-1000 scale.
If a step title has "×2", set "repeat": 2.
Answer with JSON only: {"steps":[{"step":"01-1","repeat":1,"point_2d":[81,153],"parts":["H4","E3","H3"]}]}`;

const POINT = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const SCHEMA = {
  items: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: ['mark', 'label'] }, number: { type: 'string' }, text: { type: 'string' }, for: { type: 'string' }, point_2d: POINT }, required: ['kind', 'point_2d'] } } }, required: ['items'] },
  decal: { type: 'object', properties: { decals: { type: 'array', items: { type: 'object', properties: { number: { type: 'string' }, section: { type: 'string' }, point_2d: POINT, count: { type: 'integer' }, opposite_of: { type: 'string' } }, required: ['number', 'point_2d'] } } }, required: ['decals'] },
  parts: { type: 'object', properties: { steps: { type: 'array', items: { type: 'object', properties: { step: { type: 'string' }, repeat: { type: 'integer' }, point_2d: POINT, parts: { type: 'array', items: { type: 'string' } } }, required: ['step', 'point_2d', 'parts'] } } }, required: ['steps'] },
};
async function ask(prompt, imgFile, kind) {
  const image = fs.readFileSync(path.isAbsolute(imgFile) ? imgFile : path.join(HI, imgFile)).toString('base64');
  const t = Date.now();
  const res = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      format: SCHEMA[kind],
      options: { temperature: 0, num_ctx: Number(process.env.NUM_CTX ?? 8192), num_predict: 4096 },
      messages: [{ role: 'user', content: prompt, images: [image] }],
    }),
  });
  // streamed NDJSON: no single long wait for headers (undici gives up after 300s)
  let text = '', last = null, buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const j = JSON.parse(line);
      if (j.error) throw new Error(j.error);
      text += j.message?.content ?? '';
      if (j.done) last = j;
    }
  }
  return { text, secs: (Date.now() - t) / 1000, evalCount: last?.eval_count, promptCount: last?.prompt_eval_count,
    promptSecs: (last?.prompt_eval_duration ?? 0) / 1e9, evalRate: last ? last.eval_count / (last.eval_duration / 1e9) : 0, loadSecs: (last?.load_duration ?? 0) / 1e9 };
}

function scoreDecals(pred, truth, W, H) {
  const T = truth.map((d) => ({ ...d, sec: d.section ?? '' }));
  const P = pred.map((d) => ({ number: String(d.number).trim(), sec: (d.section ?? '').trim(), count: d.count ?? 1, opp: d.opposite_of ? String(d.opposite_of).trim() : '', x: d.point_2d?.[0] / 1000, y: d.point_2d?.[1] / 1000 }))
    .filter((d) => Number.isFinite(d.x) && Number.isFinite(d.y));
  // greedy nearest match, same number; distance in pixels
  const pairs = [];
  P.forEach((p, i) => T.forEach((t, j) => {
    if (p.number !== t.number) return;
    const px = Math.hypot((p.x - t.x) * W, (p.y - t.y) * H);
    pairs.push([px, i, j]);
  }));
  pairs.sort((a, b) => a[0] - b[0]);
  const usedP = new Set(), usedT = new Set(), dists = [];
  let countOk = 0, oppOk = 0;
  for (const [px, i, j] of pairs) {
    if (usedP.has(i) || usedT.has(j) || px > 0.05 * W) continue;
    usedP.add(i); usedT.add(j); dists.push(px);
    if ((P[i].count ?? 1) === (T[j].count ?? 1)) countOk++;
    if (P[i].opp === (T[j].oppositeOf ?? '')) oppOk++;
  }
  dists.sort((a, b) => a - b);
  const within = (lim) => dists.filter((d) => d <= lim).length;
  const missed = T.filter((_, j) => !usedT.has(j)).map((t) => t.number);
  const extra = P.filter((_, i) => !usedP.has(i)).map((p) => p.number);
  return {
    truth: T.length, predicted: P.length, matched: dists.length,
    within20px: within(20), within40px: within(40),
    medianPx: dists.length ? Math.round(dists[Math.floor(dists.length / 2)]) : null,
    countAgree: countOk, oppositeAgree: oppOk, truthCount2: T.filter((t) => t.count === 2).length, truthOpp: T.filter((t) => t.oppositeOf).length,
    missed: missed.join(' '), extra: extra.join(' '),
  };
}

// marks + labels → decals with count / opposite_of (rules from Kitlog's reading rules)
const BOTH = /両側|对侧相同|对侧相同|both|same/i;
function resolveItems(items, W, H) {
  const px = (a, b) => Math.hypot((a.gx - b.gx) * W, (a.gy - b.gy) * H);
  const marks = items.filter((i) => i.kind === 'mark' && i.number).map((m) => ({ number: String(m.number).trim(), gx: m.gx, gy: m.gy, count: 1, opposite_of: '' }));
  const nearestMark = (pt, num, maxPx) => {
    let best = null, bd = Infinity;
    for (const m of marks) { if (num != null && m.number !== num) continue; const d = px(m, pt); if (d < bd && d <= maxPx) [best, bd] = [m, d]; }
    return best;
  };
  const extra = [];
  for (const l of items.filter((i) => i.kind === 'label')) {
    const num = l.number ? String(l.number).trim() : null;
    const owner = (l.for && nearestMark(l, String(l.for).trim(), 200)) || nearestMark(l, null, 120);
    if (!owner) continue;
    if (!num || BOTH.test(l.text ?? '') || num === owner.number) { owner.count = 2; continue; }
    // different number: the other side's decal. If it has its own mark right there (反対側は ⑱), link it; else the label itself is the location
    const own = nearestMark(l, num, 60);
    if (own && own !== owner) own.opposite_of = owner.number;
    else extra.push({ number: num, gx: l.gx, gy: l.gy, count: 1, opposite_of: owner.number });
  }
  return [...marks, ...extra].map((d) => ({ number: d.number, count: d.count, opposite_of: d.opposite_of || undefined, point_2d: [d.gx * 1000, d.gy * 1000] }));
}

function scoreParts(pred, truth) {
  const out = [];
  let tp = 0, fn = 0, fp = 0;
  const predBy = new Map(pred.map((s) => [String(s.step).trim(), s]));
  for (const t of truth) {
    const p = predBy.get(t.step);
    const want = [...t.parts];
    const got = p && Array.isArray(p.parts) ? p.parts.map((x) => String(x).toUpperCase().replace(/\s/g, '')) : [];
    const rest = [...got];
    const miss = [];
    for (const w of want) {
      const k = rest.indexOf(w);
      if (k >= 0) { rest.splice(k, 1); tp++; } else { miss.push(w); fn++; }
    }
    fp += rest.length;
    out.push(`${t.step}: ${p ? '' : 'STEP MISSING '}${miss.length ? 'missed ' + miss.join(',') + ' ' : ''}${rest.length ? 'extra ' + rest.join(',') : ''}`.trim());
  }
  const extraSteps = pred.map((s) => s.step).filter((s) => !truth.some((t) => t.step === s));
  return { steps: `${truth.filter((t) => predBy.has(t.step)).length}/${truth.length}`, partsCorrect: `${tp}/${tp + fn}`, extraParts: fp, extraSteps: extraSteps.join(' '), detail: out };
}

import { createRequire } from 'node:module';
const { imageSize } = createRequire(path.join(ROOT, 'package.json'))('image-size');
function pathToFileUrl(p) { return 'file:///' + p.replace(/\\/g, '/'); }

for (const [name, c] of Object.entries(CASES)) {
  if (only.length && !only.includes(name)) continue;
  const truthJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/fixtures', c.truth), 'utf8'));
  const { width: W, height: H } = imageSize(fs.readFileSync(path.join(HI, c.img)));
  process.stdout.write(`\n== ${name} (${c.kind}, ${W}x${H}) model=${model}\n`);
  if (process.env.TILED && c.kind === 'decal') {
    // tiles listed by tiles.ps1: "file x y w h" (full-image pixels); merge, dropping duplicates from overlaps
    const lines = fs.readFileSync(path.join(SP, process.env.TILEDIR ?? 'tiles', c.img.replace('.png', '.txt')), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    let all = [], secs = 0;
    for (const line of lines) {
      const [f, x, y, w, h] = line.trim().split(' ');
      const r = await ask(DECAL_PROMPT, f, process.env.V3 ? 'items' : 'decal');
      secs += r.secs;
      fs.writeFileSync(path.join(SP, 'raw_' + path.basename(f) + '.txt'), r.text);
      let d; try { const o = JSON.parse(r.text); d = o.decals ?? o.items ?? []; } catch { console.log('BAD JSON tile', f); continue; }
      for (const p of d) all.push({ ...p, gx: (+x + (p.point_2d[0] / 1000) * +w) / W, gy: (+y + (p.point_2d[1] / 1000) * +h) / H });
      console.log(`  tile ${path.basename(f)}: ${d.length} in ${r.secs.toFixed(1)}s`);
    }
    const merged = [];
    for (const p of all) {
      if (merged.some((m) => (m.kind ?? '') === (p.kind ?? '') && m.number === p.number && (m.text ?? '') === (p.text ?? '') && Math.hypot((m.gx - p.gx) * W, (m.gy - p.gy) * H) < 25)) continue;
      merged.push(p);
    }
    if (process.env.V3) {
      const pred3 = resolveItems(merged, W, H);
      fs.writeFileSync(path.join(SP, `out_v3_${name}.json`), JSON.stringify({ items: merged, decals: pred3 }));
      console.log(`tiled total ${secs.toFixed(1)}s`, scoreDecals(pred3, truthJson.pages[0].decals, W, H));
      continue;
    }
    const pred = merged.map((p) => ({ number: p.number, section: p.section, count: p.count, opposite_of: p.opposite_of, point_2d: [p.gx * 1000, p.gy * 1000] }));
    fs.writeFileSync(path.join(SP, `out_tiled_${model.replace(/[:/]/g, '_')}_${name}.json`), JSON.stringify(pred));
    console.log(`tiled total ${secs.toFixed(1)}s`, scoreDecals(pred, truthJson.pages[0].decals, W, H));
    continue;
  }
  let r;
  try {
    r = await ask(c.kind === 'decal' ? DECAL_PROMPT : PARTS_PROMPT, c.img, c.kind);
  } catch (e) {
    console.log('ERROR', e.message);
    continue;
  }
  fs.writeFileSync(path.join(SP, `out_${model.replace(/[:/]/g, '_')}_${name}.json`), r.text);
  console.log(`time ${r.secs.toFixed(1)}s (load ${r.loadSecs.toFixed(1)}s, image+prompt ${r.promptSecs.toFixed(1)}s for ${r.promptCount} tokens, output ${r.evalCount} tokens at ${r.evalRate.toFixed(1)} tok/s)`);
  let data;
  try { data = JSON.parse(r.text); } catch (e) { console.log('BAD JSON', r.text.slice(0, 300)); continue; }
  if (c.kind === 'decal') console.log(scoreDecals(data.decals ?? [], truthJson.pages[0].decals, W, H));
  else {
    const s = scoreParts(data.steps ?? [], truthJson.pages[0].steps);
    console.log({ ...s, detail: undefined });
    for (const l of s.detail) console.log('  ', l);
  }
}
