// Trial (2026-11-20): can the local model place every part label (A13, D1③) on an assembly page?
// Reads the real DB read-only for page files and the current step parts (used as reference for the
// label set — positions are judged by eye on the overlay PNG).
//   node tools/localai-bench/partpos.mjs <outDir> <kitId> <doc>:<page> [...]   MODE=whole|tiles|both
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import { loadConfig } from '../../server/config.js';
import { renderPage, crop, toPng, closePdf } from '../../server/render.js';
import { ollamaClient } from '../../server/ai/ollama.js';
import { tileGrid } from '../../server/ai/resolve.js';
import { parsePart } from '../../server/parsejson.js';

const [outDir, kitId, ...specs] = process.argv.slice(2);
const MODE = process.env.MODE ?? 'both';
fs.mkdirSync(outDir, { recursive: true });
const config = loadConfig();
const db = new DatabaseSync(path.join(config.dataDirAbs, 'kitlog.db'), { readOnly: true });
const ai = ollamaClient({ url: config.ollamaUrl, model: config.ollamaModel });

const POINT = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const SCHEMA = {
  type: 'object',
  properties: { labels: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, point_2d: POINT }, required: ['label', 'point_2d'] } } },
  required: ['labels'],
};
const PROMPT = (part) => `This image is ${part ? 'part of ' : ''}an assembly page from a plastic model kit manual.
Report every PART LABEL printed in it. A part label is a runner letter (or letters with a digit, like D1, SB) followed by a part number in a small circle or box, usually at the end of a leader line pointing at the part: H④ → "H4", E③ → "E3", D1① → "D1-1" (runner name with a digit: join with a hyphen). An underlined 6 is 6 (not 9).
Every printed label is its own item, even if the same label appears again.
Do NOT report: step numbers ("01-3"), sub-assembly references (a step number in a box), decal / sticker numbers, runner names on whole-runner pictures, page numbers.
For each label give "point_2d": [x, y], the centre of the circled part number, on a 0-1000 scale of this image's width and height. ${part ? 'Include labels near the edges.' : ''}
Answer JSON only: {"labels":[{"label":"H4","point_2d":[412,530]},{"label":"D1-1","point_2d":[300,610]}]}`;

const norm = (s) => String(s).trim().toUpperCase().replace(/\s+/g, '');
function merge(items, W, H) {
  // same label within 25px (tile overlap) = one item
  const out = [];
  for (const it of items) {
    const dup = out.find((o) => o.label === it.label && Math.hypot((o.gx - it.gx) * W, (o.gy - it.gy) * H) < 25);
    if (!dup) out.push(it);
  }
  return out;
}

const pageRow = db.prepare(
  `SELECT p.id, p.file_page, d.kind, f.rel_path FROM page p JOIN document d ON d.id = p.document_id JOIN source_file f ON f.id = p.source_file_id
   WHERE d.kit_id = ? AND d.seq = ? AND p.page_no = ?`,
);
const refParts = db.prepare(
  `SELECT r.name AS runner, sp.part_no, sp.qty, s.step_no FROM step_part sp JOIN assembly_step s ON s.id = sp.step_id JOIN runner r ON r.id = sp.runner_id WHERE s.page_id = ?`,
);
const label = (runner, no) => (/\d/.test(runner) ? `${runner}-${no}` : `${runner}${no}`);

function score(found, ref) {
  // multiset comparison of labels
  const want = new Map();
  for (const l of ref) want.set(l, (want.get(l) ?? 0) + 1);
  const got = new Map();
  for (const f of found) got.set(f.label, (got.get(f.label) ?? 0) + 1);
  let hit = 0;
  const missing = [];
  const extra = [];
  for (const [l, n] of want) {
    const g = got.get(l) ?? 0;
    hit += Math.min(n, g);
    if (g < n) missing.push(`${l}${n - g > 1 ? '×' + (n - g) : ''}`);
  }
  for (const [l, g] of got) if (g > (want.get(l) ?? 0)) extra.push(`${l}${g - (want.get(l) ?? 0) > 1 ? '×' + (g - (want.get(l) ?? 0)) : ''}`);
  return { ref: ref.length, found: found.length, hit, missing, extra };
}

async function overlay(canvas, found, file) {
  const c = createCanvas(canvas.width, canvas.height);
  const g = c.getContext('2d');
  g.drawImage(canvas, 0, 0);
  g.lineWidth = 3;
  g.font = 'bold 22px sans-serif';
  for (const f of found) {
    const x = f.gx * canvas.width;
    const y = f.gy * canvas.height;
    g.strokeStyle = f.ok ? '#0a0' : '#e00';
    g.beginPath();
    g.arc(x, y, 16, 0, Math.PI * 2);
    g.stroke();
    g.fillStyle = f.ok ? '#060' : '#c00';
    g.fillText(f.label, x + 18, y - 10);
  }
  fs.writeFileSync(file, await c.encode('png'));
}

