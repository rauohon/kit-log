// "로컬 AI 분석" for one kit, entirely on the server:
//   1. page kinds (decal / assembly / …) → page roles, for pages nobody tagged yet
//   2. assembly pages → steps + parts (+ step label position) → importParts
//   3. assembly pages with steps → where each step part is printed (part_spot)
//   4. decal pages → 3×3 zoomed tiles → raw marks/labels → second look at unread label numbers
//      → reading rules in code (resolve.js) → importDecals
// Results go through the same validation and import as a pasted AI answer, so they land as
// "결과 등록" and still need the person's review. Nothing here ever deletes a page's progress:
// the imports carry completion over (decals by position, steps by step number).
import fs from 'node:fs';
import { getKit } from '../kits.js';
import { importParts, pageStepLabels, savePartSpots } from '../parts.js';
import { importDecals } from '../decals.js';
import { parsePart } from '../parsejson.js';
import { resolveInRoot, relocateMissing } from '../files.js';
import { renderPage, crop, toPng, closePdf } from '../render.js';
import { CLASSIFY, PARTS, DECAL_ITEMS, LABEL_NUMBER, partLocate } from './prompts.js';
import { AiBadAnswer } from './ollama.js';
import { mergeTileItems, normalizeLabels, resolveItems, tileGrid, NEEDS_NUMBER } from './resolve.js';

export const DEFAULT_OPTIONS = { classify: true, parts: true, locate: true, decals: true, skipExisting: true };
const SIZE = { classify: 1000, parts: 2400, locate: 2400, decals: 2000 }; // long edge in px (docs §06)
const r4 = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;

// Panels with no printed step number (the model answers "+") continue the last numbered step before them,
// on the same page or an earlier one: "13-3 이어서", then "13-3 이어서 2"… Names stay unique in the document
// so completion (keyed by document + step) never mixes. Some manuals run one step over several pages and
// print no number on the follow-on pages (천막, 2026-11-27).
// known: [{ doc, pageNo, step }] steps already placed, in page order; steps: this page's raw step strings.
export const CONT = '이어서';
const contBase = (step) => step.replace(/ ?이어서( \d+)?$/, '');
export const isContinuation = (raw) => /^\s*\+?\s*$/.test(String(raw ?? ''));

// One page's steps after reading: [{ raw, repeat, parts, point }] in page order. A number already used earlier
// in the document (`used`, or earlier on this page) is the step box printed again where the step goes on, so it
// counts as a continuation too. All continuation panels of the page become ONE step at the place of the first:
// parts multiplied by their panel's ×N (so runner counts stay right), repeat 1, and no position — there is no
// printed number to ring, and the model's point for such a panel lands on the side-strip chapter marks
// (천막 p72, 2026-11-27). A continuation with no parts is dropped.
export function mergeContinuations(entries, used = new Set()) {
  const seen = new Set(used);
  const out = [];
  let cont = null;
  for (const e of entries) {
    const no = isContinuation(e.raw) ? '' : String(e.raw).trim();
    if (no && !seen.has(no)) {
      seen.add(no);
      out.push({ ...e, raw: no });
      cont = null; // panels after this step continue it, not the one before
      continue;
    }
    if (!e.parts.length) continue;
    const parts = e.parts.flatMap((p) => Array(e.repeat ?? 1).fill(p));
    if (cont) cont.parts.push(...parts);
    else out.push((cont = { raw: '+', repeat: 1, parts, point: null }));
  }
  return out;
}

