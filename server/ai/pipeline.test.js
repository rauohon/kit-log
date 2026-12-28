import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { openDb, nowIso } from '../db.js';
import { getKit } from '../kits.js';
import { getParts } from '../parts.js';
import { listDecals } from '../decals.js';
import { analyzeKit } from './pipeline.js';
import { createJobRunner } from './jobs.js';
import { CLASSIFY, PARTS, DECAL_ITEMS, LABEL_NUMBER, PART_LOCATE_HEAD } from './prompts.js';
import { updateStep, savePartSpots, addPartSpot, movePartSpot, deletePartSpot } from '../parts.js';
import { AiBadAnswer } from './ollama.js';

// a kit of three photo pages (cover, assembly, decal) in a temp manual root
async function seed(db) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-ai-'));
  fs.mkdirSync(path.join(root, 'k'));
  const now = nowIso();
  const kitId = Number(db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES ('t', ?, ?)").run(now, now).lastInsertRowid);
  const docId = Number(db.prepare("INSERT INTO document (kit_id, kind, title, seq) VALUES (?, 'images', 'scan', 1)").run(kitId).lastInsertRowid);
  for (let p = 1; p <= 3; p++) {
    const c = createCanvas(700, 1000);
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, 700, 1000);
    g.fillStyle = '#000';
    g.fillText(`page ${p}`, 50, 50);
    fs.writeFileSync(path.join(root, 'k', `${p}.png`), await c.encode('png'));
    const fileId = Number(db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, 1, ?, ?)').run(docId, `k/${p}.png`, `f${p}`, p).lastInsertRowid);
    db.prepare('INSERT INTO page (document_id, page_no, source_file_id, width, height) VALUES (?, ?, ?, 700, 1000)').run(docId, p, fileId);
  }
  return { kitId, root };
}

// fake model: answers by prompt; records image sizes it was shown
function fakeAi() {
  const calls = [];
  let classifyN = 0;
  let tileN = 0;
  return {
    calls,
    async ask(prompt, image, schema) {
      calls.push({ prompt: prompt.slice(0, 20), bytes: image.length });
      if (prompt === CLASSIFY.prompt) return { kinds: [['other'], ['assembly'], ['decal']][classifyN++] };
      if (prompt === PARTS.prompt) {
        return { sections: [{ section: '01', title: 'HEAD', runners: ['A', 'F', 'F'] }], steps: [
          { step: '01-1', repeat: 1, point_2d: [100, 50], parts: ['A1', 'A2', 'F3', '??'] },
          { step: '01-2', repeat: 2, point_2d: [500, 50], parts: ['A3'] },
        ] };
      }
      if (prompt === DECAL_ITEMS.prompt) {
        // only the first (top-left) tile has something: ⑰ with "另一边" whose number was not read, and ⑤ with 両側
        if (tileN++ !== 0) return { items: [] };
        return { items: [
          { kind: 'mark', number: '17', point_2d: [300, 300] },
          { kind: 'label', text: '另一边', for: '17', point_2d: [500, 300] },
          { kind: 'mark', number: '5', point_2d: [300, 700] },
          { kind: 'label', text: '両側', for: '5', point_2d: [450, 700] },
        ] };
      }
      if (prompt === LABEL_NUMBER.prompt) return { number: '22' };
      if (prompt.startsWith(PART_LOCATE_HEAD)) {
        // labels are an enum of the page's step parts; A1 twice at one spot, A2 printed twice, F3 / A3 not found
        assert.deepEqual(schema.properties.labels.items.properties.label.enum, ['A1', 'A2', 'A3', 'F3']);
        return { labels: [
          { label: 'A1', point_2d: [200, 300] }, { label: 'A1', point_2d: [202, 301] },
          { label: 'A2', point_2d: [400, 300] }, { label: 'A2', point_2d: [700, 800] },
        ] };
      }
      throw new Error('unexpected prompt');
    },
  };
}

