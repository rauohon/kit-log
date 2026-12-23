// time a single image call: node one.mjs <image> [num_ctx]
import fs from 'node:fs';
const [, , img, ctx = '8192'] = process.argv;
const t = Date.now();
const res = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', body: JSON.stringify({
  model: 'qwen3-vl:32b-instruct', stream: false, format: 'json', keep_alive: '10m',
  options: { temperature: 0, num_ctx: Number(ctx), num_predict: 64 },
  messages: [{ role: 'user', content: 'Reply {"ok":true}. Image test ' + Date.now(), images: [fs.readFileSync(img).toString('base64')] }] }) });
const j = await res.json();
console.log(`ctx ${ctx}: total ${((Date.now() - t) / 1000).toFixed(1)}s, load ${(j.load_duration / 1e9).toFixed(1)}s, prompt ${j.prompt_eval_count} tok in ${(j.prompt_eval_duration / 1e9).toFixed(1)}s`);