// The model keeps making step numbers out of the big 01-04 chapter marks on a side strip, even when told not
// to. Those come out zero-padded ("01-1", "02"), while such manuals write their real single-digit sections
// without the zero ("4-1", "7-2"). A manual never mixes the two styles, so in a document with 5 or more
// unpadded single-digit steps the zero-padded ones are made up and become "+" (continuations). The made-up
// ones can outnumber the real ones (천막: 198 to 38), so this counts, not compares. Bandai and Kotobukiya
// pad their real numbers ("01-1") and have no unpadded single digits: left alone.
// steps: every raw step string of the document (this run + steps saved on pages not re-read).
export function madeUpStepFilter(steps) {
  const plainSingle = steps.filter((s) => /^[1-9](-|$)/.test(String(s ?? '').trim())).length;
  if (plainSingle < 5) return (s) => s;
  return (s) => (/^0\d/.test(String(s ?? '').trim()) ? '+' : s);
}
export function nameContinuations(known, doc, pageNo, steps) {
  const used = new Set(known.filter((k) => k.doc === doc).map((k) => k.step));
  const before = known.filter((k) => k.doc === doc && k.pageNo < pageNo);
  let base = before.length ? contBase(before[before.length - 1].step) : '';
  return steps.map((raw) => {
    if (!isContinuation(raw)) {
      const no = String(raw).trim();
      base = contBase(no);
      if (!used.has(no)) {
        used.add(no);
        return no;
      }
      // the number was already used earlier in the document: the step box is printed again where the
      // step goes on (천막 p70 "13-1" after p69) → a continuation of that step
    }
    const stem = base ? `${base} ${CONT}` : CONT;
    let name = stem;
    for (let n = 2; used.has(name); n++) name = `${stem} ${n}`;
    used.add(name);
    return name;
  });
}