test('analyzeKit: classify → roles, parts imported, decals with second look, all as "결과 등록"', async () => {
  const db = openDb(':memory:');
  const { kitId, root } = await seed(db);
  const ai = fakeAi();
  const logs = [];
  const r = await analyzeKit({ db, root, ai, log: (l) => logs.push(l) }, kitId);
  const kit = getKit(db, kitId);
  assert.deepEqual(kit.documents[0].pages.map((p) => p.role), ['other', 'assembly', 'decal']);
  assert.equal(kit.parts_parse_status, 'imported');
  assert.equal(kit.decal_parse_status, 'imported');

  const parts = getParts(db, kitId);
  assert.deepEqual(parts.steps.map((s) => [s.step_no, s.repeat, s.x, s.y]), [['01-1', 1, 0.1, 0.05], ['01-2', 2, 0.5, 0.05]]);
  assert.equal(parts.runners.find((x) => x.name === 'A').total, 3);
  assert.ok(r.warnings.some((w) => /"\?\?"/.test(w)), 'unreadable part label reported, not fatal');
  // part positions: found ones carry their spots, the rest an empty list (= not found on a searched page)
  const sp = Object.fromEntries(parts.steps.flatMap((s) => s.parts).map((p) => [`${p.runner}${p.partNo}`, p.spots?.map(({ x, y }) => ({ x, y }))]));
  assert.deepEqual(sp.A1, [{ x: 0.2, y: 0.3 }]);
  assert.deepEqual(sp.A2, [{ x: 0.4, y: 0.3 }, { x: 0.7, y: 0.8 }]);
  assert.deepEqual(sp.F3, []);
  assert.deepEqual(r.located, { pages: 1, labels: 4, found: 2 });
  // editing a step rebuilds its parts; the printed positions stay
  const s1 = parts.steps.find((s) => s.step_no === '01-1');
  const after = updateStep(db, s1.id, { parts: ['A1', 'F3'] });
  assert.deepEqual(after.steps.find((s) => s.id === s1.id).parts.map((p) => p.spots.length), [1, 0]);

  // fixing by hand: move A1, delete one print of A2, place F3 → a re-run of the AI keeps those labels
  const spotsOf = (st, lab) => st.steps.flatMap((x) => x.parts).find((p) => `${p.runner}${p.partNo}` === lab).spots;
  const pageId = s1.page_id;
  movePartSpot(db, spotsOf(after, 'A1')[0].id, { x: 0.25, y: 0.35 });
  // (A2 left step 01-1 above; its prints are still stored)
  const a2 = db.prepare("SELECT id FROM part_spot WHERE label = 'A2' ORDER BY y").all();
  deletePartSpot(db, a2[1].id);
  const added = addPartSpot(db, pageId, { label: 'F3', x: 0.6, y: 0.6 });
  assert.equal(spotsOf(added, 'F3')[0].id, added.spotId);
  assert.equal(db.prepare("SELECT manual FROM part_spot WHERE id = ?").get(a2[0].id).manual, 1, 'the remaining print of a touched label is manual too');
  assert.throws(() => addPartSpot(db, pageId, { label: 'F3', x: 2, y: 0 }), /0~1/);
  savePartSpots(db, pageId, [{ label: 'A1', x: 0.9, y: 0.9 }, { label: 'A2', x: 0.7, y: 0.8 }, { label: 'A3', x: 0.1, y: 0.9 }]);
  const a3 = () => db.prepare("SELECT x, y FROM part_spot WHERE label = 'A3'").all().map((r) => [r.x, r.y]);
  const re = getParts(db, kitId);
  const xy = (lab) => spotsOf(re, lab).map(({ x, y }) => [x, y]);
  assert.deepEqual(xy('A1'), [[0.25, 0.35]]);
  assert.deepEqual(db.prepare("SELECT x, y FROM part_spot WHERE label = 'A2'").all().map((r) => [r.x, r.y]), [[0.4, 0.3]]);
  assert.deepEqual(xy('F3'), [[0.6, 0.6]]);
  assert.deepEqual(a3(), [[0.1, 0.9]], 'untouched labels take the new AI answer');

  const d = listDecals(db, kitId).locations;
  const by = (n) => d.find((x) => x.number === n);
  assert.equal(by('5').count, 2);
  assert.equal(by('22').opposite_of_id, by('17').id, 'label number read in the second look');
  assert.equal(d.length, 3);
  // decal tiles: 9 for the page + 1 zoomed label crop
  assert.equal(ai.calls.filter((c) => c.prompt === DECAL_ITEMS.prompt.slice(0, 20)).length, 9);
  assert.equal(ai.calls.filter((c) => c.prompt === LABEL_NUMBER.prompt.slice(0, 20)).length, 1);
});