const t0all = Date.now();
for (const spec of specs) {
  const [doc, pg] = spec.split(':').map(Number);
  const row = pageRow.get(Number(kitId), doc, pg);
  const abs = path.join(config.manualRoot, row.rel_path);
  const ref = [];
  for (const r of refParts.all(row.id)) for (let i = 0; i < r.qty; i++) ref.push(label(r.runner, r.part_no));
  const modes = MODE === 'both' ? ['whole', 'tiles'] : [MODE];
  for (const mode of modes) {
    const t0 = Date.now();
    let canvas;
    let found = [];
    if (mode === 'locate') {
      // we already know which parts the page's steps use: ask only where they are printed.
      // enum-constrained labels + an answer bounded by the list → no runaway enumeration
      canvas = await renderPage(abs, row.kind, row.file_page, 2400);
      const uniq = [...new Set(ref)];
      const schema = { type: 'object', properties: { labels: { type: 'array', maxItems: uniq.length * 3, items: { type: 'object', properties: { label: { type: 'string', enum: uniq }, point_2d: POINT }, required: ['label', 'point_2d'] } } }, required: ['labels'] };
      const prompt = `This image is an assembly page from a plastic model kit manual. Part labels are printed as a runner letter (or letters with a digit, like D1) followed by a part number in a small circle or box: H④ is "H4", D1① is "D1-1". An underlined 6 is 6.
Find where each of these part labels is printed on the page: ${uniq.join(', ')}.
A label may be printed more than once (e.g. again in a detail inset): report each printed occurrence. Do not report labels from the "Parts to be used" runner list. Skip a label you cannot find.
For each occurrence give "point_2d": [x, y], the centre of the circled part number, on a 0-1000 scale of the image width and height.
Answer JSON only: {"labels":[{"label":"${uniq[0]}","point_2d":[412,530]}]}`;
      const ans = await ai.ask(prompt, await toPng(canvas), schema, { numPredict: 40 * uniq.length * 3 + 200 });
      found = (ans.labels ?? []).map((l) => ({ label: norm(l.label), gx: l.point_2d[0] / 1000, gy: l.point_2d[1] / 1000 }));
      found = merge(found, canvas.width, canvas.height);
    } else if (mode === 'quad') {
      canvas = await renderPage(abs, row.kind, row.file_page, 2400);
      const W = canvas.width, H = canvas.height;
      const quads = (t) => {
        const hw = Math.round(t.w * 0.58), hh = Math.round(t.h * 0.58);
        return [[0, 0], [t.w - hw, 0], [0, t.h - hh], [t.w - hw, t.h - hh]].map(([dx, dy]) => ({ x: t.x + dx, y: t.y + dy, w: hw, h: hh }));
      };
      const read = async (t, depth) => {
        try {
          const scale = Math.min(2, 1400 / Math.max(t.w, t.h));
          const ans = await ai.ask(PROMPT(true), await toPng(crop(canvas, t.x, t.y, t.w, t.h, scale).canvas), SCHEMA, { numPredict: 3000 });
          for (const l of ans.labels ?? []) found.push({ label: norm(l.label), gx: (t.x + (l.point_2d[0] / 1000) * t.w) / W, gy: (t.y + (l.point_2d[1] / 1000) * t.h) / H });
        } catch (e) {
          console.log('  cut off at depth', depth);
          if (depth < 1) for (const q of quads(t)) await read(q, depth + 1);
        }
      };
      for (const q of quads({ x: 0, y: 0, w: W, h: H })) await read(q, 0);
      found = merge(found, W, H);
    } else if (mode === 'whole') {
      canvas = await renderPage(abs, row.kind, row.file_page, 2400);
      try {
        const ans = await ai.ask(PROMPT(false), await toPng(canvas), SCHEMA, { numPredict: 6000 });
        found = (ans.labels ?? []).map((l) => ({ label: norm(l.label), gx: l.point_2d[0] / 1000, gy: l.point_2d[1] / 1000 }));
      } catch (e) {
        // looped → top / bottom halves (overlapping)
        console.log('  whole page cut off → halves');
        const W = canvas.width, H = canvas.height;
        for (const t of [{ x: 0, y: 0, w: W, h: Math.round(H * 0.55) }, { x: 0, y: Math.round(H * 0.45), w: W, h: H - Math.round(H * 0.45) }]) {
          const ans = await ai.ask(PROMPT(true), await toPng(crop(canvas, t.x, t.y, t.w, t.h, 1).canvas), SCHEMA, { numPredict: 6000 }).catch(() => ({ labels: [] }));
          for (const l of ans.labels ?? []) found.push({ label: norm(l.label), gx: (t.x + (l.point_2d[0] / 1000) * t.w) / W, gy: (t.y + (l.point_2d[1] / 1000) * t.h) / H });
        }
        found = merge(found, W, H);
      }
    } else {
      canvas = await renderPage(abs, row.kind, row.file_page, 2000);
      const W = canvas.width;
      const H = canvas.height;
      for (const t of tileGrid(W, H)) {
        const ans = await ai.ask(PROMPT(true), await toPng(crop(canvas, t.x, t.y, t.w, t.h, 2).canvas), SCHEMA, { numPredict: 4096 });
        for (const l of ans.labels ?? []) found.push({ label: norm(l.label), gx: (t.x + (l.point_2d[0] / 1000) * t.w) / W, gy: (t.y + (l.point_2d[1] / 1000) * t.h) / H });
      }
      found = merge(found, W, H);
    }
    found = found.filter((f) => parsePart(f.label));
    const refSet = new Set(ref);
    for (const f of found) f.ok = refSet.has(f.label);
    const s = score(found, ref);
    const secs = Math.round((Date.now() - t0) / 1000);
    console.log(`${spec} ${mode}: ${secs}s  ref ${s.ref}  found ${s.found}  hit ${s.hit}  missing [${s.missing.join(' ')}]  extra [${s.extra.join(' ')}]`);
    fs.writeFileSync(path.join(outDir, `d${doc}p${pg}_${mode}.json`), JSON.stringify({ ref, found, score: s, secs }, null, 1));
    await overlay(canvas, found, path.join(outDir, `d${doc}p${pg}_${mode}.png`));
  }
}
await closePdf();
console.log(`total ${Math.round((Date.now() - t0all) / 1000)}s`);
