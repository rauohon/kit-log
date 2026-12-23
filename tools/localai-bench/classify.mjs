// Page kind classification over whole manuals (small images). usage: node classify.mjs
import fs from 'node:fs';
import path from 'node:path';
const SP = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const R = path.join(SP, '..', 'r');
const TRUTH = {
  wing: ['other', 'other', 'parts_list', ...Array(12).fill('assembly'), 'decal'],
  cam: [...Array(10).fill('assembly'), 'assembly+decal'],
};
const PROMPT = `This is one page of a plastic model kit instruction manual. Which kinds of content does it contain? Choose all that apply:
- "assembly": numbered assembly steps (step numbers like "01-3", "05-2") showing parts with runner letter + number (e.g. A13, H4) being put together.
- "decal": a decal / sticker / marking placement guide: the finished model with many small numbered circles or diamonds pointing at spots (also titles like "Marking Locations", "水贴示意图", "マーキングシール", "Decal").
- "parts_list": pictures of the whole runners (sprue frames) labelled A, B, C...
- "other": cover, cautions, basic instructions, painting guide only, advertising.
Answer JSON only: {"kinds":["assembly"],"reason":"short"}`;
const SCHEMA = { type: 'object', properties: { kinds: { type: 'array', items: { type: 'string', enum: ['assembly', 'decal', 'parts_list', 'other'] } }, reason: { type: 'string' } }, required: ['kinds'] };
let ok = 0, n = 0;
for (const [prefix, truth] of Object.entries(TRUTH)) {
  for (const [i, want] of truth.entries()) {
    const f = path.join(R, `${prefix}_p${String(i + 1).padStart(3, '0')}.png`);
    const t = Date.now();
    const res = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', body: JSON.stringify({
      model: 'qwen3-vl:32b-instruct', stream: false, keep_alive: '10m', format: SCHEMA,
      options: { temperature: 0, num_ctx: 8192, num_predict: 200 },
      messages: [{ role: 'user', content: PROMPT, images: [fs.readFileSync(f).toString('base64')] }] }) });
    const j = await res.json();
    const o = JSON.parse(j.message.content);
    const got = [...new Set(o.kinds)].filter((k) => k !== 'other' || o.kinds.length === 1).sort().join('+') || 'other';
    const hit = got === want.split('+').sort().join('+');
    ok += hit; n++;
    console.log(`${hit ? 'OK ' : 'XX '} ${prefix} p${i + 1}: ${got.padEnd(16)} want ${want.padEnd(16)} ${((Date.now() - t) / 1000).toFixed(1)}s  ${o.reason ?? ''}`.slice(0, 200));
  }
}
console.log(`${ok}/${n} correct`);
