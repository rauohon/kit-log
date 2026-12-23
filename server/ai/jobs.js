// Background queue for "로컬 AI 분석": one kit at a time, in order, persisted in ai_job so that a
// restart (PC reboot, start.bat closed) just picks the queue up again. Meant to run unattended
// while the PC is on — speed does not matter, the GPU is used one request at a time.
import { nowIso } from '../db.js';
import { analyzeKit, DEFAULT_OPTIONS } from './pipeline.js';
import { ollamaClient } from './ollama.js';
import { claudeClient } from './claude.js';

const STAGE_LABEL = { classify: '쪽 종류 판단', parts: '부품 읽기', locate: '부품 위치', decals: '데칼 읽기' };

export function createJobRunner(ctx) {
  // ctx: { db, config } (config replaced when settings change); ai/pipeline injectable for tests
  const db = ctx.db;
  // aiProvider 'claude' = the user's own API key (distribution plan §A); default stays the local Ollama.
  const makeAi = ctx.makeAi ?? (() => {
    const c = ctx.config;
    if (c.aiProvider === 'claude') return claudeClient({ apiKey: c.anthropicApiKey || process.env.ANTHROPIC_API_KEY, model: c.claudeModel, effort: c.claudeEffort });
    return ollamaClient({ url: c.ollamaUrl, model: c.ollamaModel });
  });
  const analyze = ctx.analyze ?? analyzeKit;
  let current = null; // { id, controller }
  let wake = null;
  let stopped = false;

  // a job that was running when the server stopped starts over
  db.prepare("UPDATE ai_job SET status = 'queued', message = '서버 재시작 — 다시 시작합니다' WHERE status = 'running'").run();

  const row = (id) => db.prepare('SELECT * FROM ai_job WHERE id = ?').get(id);
  const appendLog = db.prepare("UPDATE ai_job SET log = log || ? WHERE id = ?");
  const setProgress = db.prepare('UPDATE ai_job SET stage = ?, done = ?, total = ?, message = ? WHERE id = ?');

  function enqueue(kitId, options = {}) {
    const active = db.prepare("SELECT id FROM ai_job WHERE kit_id = ? AND status IN ('queued','running')").get(kitId);
    if (active) return { id: active.id, already: true };
    if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(kitId)) throw Object.assign(new Error('키트가 없습니다'), { status: 404 });
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const id = Number(db.prepare("INSERT INTO ai_job (kit_id, status, options, created_at, message) VALUES (?, 'queued', ?, ?, '대기 중')").run(kitId, JSON.stringify(opts), nowIso()).lastInsertRowid);
    wake?.();
    return { id, already: false };
  }

  function cancel(id) {
    const j = row(id);
    if (!j) throw Object.assign(new Error('작업이 없습니다'), { status: 404 });
    if (j.status === 'queued') db.prepare("UPDATE ai_job SET status = 'cancelled', finished_at = ?, message = '취소됨' WHERE id = ?").run(nowIso(), id);
    else if (j.status === 'running' && current?.id === id) current.controller.abort();
    return row(id);
  }

  function list({ kitId } = {}) {
    const where = kitId ? 'WHERE j.kit_id = ?' : "WHERE j.status IN ('queued','running') OR j.id IN (SELECT id FROM ai_job ORDER BY id DESC LIMIT 30)";
    return db.prepare(
      `SELECT j.id, j.kit_id, k.name AS kit_name, j.status, j.options, j.stage, j.done, j.total, j.message, j.log, j.result, j.created_at, j.started_at, j.finished_at
       FROM ai_job j JOIN kit k ON k.id = j.kit_id ${where} ORDER BY j.id DESC`,
    ).all(...(kitId ? [kitId] : [])).map((j) => ({ ...j, options: JSON.parse(j.options), result: j.result ? JSON.parse(j.result) : null }));
  }

  async function runOne(job) {
    const controller = new AbortController();
    current = { id: job.id, controller };
    db.prepare("UPDATE ai_job SET status = 'running', started_at = ?, log = '', done = 0, total = 0, message = '시작' WHERE id = ?").run(nowIso(), job.id);
    const log = (line) => appendLog.run(`[${new Date().toLocaleTimeString('ko-KR', { hour12: false })}] ${line}\n`, job.id);
    let ai;
    try {
      ai = makeAi();
      const st = await ai.status?.();
      if (st && !st.ok) throw new Error(st.msg);
      const result = await analyze(
        {
          db,
          root: ctx.config.manualRoot,
          ai,
          signal: controller.signal,
          progress: (stage, done, total, text) => setProgress.run(stage, done, total, `${STAGE_LABEL[stage] ?? stage} · ${text}`, job.id),
          log,
        },
        job.kit_id,
        JSON.parse(job.options),
      );
      db.prepare("UPDATE ai_job SET status = 'done', finished_at = ?, result = ?, message = ? WHERE id = ?")
        .run(nowIso(), JSON.stringify(result), result.warnings.length ? `끝 · 확인할 점 ${result.warnings.length}개` : '끝', job.id);
    } catch (e) {
      const cancelled = e.name === 'AbortError';
      log(cancelled ? '취소됨' : `실패: ${e.message}`);
      db.prepare('UPDATE ai_job SET status = ?, finished_at = ?, message = ? WHERE id = ?')
        .run(cancelled ? 'cancelled' : 'failed', nowIso(), cancelled ? '취소됨' : e.message, job.id);
    } finally {
      const u = ai?.usage?.();
      if (u?.requests) log(`API 사용 (${u.model}): 요청 ${u.requests}회 · 입력 ${u.input.toLocaleString()} · 출력 ${u.output.toLocaleString()} 토큰${u.usd == null ? '' : ` · 약 ${u.usd.toFixed(2)}`}`);
      current = null;
    }
  }

  async function loop() {
    while (!stopped) {
      const job = db.prepare("SELECT * FROM ai_job WHERE status = 'queued' ORDER BY id LIMIT 1").get();
      if (!job) {
        await new Promise((r) => (wake = r));
        wake = null;
        continue;
      }
      await runOne(job);
    }
  }

  function start() {
    loop().catch((e) => console.error('AI job loop stopped:', e));
  }
  function stop() {
    stopped = true;
    current?.controller.abort();
    wake?.();
  }
  // resolves when nothing is queued or running (tests)
  async function idle() {
    for (;;) {
      const busy = db.prepare("SELECT COUNT(*) AS n FROM ai_job WHERE status IN ('queued','running')").get().n;
      if (!busy && !current) return;
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // available: worth showing in the UI — set up, running (even without the model), or used before
  async function status() {
    const provider = ctx.config?.aiProvider ?? 'ollama';
    const st = await makeAi().status();
    const available = !!(st.ok || st.models || provider !== 'ollama' || db.prepare('SELECT 1 FROM ai_job LIMIT 1').get());
    return { ...st, provider, available };
  }

  return { enqueue, cancel, list, start, stop, idle, status };
}