test('analyzeKit: a person\'s page tags win and pages with results are skipped', async () => {
  const db = openDb(':memory:');
  const { kitId, root } = await seed(db);
  await analyzeKit({ db, root, ai: fakeAi() }, kitId);
  const page1 = getKit(db, kitId).documents[0].pages[0];
  db.prepare("UPDATE page SET role = 'assembly' WHERE id = ?").run(page1.id); // person tagged the cover as assembly (odd, but theirs)
  const ai = fakeAi();
  const r = await analyzeKit({ db, root, ai }, kitId);
  assert.equal(ai.calls.filter((c) => c.prompt === CLASSIFY.prompt.slice(0, 20)).length, 0, 'nothing left untagged-and-unclassified except "other" pages');
  assert.equal(getKit(db, kitId).documents[0].pages[0].role, 'assembly');
  assert.ok(r.skipped.some((s) => /부품/.test(s)) && r.skipped.some((s) => /데칼/.test(s)));
  // searched pages are skipped too; locate alone can run on an analysed kit
  const ai3 = fakeAi();
  const r3 = await analyzeKit({ db, root, ai: ai3 }, kitId, { classify: false, parts: false, decals: false });
  assert.equal(ai3.calls.length, 0);
  assert.ok(r3.skipped.some((s) => /부품 위치/.test(s)));
  const ai4 = fakeAi();
  await analyzeKit({ db, root, ai: ai4 }, kitId, { classify: false, parts: false, decals: false, skipExisting: false });
  // the cover the person tagged got the same step numbers as the real page; both keep their steps
  // (a same-numbered step on another page is no longer deleted), so locate asks about both pages
  assert.equal(ai4.calls.length, 2, 'only the locate questions, steps untouched');
});

test('job queue: runs in order, one at a time; cancel; a running job is re-queued after restart', async () => {
  const db = openDb(':memory:');
  const now = nowIso();
  const ids = [1, 2, 3].map((i) => Number(db.prepare('INSERT INTO kit (name, created_at, updated_at) VALUES (?, ?, ?)').run(`k${i}`, now, now).lastInsertRowid));
  const order = [];
  let release;
  const runner = createJobRunner({
    db,
    config: { manualRoot: '' },
    makeAi: () => ({ status: async () => ({ ok: true }) }),
    analyze: async (ctx, kitId) => {
      order.push(kitId);
      if (kitId === ids[0]) await new Promise((r) => (release = r)); // first job blocks until released
      ctx.log('ok');
      return { warnings: kitId === ids[1] ? ['x'] : [] };
    },
  });
  runner.start();
  const a = runner.enqueue(ids[0]);
  const b = runner.enqueue(ids[1]);
  const c = runner.enqueue(ids[2]);
  assert.equal(runner.enqueue(ids[1]).already, true, 'one active job per kit');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runner.list({ kitId: ids[0] })[0].status, 'running');
  runner.cancel(c.id);
  release();
  await runner.idle();
  assert.deepEqual(order, [ids[0], ids[1]]);
  const all = runner.list();
  assert.equal(all.find((j) => j.id === a.id).status, 'done');
  assert.match(all.find((j) => j.id === b.id).message, /확인할 점 1개/);
  assert.equal(all.find((j) => j.id === c.id).status, 'cancelled');
  runner.stop();

  // restart: a job left "running" goes back to the queue
  db.prepare("UPDATE ai_job SET status = 'running' WHERE id = ?").run(a.id);
  const again = createJobRunner({ db, config: {}, makeAi: () => ({}), analyze: async () => ({ warnings: [] }) });
  assert.equal(again.list({ kitId: ids[0] })[0].status, 'queued');
});

