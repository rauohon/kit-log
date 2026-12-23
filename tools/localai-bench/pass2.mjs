// Second pass: labels whose number was not read get a zoomed crop and a one-question prompt.
// usage: node pass2.mjs <case>
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveItems, scoreDecals } from './lib.mjs';

const SP = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const ROOT = fileURLToPath(new URL('../../server/fixtures/', import.meta.url));
const CASES = { wing16: ['wing-decal-p16.json', 'wing_p016.png', 1399, 2000], cam11: ['wing-cam-decal-d2p11.json', 'cam_p011.png', 1413, 2000] };
const name = process.argv[2] ?? 'cam11';
const [truthFile, img, W, H] = CASES[name];
const raw = JSON.parse(fs.readFileSync(path.join(SP, `out_v3_${name}.json`), 'utf8'));
const { unresolved } = resolveItems(raw.items, W, H);
const todo = unresolved.filter((l) => /另一边|另一邊|侧面|側面|对侧|對側/.test(l.text));
console.log(`${todo.length} labels to re-read`);

// crop: the label sits left or right of its number; take a generous box around the reported point
const cw = Math.round(W * 0.14), ch = Math.round(H * 0.035);
fs.mkdirSync(path.join(SP, 'crops'), { recursive: true });
const spec = todo.map((l, i) => `${path.join(SP, 'crops', `${name}_${i}.png`)} ${Math.round(l.gx * W - cw / 2)} ${Math.round(l.gy * H - ch / 2)} ${cw} ${ch}`);
fs.writeFileSync(path.join(SP, 'crops', `${name}.txt`), spec.join('\n'));
execFileSync('powershell', ['-NoProfile', '-File', path.join(SP, 'crop.ps1'), '-Img', path.join(SP, '..', 'hi', img), '-Spec', path.join(SP, 'crops', `${name}.txt`)]);

const PROMPT = 'This is a zoomed crop of a plastic model manual. It contains a short label such as "另一边:35" or "侧面:13" (meaning: the other side uses decal number N). Read the number written right after the colon of that label. If several labels are visible, use the one closest to the centre of the crop. Answer JSON only: {"number":"35"} or {"number":null} if you cannot read it.';
const added = [];
for (const [i, l] of todo.entries()) {
  const t = Date.now();
  const res = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', body: JSON.stringify({
    model: 'qwen3-vl:32b-instruct', stream: false, keep_alive: '10m',
    format: { type: 'object', properties: { number: { type: ['string', 'null'] } }, required: ['number'] },
    options: { temperature: 0, num_ctx: 4096, num_predict: 32 },
    messages: [{ role: 'user', content: PROMPT, images: [fs.readFileSync(path.join(SP, 'crops', `${name}_${i}.png`)).toString('base64')] }] }) });
  const j = await res.json();
  const n = JSON.parse(j.message.content).number;
  console.log(`  ${l.text} for ${l.for} @${Math.round(l.gx * W)},${Math.round(l.gy * H)} → ${n} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  if (n && /^\d+$/.test(String(n).trim())) added.push({ kind: 'label', text: l.text, number: String(n).trim(), for: l.for, gx: l.gx, gy: l.gy });
}
// replace the number-less pieces by the read labels and resolve again
const items = [...raw.items.filter((it) => !(it.kind === 'label' && todo.some((l) => Math.hypot((l.gx - it.gx) * W, (l.gy - it.gy) * H) < 50 && !(it.number ?? '').trim()))), ...added];
const { decals, unresolved: still } = resolveItems(items, W, H);
const truth = JSON.parse(fs.readFileSync(ROOT + truthFile, 'utf8')).pages[0].decals;
fs.writeFileSync(path.join(SP, `out_v3p2_${name}.json`), JSON.stringify({ items, decals }));
console.log(scoreDecals(decals, truth, W, H), 'still unresolved:', still.map((l) => l.text + l.number).join(' '));
