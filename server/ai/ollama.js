// Minimal Ollama chat client for one image + one question with a JSON-schema answer.
// Settings that mattered in the trial (docs §06): num_ctx 8192 (32768 overflowed 32GB VRAM and
// ran ~40x slower), temperature 0, structured output via `format` (free JSON broke now and then).
// Streaming, so a long answer never hits fetch's header timeout.

export class AiUnavailable extends Error {}
// The model answered but not with usable JSON — usually cut off at num_predict because it started
// repeating itself on a dense image. Callers retry smaller or skip that piece; the job goes on.
export class AiBadAnswer extends Error {}

export function ollamaClient({ url, model }) {
  async function status() {
    let tags;
    try {
      const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      tags = await r.json();
    } catch {
      return { ok: false, msg: `Ollama에 연결할 수 없습니다 (${url}). Ollama가 실행 중인지 확인하세요.` };
    }
    const names = (tags.models ?? []).map((m) => m.name);
    if (!names.includes(model)) return { ok: false, msg: `모델 ${model}이(가) 없습니다. 명령 창에서: ollama pull ${model}`, models: names };
    return { ok: true, model };
  }

  // image: Buffer (PNG/JPEG). Returns the parsed JSON answer.
  async function ask(prompt, image, schema, { signal, numPredict = 4096 } = {}) {
    let res;
    try {
      res = await fetch(`${url}/api/chat`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: true,
          keep_alive: '15m',
          format: schema,
          options: { temperature: 0, num_ctx: 8192, num_predict: numPredict },
          messages: [{ role: 'user', content: prompt, images: [Buffer.from(image).toString('base64')] }],
        }),
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new AiUnavailable(`Ollama에 연결할 수 없습니다: ${e.message}`);
    }
    if (!res.ok) throw new AiUnavailable(`Ollama 오류 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    let text = '';
    let doneReason = '';
    let buf = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const j = JSON.parse(line);
        if (j.error) throw new AiUnavailable(`Ollama 오류: ${j.error}`);
        text += j.message?.content ?? '';
        if (j.done) doneReason = j.done_reason ?? '';
      }
    }
    try {
      return JSON.parse(text);
    } catch {
      const cut = doneReason === 'length';
      throw Object.assign(new AiBadAnswer(cut ? `AI 답이 너무 길어 잘렸습니다 (${text.length}자)` : `AI 답이 JSON이 아닙니다: ${text.slice(0, 120)}`), { truncated: cut });
    }
  }

  return { status, ask, model };
}
