// Claude API client with the same shape as ollamaClient ({ status, ask, model }), so the local-AI
// pipeline runs unchanged on the user's own API key (distribution plan: docs/kitlog_service_plan.html §A).
// The manual page goes to Anthropic only when the user has put in a key and chosen this provider.
//
// - Structured output (output_config.format = JSON schema) like Ollama's `format`; the schemas in
//   prompts.js are written for Ollama, so `toApiSchema` adds additionalProperties:false and drops the
//   array/number constraints the API does not take.
// - Images: the pipeline sends PNG. A colour page at 2400px can pass the API's per-image size limit,
//   so big PNGs are re-encoded as JPEG 90 (same choice as the manual export, exporter.js).
// - usage() adds up tokens so a run can report its cost (D0: measure cost per kit, do not guess).
import Anthropic from '@anthropic-ai/sdk';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { AiUnavailable, AiBadAnswer } from './ollama.js';

// $ per 1M tokens (input, output), Anthropic API list prices as of 2026-11-03. Only for the
// run summary — the API bill is what counts.
const PRICE = {
  'claude-opus-5-6': [4, 20],
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-6': [2, 10],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
};
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024; // raw bytes; base64 adds a third

export function toApiSchema(s) {
  if (Array.isArray(s)) return s.map(toApiSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (['minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength', 'multipleOf'].includes(k)) continue;
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, toApiSchema(ps)])) : toApiSchema(v);
  }
  if (Array.isArray(out.type)) { // ['string','null'] → anyOf
    const { type, ...rest } = out;
    return { anyOf: type.map((t) => ({ ...rest, type: t })) };
  }
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

async function imageBlock(image) {
  let buf = Buffer.from(image);
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  let mediaType = isPng ? 'image/png' : 'image/jpeg';
  if (buf.length > MAX_IMAGE_BYTES) {
    const img = await loadImage(buf);
    const c = createCanvas(img.width, img.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, img.width, img.height);
    ctx.drawImage(img, 0, 0);
    buf = await c.encode('jpeg', 90);
    mediaType = 'image/jpeg';
  }
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') } };
}

export function claudeClient({ apiKey, model = DEFAULT_CLAUDE_MODEL, effort = 'low' }) {
  const client = new Anthropic({ apiKey, maxRetries: 4 });
  const totals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  async function status() {
    if (!apiKey) return { ok: false, msg: 'Claude API 키가 없습니다. 설정에서 API 키를 넣으세요.' };
    try {
      await client.models.retrieve(model); // checks key + model, costs no tokens
      return { ok: true, model };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) return { ok: false, msg: 'Claude API 키가 맞지 않습니다.' };
      if (e instanceof Anthropic.NotFoundError) return { ok: false, msg: `모델 ${model}을(를) 쓸 수 없습니다.` };
      if (e instanceof Anthropic.APIError) return { ok: false, msg: `Claude API 오류 ${e.status ?? ''}: ${e.message}` };
      return { ok: false, msg: `Claude API에 연결할 수 없습니다: ${e.message}` };
    }
  }

  // Same contract as ollamaClient.ask: returns the parsed JSON, throws AiBadAnswer when the answer
  // is unusable (cut off / refused) so the pipeline retries smaller or skips that piece.
  async function ask(prompt, image, schema, { signal } = {}) {
    let msg;
    try {
      const stream = client.beta.messages.stream(
        {
          model,
          max_tokens: 32000, // thinking shares this budget; streaming keeps a long answer clear of timeouts
          output_config: { effort, format: { type: 'json_schema', schema: toApiSchema(schema) } },
          // a refused request is re-run on another model inside the same call (see note below)
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          messages: [{ role: 'user', content: [await imageBlock(image), { type: 'text', text: prompt }] }],
        },
        { signal },
      );
      msg = await stream.finalMessage();
    } catch (e) {
      if (e.name === 'AbortError' || signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (e instanceof Anthropic.AuthenticationError) throw new AiUnavailable('Claude API 키가 맞지 않습니다.');
      if (e instanceof Anthropic.PermissionDeniedError) throw new AiUnavailable(`Claude API 권한 오류: ${e.message}`);
      if (e instanceof Anthropic.RateLimitError) throw new AiUnavailable('Claude API 사용 한도에 걸렸습니다. 잠시 뒤 다시 시도하세요.');
      if (e instanceof Anthropic.BadRequestError) throw new AiBadAnswer(`Claude API 요청 오류: ${e.message}`);
      if (e instanceof Anthropic.APIError) throw new AiUnavailable(`Claude API 오류 ${e.status ?? ''}: ${e.message}`);
      throw new AiUnavailable(`Claude API에 연결할 수 없습니다: ${e.message}`);
    }
    const u = msg.usage ?? {};
    totals.requests++;
    totals.input += u.input_tokens ?? 0;
    totals.output += u.output_tokens ?? 0;
    totals.cacheRead += u.cache_read_input_tokens ?? 0;
    totals.cacheWrite += u.cache_creation_input_tokens ?? 0;

    if (msg.stop_reason === 'refusal') throw new AiBadAnswer('Claude가 이 이미지에 답하지 않았습니다');
    if (msg.stop_reason === 'schema_enforcement_failed') throw new AiBadAnswer('AI 답이 정해진 형식에 맞지 않습니다'); // 5.6 models
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    try {
      return JSON.parse(text);
    } catch {
      const cut = msg.stop_reason === 'max_tokens';
      throw Object.assign(new AiBadAnswer(cut ? `AI 답이 너무 길어 잘렸습니다 (${text.length}자)` : `AI 답이 JSON이 아닙니다: ${text.slice(0, 120)}`), { truncated: cut });
    }
  }

  function usage() {
    const [pi, po] = PRICE[model] ?? [null, null];
    const usd = pi == null ? null : ((totals.input + totals.cacheWrite * 1.25 + totals.cacheRead * 0.1) * pi + totals.output * po) / 1e6;
    return { model, ...totals, usd };
  }

  return { status, ask, usage, model, provider: 'claude' };
}