// ctx: { db, root, ai: { ask }, signal, progress(stage, done, total, text), log(line) }
export async function analyzeKit(ctx, kitId, options = {}) {
  const opt = { ...DEFAULT_OPTIONS, ...options };
  const { db, ai, signal } = ctx;
  const progress = ctx.progress ?? (() => {});
  const log = ctx.log ?? (() => {});
  const check = () => {
    if (signal?.aborted) throw Object.assign(new Error('취소됨'), { name: 'AbortError' });
  };
  let kit = getKit(db, kitId);
  if (!kit) throw new Error('키트가 없습니다');
  const result = { classified: 0, roles: {}, parts: null, located: null, decals: null, skipped: [], warnings: [] };
  const warn = (msg) => {
    result.warnings.push(msg);
    log(`주의: ${msg}`);
  };

  // opt.pageIds: only these pages (trial runs on a few pages — tools/apiai-bench); default every page
  const only = opt.pageIds ? new Set(opt.pageIds) : null;
  const all = kit.documents.flatMap((doc, di) => doc.pages.map((page) => ({ doc, di, page }))).filter((it) => !only || only.has(it.page.id));
  const label = ({ doc, di, page }) => `${kit.documents.length > 1 ? `문서 ${di + 1} ` : ''}${page.page_no}쪽`;
  let relocated = false;
  async function render(it, longEdge) {
    const file = it.doc.files.find((f) => f.id === it.page.source_file_id);
    let abs = resolveInRoot(ctx.root, file.rel_path);
    if (!fs.existsSync(abs) && !relocated) {
      relocated = true;
      await relocateMissing(db, ctx.root);
      kit = getKit(db, kitId);
      const f2 = kit.documents.flatMap((d) => d.files).find((f) => f.id === file.id);
      abs = resolveInRoot(ctx.root, f2.rel_path);
    }
    if (!fs.existsSync(abs)) throw new Error(`원본 파일을 찾을 수 없습니다: ${file.rel_path}`);
    return renderPage(abs, it.doc.kind, it.page.file_page, longEdge);
  }

  // A bad answer (cut off / not JSON) loses only that piece, never the whole job. what = null: silent.
  async function askOr(fn, what) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof AiBadAnswer)) throw e;
      if (what) warn(`${what}: ${e.message} — 건너뛰었습니다`);
      return null;
    }
  }
  // One decal tile → items in page coordinates (0..1). A dense tile can make the model loop until its
  // answer is cut off; then read the tile again as 2×2 smaller pieces (overlap merged later).
  async function readTile(canvas, t, what, depth = 0) {
    const W = canvas.width;
    const H = canvas.height;
    try {
      const ans = await ai.ask(DECAL_ITEMS.prompt, await toPng(crop(canvas, t.x, t.y, t.w, t.h, 2).canvas), DECAL_ITEMS.schema, { signal });
      return (ans.items ?? [])
        .filter((p) => Array.isArray(p.point_2d) && p.point_2d.length === 2)
        .map((p) => ({ ...p, gx: (t.x + (p.point_2d[0] / 1000) * t.w) / W, gy: (t.y + (p.point_2d[1] / 1000) * t.h) / H }));
    } catch (e) {
      if (!(e instanceof AiBadAnswer)) throw e;
      if (depth >= 1) {
        warn(`${what}: ${e.message} — 이 부분은 건너뛰었습니다, 검수에서 확인하세요`);
        return [];
      }
      log(`${what}: ${e.message} — 4조각으로 나눠 다시`);
      const hw = Math.round(t.w * 0.6);
      const hh = Math.round(t.h * 0.6);
      const out = [];
      for (const [dx, dy] of [[0, 0], [t.w - hw, 0], [0, t.h - hh], [t.w - hw, t.h - hh]]) {
        check();
        out.push(...(await readTile(canvas, { x: t.x + dx, y: t.y + dy, w: hw, h: hh }, what, depth + 1)));
      }
      return out;
    }
  }

  try {
    // ---- 1. page kinds ----
    const kinds = new Map(); // page id → kinds from this run
    if (opt.classify) {
      const anyTagged = all.some((it) => it.page.role !== 'other');
      const targets = anyTagged ? all.filter((it) => it.page.role === 'other') : all; // a person's tag wins
      const setRole = db.prepare("UPDATE page SET role = ? WHERE id = ? AND role = 'other'");
      for (const [i, it] of targets.entries()) {
        check();
        progress('classify', i, targets.length, `${label(it)} 종류 판단`);
        const img = await toPng(await render(it, SIZE.classify));
        const k = (await askOr(() => ai.ask(CLASSIFY.prompt, img, CLASSIFY.schema, { signal, numPredict: 100 }), `${label(it)} 쪽 종류`))?.kinds ?? [];
        kinds.set(it.page.id, k);
        const role = k.includes('decal') ? 'decal' : k.includes('assembly') ? 'assembly' : 'other';
        if (role !== 'other') {
          setRole.run(role, it.page.id);
          it.page.role = role;
        }
        if (k.includes('decal') && k.includes('assembly')) log(`${label(it)}: 조립과 데칼이 함께 있음 → "데칼" 쪽으로 표시, 부품도 읽음`);
        result.roles[label(it)] = k.join('+') || 'other';
        result.classified++;
      }
      progress('classify', targets.length, targets.length, '종류 판단 끝');
      log(`쪽 종류 판단 ${targets.length}쪽`);
    }
    const isKind = (it, role) => it.page.role === role || (kinds.get(it.page.id) ?? []).includes(role);

    // ---- 2. assembly pages → steps / parts ----
    if (opt.parts) {
      const hasSteps = new Set(db.prepare('SELECT DISTINCT page_id FROM assembly_step WHERE kit_id = ?').all(kitId).map((r) => r.page_id));
      let pages = all.filter((it) => isKind(it, 'assembly'));
      if (opt.skipExisting) {
        const skip = pages.filter((it) => hasSteps.has(it.page.id));
        if (skip.length) result.skipped.push(`부품: 이미 결과가 있는 ${skip.length}쪽`);
        pages = pages.filter((it) => !hasSteps.has(it.page.id));
      }
      const out = [];
      // steps already saved on pages this run does not re-read, for naming "이어서" continuations
      const runIds = new Set(pages.map((it) => it.page.id));
      const docSeq = new Map(kit.documents.map((d, di) => [d.id, di + 1]));
      const known = db.prepare(
        `SELECT p.id AS page_id, p.document_id, p.page_no, s.step_no FROM assembly_step s JOIN page p ON p.id = s.page_id
         JOIN document d ON d.id = p.document_id WHERE s.kit_id = ? ORDER BY d.seq, p.page_no, s.seq`,
      ).all(kitId).filter((r) => !runIds.has(r.page_id)).map((r) => ({ doc: docSeq.get(r.document_id), pageNo: r.page_no, step: r.step_no }));
      const read = [];
      for (const [i, it] of pages.entries()) {
        check();
        progress('parts', i, pages.length, `${label(it)} 단계·부품 읽기`);
        const png = await toPng(await render(it, SIZE.parts));
        const ans = await askOr(
          () => ai.ask(PARTS.prompt, png, PARTS.schema, { signal }).catch((e) => {
            if (!(e instanceof AiBadAnswer)) throw e;
            log(`${label(it)}: ${e.message} — 한 번 더`);
            return ai.ask(PARTS.prompt, png, PARTS.schema, { signal, numPredict: 8192 });
          }),
          `${label(it)} 부품`,
        );
        if (ans) read.push({ it, ans });
      }
      // Step numbers are settled once every page is read: made-up numbers need the document's numbering style.
      const filters = new Map(kit.documents.map((_, di) => [di + 1, madeUpStepFilter([
        ...known.filter((k) => k.doc === di + 1).map((k) => k.step),
        ...read.filter((r) => r.it.di === di).flatMap((r) => (r.ans.steps ?? []).map((st) => st.step)),
      ])]));
      for (const { it, ans } of read) {
        const steps = [];
        const doc = it.di + 1;
        const raws = (ans.steps ?? []).map((st) => filters.get(doc)(st.step));
        const madeUp = (ans.steps ?? []).filter((st, si) => raws[si] === '+' && !isContinuation(st.step)).map((st) => String(st.step).trim());
        if (madeUp.length) log(`${label(it)}: 옆 띠 장 번호로 보이는 단계 번호를 '${CONT}'로 바꿈 (${madeUp.join(', ')})`);
        const entries = (ans.steps ?? []).map((st, si) => {
          const parts = [];
          for (const raw of st.parts ?? []) {
            if (/^\s*\d+(-\d+)?\s*$/.test(String(raw))) continue; // "03-5", "02": a sub-assembly reference, not a part
            if (parsePart(raw)) parts.push(String(raw).trim().toUpperCase().replace(/\s+/g, ''));
            else warn(`${label(it)} ${raws[si] === '+' ? CONT : String(st.step).trim()}: 부품 표기를 읽지 못해 뺐습니다 (${JSON.stringify(raw)})`);
          }
          // numbers printed without a runner name: they look like sub-assembly references, so say it when nothing else is left
          if (!parts.length && st.parts?.length && st.parts.every((x) => /^\s*\d+\s*$/.test(String(x)))) {
            warn(`${label(it)} ${raws[si] === '+' ? CONT : String(st.step).trim()}: 런너 이름이 없는 번호만 있어 부품을 뺐습니다 (${st.parts.join(', ')}). 직접 확인하세요`);
          }
          const point = Array.isArray(st.point_2d) && st.point_2d.length === 2 ? st.point_2d : null;
          return { raw: raws[si], repeat: Number.isInteger(st.repeat) && st.repeat >= 1 ? st.repeat : 1, parts, point };
        });
        const kept = mergeContinuations(entries, new Set(known.filter((k) => k.doc === doc).map((k) => k.step)));
        const names = nameContinuations(known, doc, it.page.page_no, kept.map((k) => k.raw));
        for (const [ki, { repeat, parts, point }] of kept.entries()) {
          const s = { step: names[ki], repeat, parts };
          if (point) Object.assign(s, { x: r4(point[0] / 1000), y: r4(point[1] / 1000) });
          steps.push(s);
        }
        const sections = (ans.sections ?? [])
          .filter((s) => String(s.section ?? '').trim())
          .map((s) => ({ section: String(s.section).trim(), ...(s.title ? { title: s.title } : {}), ...(s.runners?.length ? { runners: s.runners.map(String) } : {}) }));
        log(`${label(it)}: ${steps.length}단계, 부품 ${steps.reduce((n, s) => n + s.parts.length, 0)}개`);
        // a re-read page with no steps left still goes in, so its old (e.g. made-up) steps are cleared
        if (steps.length || hasSteps.has(it.page.id)) out.push({ doc, page: it.page.page_no, ...(sections.length ? { sections } : {}), steps });
        // keep page order in known (pages run in order; insert before any later saved page of the same document)
        const at = known.findIndex((k) => k.doc > doc || (k.doc === doc && k.pageNo > it.page.page_no));
        known.splice(at < 0 ? known.length : at, 0, ...steps.map((s) => ({ doc, pageNo: it.page.page_no, step: s.step })));
      }
      progress('parts', pages.length, pages.length, '부품 읽기 끝');
      if (out.length) {
        try {
          result.parts = importParts(db, kitId, JSON.stringify({ schemaVersion: '1.1', kind: 'parts', kitId: `kit-${kitId}`, pages: out }));
          // "pages[11].steps[0].step" → "문서 1 14쪽" (the JSON was built here, so pages[i] = out[i])
          const where = (p) => p.replace(/^pages\[(\d+)\].*$/, (_, i) => {
            const o = out[Number(i)];
            return o ? `${kit.documents.length > 1 ? `문서 ${o.doc} ` : ''}${o.page}쪽` : p;
          });
          for (const w of result.parts.warnings ?? []) if (!/표시되어 있지 않습니다/.test(w.msg)) warn(`${where(w.path)}: ${w.msg.replace(/pages\[\d+\]\.steps\[\d+\]/g, (m) => where(m))}`);
        } catch (e) {
          warn(`부품 결과를 저장하지 못했습니다: ${e.message}${e.errors ? ' — ' + e.errors.slice(0, 3).map((x) => `${x.path} ${x.msg}`).join('; ') : ''}`);
        }
      }
    }

    // ---- 3. part positions on pages that have steps (does not touch the steps themselves) ----
    if (opt.locate) {
      const rows = db.prepare(
        `SELECT DISTINCT s.page_id, p.spots_at FROM assembly_step s JOIN page p ON p.id = s.page_id WHERE s.kit_id = ?`,
      ).all(kitId);
      const searched = new Map(rows.map((r) => [r.page_id, r.spots_at]));
      let pages = all.filter((it) => searched.has(it.page.id));
      if (opt.skipExisting) {
        const skip = pages.filter((it) => searched.get(it.page.id));
        if (skip.length) result.skipped.push(`부품 위치: 이미 찾은 ${skip.length}쪽`);
        pages = pages.filter((it) => !searched.get(it.page.id));
      }
      result.located = { pages: 0, labels: 0, found: 0 };
      for (const [i, it] of pages.entries()) {
        check();
        progress('locate', i, pages.length, `${label(it)} 부품 위치 찾기`);
        const labels = pageStepLabels(db, it.page.id);
        if (!labels.length) continue;
        const q = partLocate(labels);
        const png = await toPng(await render(it, SIZE.locate));
        const ans = await askOr(() => ai.ask(q.prompt, png, q.schema, { signal, numPredict: q.numPredict }), `${label(it)} 부품 위치`);
        if (!ans) continue; // not marked as searched → tried again next time
        const want = new Set(labels);
        const spots = [];
        for (const l of ans.labels ?? []) {
          const name = String(l.label ?? '').trim().toUpperCase();
          if (!want.has(name) || !Array.isArray(l.point_2d) || l.point_2d.length !== 2) continue;
          const x = r4(l.point_2d[0] / 1000);
          const y = r4(l.point_2d[1] / 1000);
          // the same label reported twice at one spot = one print (about 1% of the page)
          if (spots.some((o) => o.label === name && Math.hypot(o.x - x, (o.y - y) * 1.4) < 0.012)) continue;
          spots.push({ label: name, x, y });
        }
        savePartSpots(db, it.page.id, spots);
        const found = new Set(spots.map((sp) => sp.label)).size;
        Object.assign(result.located, { pages: result.located.pages + 1, labels: result.located.labels + labels.length, found: result.located.found + found });
        log(`${label(it)}: 부품 위치 ${found}/${labels.length}${found < labels.length ? ` (못 찾음: ${labels.filter((x) => !spots.some((sp) => sp.label === x)).join(' ')})` : ''}`);
      }
      progress('locate', pages.length, pages.length, '부품 위치 끝');
    }

    // ---- 4. decal pages → tiles → marks / labels → rules ----
    if (opt.decals) {
      const hasDecals = new Set(
        db.prepare('SELECT DISTINCT dl.page_id FROM decal_location dl JOIN page p ON p.id = dl.page_id JOIN document d ON d.id = p.document_id WHERE d.kit_id = ?').all(kitId).map((r) => r.page_id),
      );
      let pages = all.filter((it) => isKind(it, 'decal'));
      if (opt.skipExisting) {
        const skip = pages.filter((it) => hasDecals.has(it.page.id));
        if (skip.length) result.skipped.push(`데칼: 이미 결과가 있는 ${skip.length}쪽`);
        pages = pages.filter((it) => !hasDecals.has(it.page.id));
      }
      const out = [];
      for (const [pi, it] of pages.entries()) {
        const canvas = await render(it, SIZE.decals);
        const W = canvas.width;
        const H = canvas.height;
        const tiles = tileGrid(W, H);
        let items = [];
        for (const [ti, t] of tiles.entries()) {
          check();
          progress('decals', pi * tiles.length + ti, pages.length * tiles.length, `${label(it)} 데칼 조각 ${ti + 1}/${tiles.length}`);
          items.push(...(await readTile(canvas, t, `${label(it)} 조각 ${ti + 1}`)));
        }
        items = mergeTileItems(items, W, H);
        // second look: other-side labels whose number was not read
        let { unresolved } = resolveItems(items, W, H);
        const todo = unresolved.filter((l) => NEEDS_NUMBER.test(l.text));
        const cw = Math.round(W * 0.14);
        const ch = Math.round(H * 0.035);
        for (const l of todo) {
          check();
          const c = crop(canvas, l.gx * W - cw / 2, l.gy * H - ch / 2, cw, ch, 4).canvas;
          const n = (await askOr(async () => ai.ask(LABEL_NUMBER.prompt, await toPng(c), LABEL_NUMBER.schema, { signal, numPredict: 32 }), null))?.number;
          if (!n || !/^\d+$/.test(String(n).trim())) continue;
          items = items.filter((x) => !(x.kind === 'label' && !String(x.number ?? '').trim() && Math.hypot((x.gx - l.gx) * W, (x.gy - l.gy) * H) < 50));
          items.push({ kind: 'label', text: l.text, number: String(n).trim(), for: l.for, gx: l.gx, gy: l.gy });
        }
        const res = resolveItems(items, W, H);
        unresolved = res.unresolved.filter((l) => NEEDS_NUMBER.test(l.text) || /反対側|other side/i.test(l.text));
        if (unresolved.length) warn(`${label(it)}: 반대쪽 번호를 확인하지 못한 표시 ${unresolved.length}개 — 검수에서 확인하세요`);
        const tag = `d${it.di + 1}p${it.page.page_no}`;
        const decals = res.decals.map((d, i) => ({
          id: `${tag}-${String(i + 1).padStart(3, '0')}`,
          number: d.number,
          x: r4(d.gx),
          y: r4(d.gy),
          ...(d.count > 1 ? { count: d.count } : {}),
          ...(d.oppositeOf ? { oppositeOf: d.oppositeOf } : {}),
        }));
        log(`${label(it)}: 데칼 번호 ${decals.length}개 (양쪽 ${decals.filter((d) => d.count).length}, 반대쪽 ${decals.filter((d) => d.oppositeOf).length})`);
        if (decals.length) out.push({ doc: it.di + 1, page: it.page.page_no, imageWidth: W, imageHeight: H, decals });
      }
      progress('decals', 1, 1, '데칼 읽기 끝');
      if (out.length) {
        try {
          result.decals = importDecals(db, kitId, JSON.stringify({ schemaVersion: '1.1', kind: 'decal', kitId: `kit-${kitId}`, pages: out }));
        } catch (e) {
          warn(`데칼 결과를 저장하지 못했습니다: ${e.message}`);
        }
      }
    }
  } finally {
    await closePdf();
  }
  return result;
}