test('job fails clearly when Ollama or the model is missing', async () => {
  const db = openDb(':memory:');
  const now = nowIso();
  const kitId = Number(db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES ('k', ?, ?)").run(now, now).lastInsertRowid);
  const runner = createJobRunner({ db, config: {}, makeAi: () => ({ status: async () => ({ ok: false, msg: '모델 x이(가) 없습니다' }) }), analyze: async () => ({ warnings: [] }) });
  runner.start();
  runner.enqueue(kitId);
  await runner.idle();
  const j = runner.list({ kitId })[0];
  assert.equal(j.status, 'failed');
  assert.match(j.message, /모델 x/);
  runner.stop();
});

test('analyzeKit: a cut-off answer loses only that piece — decal tile read again as 4, parts page retried', async () => {
  const db = openDb(':memory:');
  const { kitId, root } = await seed(db);
  const base = fakeAi();
  let partsN = 0;
  let tileN = 0;
  const cut = () => Object.assign(new AiBadAnswer('AI 답이 너무 길어 잘렸습니다'), { truncated: true });
  const ai = {
    async ask(prompt, image, schema, o) {
      if (prompt === PARTS.prompt && partsN++ === 0) throw cut(); // retried once with a longer budget
      if (prompt === DECAL_ITEMS.prompt) {
        const n = tileN++;
        if (n === 0) throw cut(); // first tile → 4 smaller pieces
        if (n === 1) return { items: [{ kind: 'mark', number: '3', point_2d: [500, 500] }] };
        if (n === 2) throw cut(); // a smaller piece cut off too → skipped with a warning
        return { items: [] };
      }
      return base.ask(prompt, image, schema, o);
    },
  };
  const logs = [];
  const r = await analyzeKit({ db, root, ai, log: (l) => logs.push(l) }, kitId);
  assert.equal(partsN, 2);
  assert.equal(getParts(db, kitId).steps.length, 2);
  assert.equal(tileN, 1 + 4 + 8); // cut tile, its 4 pieces, the other 8 tiles
  assert.deepEqual(listDecals(db, kitId).locations.map((d) => d.number), ['3']);
  assert.ok(r.warnings.some((w) => /조각 1: .*건너뛰었습니다/.test(w)));
  assert.ok(logs.some((l) => /4조각으로 나눠 다시/.test(l)));
});

test('unnumbered panels ("+") continue the last numbered step: "13-3 이어서", "… 이어서 2", unique per document', async () => {
  const { nameContinuations } = await import('./pipeline.js');
  const known = [{ doc: 1, pageNo: 30, step: '13-2' }, { doc: 1, pageNo: 31, step: '13-3' }, { doc: 2, pageNo: 40, step: '01-1' }];
  assert.deepEqual(nameContinuations(known, 1, 32, ['+', '']), ['13-3 이어서', '13-3 이어서 2']);
  const more = [...known, { doc: 1, pageNo: 32, step: '13-3 이어서' }, { doc: 1, pageNo: 32, step: '13-3 이어서 2' }];
  assert.deepEqual(nameContinuations(more, 1, 33, ['+', '14-1', '+']), ['13-3 이어서 3', '14-1', '14-1 이어서']);
  assert.deepEqual(nameContinuations(known, 2, 41, ['+']), ['01-1 이어서'], 'the other document has its own steps');
  assert.deepEqual(nameContinuations([], 1, 1, ['+']), ['이어서'], 'nothing before it');
  assert.deepEqual(nameContinuations(known, 1, 29, [' 12-4 ', '+']), ['12-4', '12-4 이어서'], 'earlier page: only steps before it count');
  // a number printed again later in the document continues that step
  assert.deepEqual(nameContinuations(known, 1, 32, ['13-2', '13-3', '14-1', '14-1']), ['13-2 이어서', '13-3 이어서', '14-1', '14-1 이어서']);
});

test('zero-padded step numbers in a document numbered without the zero are made up (side-strip chapter marks)', async () => {
  const { madeUpStepFilter } = await import('./pipeline.js');
  const real = ['4-1', '4-2', '7-2', '7-3', '8-1', '11-1', '13-1'];
  // the made-up ones may outnumber the real ones
  const f = madeUpStepFilter([...real, ...Array(20).fill('01-1'), '02-1', '03']);
  assert.deepEqual(['01-1', '02', '13-3', '+', ''].map(f), ['+', '+', '13-3', '+', '']);
  // Bandai numbers its real steps "01-1": nothing changes
  const bandai = madeUpStepFilter(['01-1', '01-2', '01-3', '02-1', '02-2', '03-1', '03-2', '04-1', '05-1', '05-2', '06-1']);
  assert.equal(bandai('01-1'), '01-1');
  // too few unpadded single digits to tell
  assert.equal(madeUpStepFilter(['4-1', '4-2', '01-1', '12-1', '13-1'])('01-1'), '01-1');
});

test('continuation panels of a page merge into one step without a position, parts multiplied by their ×N', async () => {
  const { mergeContinuations } = await import('./pipeline.js');
  const e = (raw, parts, repeat = 1, point = [10, 10]) => ({ raw, repeat, parts, point });
  const out = mergeContinuations([e('+', ['A1', 'B2'], 2), e('', []), e('13-1', ['C3']), e('14-1', ['D4']), e('+', ['E5'])], new Set(['13-1']));
  assert.deepEqual(out, [
    { raw: '+', repeat: 1, parts: ['A1', 'A1', 'B2', 'B2', 'C3'], point: null }, // 13-1 was used before: printed again = continuation
    { raw: '14-1', repeat: 1, parts: ['D4'], point: [10, 10] },
    { raw: '+', repeat: 1, parts: ['E5'], point: null }, // after 14-1: continues 14-1
  ]);
  assert.deepEqual(mergeContinuations([e('+', [])]), [], 'a continuation with no parts is dropped');
});

test('a page with steps and decals is tagged both and read for both, also in a later run', async () => {
  const db = openDb(':memory:');
  const { kitId, root } = await seed(db);
  const ask = fakeAi().ask;
  let n = 0;
  const ai = { ask: (p, i, s) => (p === CLASSIFY.prompt ? { kinds: n++ === 1 ? ['assembly', 'decal'] : ['other'] } : ask(p, i, s)) };
  const run = (o) => analyzeKit({ db, root, ai, log: () => {} }, kitId, o);
  await run({ parts: false, decals: false, locate: false });
  assert.deepEqual(getKit(db, kitId).documents[0].pages.map((p) => p.role), ['other', 'both', 'other']);
  await run({ classify: false });
  const kit = getKit(db, kitId);
  assert.ok(kit.step_total > 0 && kit.decal_total > 0);
});
