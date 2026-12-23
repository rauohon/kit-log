// Re-resolve saved raw items (out_v3_<case>.json) without calling the model.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveItems, scoreDecals } from './lib.mjs';
const ROOT = fileURLToPath(new URL('../../server/fixtures/', import.meta.url));
const CASES = { wing16: ['wing-decal-p16.json', 1399, 2000], cam11: ['wing-cam-decal-d2p11.json', 1413, 2000] };
for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES)) {
  const [truthFile, W, H] = CASES[name];
  const raw = JSON.parse(fs.readFileSync(new URL(`./out_v3_${name}.json`, import.meta.url), 'utf8'));
  const { decals, unresolved } = resolveItems(raw.items, W, H);
  const truth = JSON.parse(fs.readFileSync(ROOT + truthFile, 'utf8')).pages[0].decals;
  console.log(`== ${name}`, scoreDecals(decals, truth, W, H), 'unresolved labels:', unresolved.map((l) => `${l.text}${l.number}`).join(' '));
}
