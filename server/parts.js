// Assembly steps and parts (F05/F06).
// The reference data is what the AI accumulated from the assembly pages, step by step.
// Part usage, runner progress and "safe to throw away" are never stored: they are computed
// from step_part + step_progress + part_note every time (CLAUDE.md invariants).
// Throwing away a runner that still has parts is the most expensive mistake this app can cause,
// so "버려도 됨" is only definite after a person confirmed the runner.
import { tx, nowIso } from './db.js';
import { validateResult, parsePart, fixRunnerSplit, fixRunnerWord, runnerKey } from './parsejson.js';
import { getKit } from './kits.js';

const fail = (status, msg, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const in01 = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const sectionOf = (stepNo) => (stepNo.includes('-') ? stepNo.split('-')[0] : null);
export const naturalCmp = (a, b) => a.localeCompare(b, 'en', { numeric: true });
// part label as printed: runner names with a digit use "-" (D1-3), others don't (A13)
export const partLabel = (runner, no) => (/^[A-Z]+$/.test(runner) ? `${runner}${no}` : `${runner}-${no}`);

// A kit can bundle several products (main kit + aftermarket parts + etching). Each product has its
// own runners "A", "B"…, so runners live in a "parts scope": NULL = shared by the kit, or a document id.
// A document gets its own scope when it restarts step numbers used by an earlier document — that
// marks another product. Conservative on purpose: a manual split over several files continues its
// step numbers and keeps sharing runners; splitting one product's runners by mistake could show
// "버려도 됨" too early (the costliest mistake here), while merging two products' runners only delays it.
export function runnerScopes(db, kitId) {
  const rows = db.prepare(
    `SELECT d.id AS doc, d.seq, s.step_no FROM assembly_step s
     JOIN page p ON p.id = s.page_id JOIN document d ON d.id = p.document_id
     WHERE s.kit_id = ? ORDER BY d.seq`,
  ).all(kitId);
  const steps = new Map();
  for (const r of rows) {
    if (!steps.has(r.doc)) steps.set(r.doc, new Set());
    steps.get(r.doc).add(r.step_no);
  }
  const earlier = new Set();
  const scope = new Map();
  for (const [doc, set] of steps) {
    scope.set(doc, [...set].some((n) => earlier.has(n)) ? doc : null);
    for (const n of set) earlier.add(n);
  }
  return scope;
}

function ensureRunner(db, kitId, scope, name) {
  const row = db.prepare('SELECT id FROM runner WHERE kit_id = ? AND document_id IS ? AND name = ?').get(kitId, scope, name);
  if (row) return row.id;
  return Number(db.prepare('INSERT INTO runner (kit_id, document_id, name) VALUES (?, ?, ?)').run(kitId, scope, name).lastInsertRowid);
}

// "H4","H4","E3" → [{runner:'H', partNo:4, qty:2}, {runner:'E', partNo:3, qty:1}]
// known: runner names the manual lists for its sections (runnerKey'd) — restores a dropped hyphen (P116 → P1-16)
// listed: the runners printed for the section this step is in — restores a shortened name (D16 → BASED16)
function aggregateParts(list, known = new Set(), listed = null) {
  const m = new Map();
  for (const raw of list) {
    const p = fixRunnerWord(fixRunnerSplit(parsePart(raw), known), listed);
    if (!p) throw fail(400, `부품 표기를 읽을 수 없습니다: ${JSON.stringify(raw)} (예: "A13", "D1-1")`);
    const key = `${p.runner}|${p.partNo}`;
    if (m.has(key)) m.get(key).qty++;
    else m.set(key, { ...p, qty: 1 });
  }
  return [...m.values()];
}

// parts go to the shared scope first; rehomeRunners() moves them to their document's scope
function insertStepParts(db, kitId, stepId, parts, known, listed) {
  const ins = db.prepare('INSERT INTO step_part (step_id, runner_id, part_no, qty) VALUES (?, ?, ?, ?)');
  for (const p of aggregateParts(parts, known, listed)) ins.run(stepId, ensureRunner(db, kitId, null, p.runner), p.partNo, p.qty);
}

// Put every step's parts on the runners of its document's scope, set copies from the manuals'
// "parts to be used" lists ("F", "F" = two F runners), and drop leftover runners.
function rehomeRunners(db, kitId) {
  const scopes = runnerScopes(db, kitId);
  const rows = db.prepare(
    `SELECT sp.id, p.document_id AS doc, r.name, r.document_id AS scope FROM step_part sp
     JOIN assembly_step s ON s.id = sp.step_id JOIN page p ON p.id = s.page_id JOIN runner r ON r.id = sp.runner_id
     WHERE s.kit_id = ?`,
  ).all(kitId);
  const move = db.prepare('UPDATE step_part SET runner_id = ? WHERE id = ?');
  for (const r of rows) {
    const want = scopes.get(r.doc) ?? null;
    if (r.scope !== want) move.run(ensureRunner(db, kitId, want, r.name), r.id);
  }
  const setCopies = db.prepare('UPDATE runner SET copies = MAX(copies, ?) WHERE id = ?');
  for (const sec of db.prepare('SELECT document_id, runners FROM assembly_section WHERE kit_id = ? AND runners IS NOT NULL').all(kitId)) {
    const count = new Map();
    for (const n of JSON.parse(sec.runners)) count.set(n, (count.get(n) ?? 0) + 1);
    for (const [n, c] of count) if (c > 1) setCopies.run(c, ensureRunner(db, kitId, scopes.get(sec.document_id) ?? null, n));
  }
  pruneRunners(db, kitId);
}

// Every runner name a section of this kit lists ("使用するパーツ"), plus the sections of an import being saved.
function knownRunners(db, kitId, pages = []) {
  const lists = db.prepare('SELECT runners FROM assembly_section WHERE kit_id = ? AND runners IS NOT NULL').all(kitId).map((r) => JSON.parse(r.runners));
  for (const { pg } of pages) for (const s of pg.sections ?? []) lists.push(s.runners ?? []);
  return new Set(lists.flat().map(runnerKey));
}

// Runners printed for the section a page belongs to: the lists on the nearest page at or before it, in the
// same document. null when the manual has no such list there.
function listedRunners(db, docId, pageNo) {
  const rows = db.prepare(
    `SELECT s.runners, p.page_no FROM assembly_section s JOIN page p ON p.id = s.page_id
     WHERE s.document_id = ? AND s.runners IS NOT NULL AND s.runners <> '[]' AND p.page_no <= ? ORDER BY p.page_no DESC`,
  ).all(docId, pageNo);
  const near = rows.filter((r) => r.page_no === rows[0].page_no);
  return near.length ? new Set(near.flatMap((r) => JSON.parse(r.runners)).map(runnerKey)) : null;
}

// Re-key parts already saved with a dropped hyphen ("P116" stored as runner P, part 116 → P1-16), and their
// part positions. Returns what moved. Kits with their parts read before the fix (크샤트리아, 천막, 2026-11-27).
export function repairRunnerSplit(db, kitId, { dryRun = false } = {}) {
  const known = knownRunners(db, kitId);
  const rows = db.prepare(
    `SELECT sp.id, sp.step_id, sp.part_no, sp.qty, r.name, r.document_id AS scope, s.page_id, s.step_no
     FROM step_part sp JOIN runner r ON r.id = sp.runner_id JOIN assembly_step s ON s.id = sp.step_id WHERE s.kit_id = ?`,
  ).all(kitId);
  const moves = [];
  for (const row of rows) {
    const to = fixRunnerSplit({ runner: row.name, partNo: row.part_no }, known);
    if (to.runner !== row.name) moves.push({ ...row, to });
  }
  if (dryRun || !moves.length) return { moved: moves.length, spots: 0, moves };
  return tx(db, () => {
    let spots = 0;
    const same = db.prepare('SELECT sp.id FROM step_part sp WHERE sp.step_id = ? AND sp.runner_id = ? AND sp.part_no = ?');
    for (const m of moves) {
      const runnerId = ensureRunner(db, kitId, m.scope, m.to.runner);
      const dup = same.get(m.step_id, runnerId, m.to.partNo);
      if (dup) {
        db.prepare('UPDATE step_part SET qty = qty + ? WHERE id = ?').run(m.qty, dup.id);
        db.prepare('DELETE FROM step_part WHERE id = ?').run(m.id);
      } else db.prepare('UPDATE step_part SET runner_id = ?, part_no = ? WHERE id = ?').run(runnerId, m.to.partNo, m.id);
      const from = partLabel(m.name, m.part_no);
      const to = partLabel(m.to.runner, m.to.partNo);
      spots += Number(db.prepare('UPDATE part_spot SET label = ? WHERE page_id = ? AND label = ?').run(to, m.page_id, from).changes);
    }
    pruneRunners(db, kitId);
    return { moved: moves.length, spots, moves };
  });
}

// Runners that no step uses any more and nobody confirmed are leftovers of an earlier import.
function pruneRunners(db, kitId) {
  db.prepare(
    `DELETE FROM runner WHERE kit_id = ? AND confirmed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM step_part sp WHERE sp.runner_id = runner.id)
       AND NOT EXISTS (SELECT 1 FROM part_note pn WHERE pn.runner_id = runner.id)`,
  ).run(kitId);
}

// asIs: checked data (a share file) — keep the part names, no repair of model slips
export function importParts(db, kitId, json, { asIs = false } = {}) {
  const kit = getKit(db, kitId);
  if (!kit) throw fail(404, 'not found');
  const r = validateResult(kit, 'parts', json);
  if (!r.ok) throw fail(400, `검증 오류 ${r.errors.length}개가 있어 저장하지 않았습니다`, { errors: r.errors });

  return tx(db, () => {
    const now = nowIso();
    const jobId = Number(
      db.prepare("INSERT INTO parse_job (kit_id, kind, status, raw_json, created_at, imported_at) VALUES (?, 'parts', 'imported', ?, ?, ?)")
        .run(kitId, JSON.stringify(r.data), now, now).lastInsertRowid,
    );
    const pages = r.data.pages.map((pg) => {
      const doc = kit.documents[(pg.doc ?? 1) - 1];
      return { pg, doc, page: doc.pages[pg.page - 1] };
    });
    // a step is identified by document + step number (each product numbers its own steps)
    const key = (docId, no) => `${docId}|${no}`;
    const newKeys = new Set(pages.flatMap(({ pg, doc }) => pg.steps.map((s) => key(doc.id, s.step.trim()))));

    // Completion is keyed by step: a re-read of the same page keeps what was already built.
    const old = db.prepare(
      `SELECT s.id, s.step_no, s.page_id, p.document_id AS doc, sp.completed, sp.completed_at FROM assembly_step s
       LEFT JOIN page p ON p.id = s.page_id LEFT JOIN step_progress sp ON sp.step_id = s.id WHERE s.kit_id = ?`,
    ).all(kitId);
    // Only the steps of the pages being imported are replaced. A step with the same number on another page
    // stays (the validator warns about it): a manual that reuses numbers — or a model that turned side-strip
    // chapter marks into "01-1" on every page — once wiped 164 steps of other pages here (천막, 2026-11-27).
    const pageIds = new Set(pages.map(({ page }) => page.id));
    const replaced = old.filter((s) => pageIds.has(s.page_id));
    const doneByKey = new Map(replaced.filter((s) => s.completed).map((s) => [key(s.doc, s.step_no), s.completed_at]));
    const del = db.prepare('DELETE FROM assembly_step WHERE id = ?');
    for (const s of replaced) del.run(s.id);

    const stats = { pages: pages.length, steps: 0, parts: 0, keptDone: 0, lostDone: 0, removed: 0 };
    const gone = replaced.filter((s) => !newKeys.has(key(s.doc, s.step_no)));
    stats.removed = gone.length;
    stats.lostDone = gone.filter((s) => s.completed).length;

    const known = asIs ? undefined : knownRunners(db, kitId, pages);
    const upSection = db.prepare(
      `INSERT INTO assembly_section (kit_id, document_id, section, title, runners, page_id) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (document_id, section) DO UPDATE SET title = excluded.title, runners = excluded.runners, page_id = excluded.page_id`,
    );
    const insStep = db.prepare('INSERT INTO assembly_step (kit_id, page_id, section, step_no, repeat, seq, x, y) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insDone = db.prepare('INSERT INTO step_progress (step_id, completed, completed_at) VALUES (?, 1, ?)');

    for (const { pg, doc, page } of pages) {
      for (const s of pg.sections ?? []) {
        const runners = (s.runners ?? []).map((x) => x.trim().toUpperCase());
        upSection.run(kitId, doc.id, s.section.trim(), s.title?.trim() || null, s.runners ? JSON.stringify(runners) : null, page.id);
      }
    }
    for (const { pg, doc, page } of pages) {
      const listed = asIs ? null : listedRunners(db, doc.id, page.page_no);
      pg.steps.forEach((st, i) => {
        const no = st.step.trim();
        const hasPos = in01(st.x) && in01(st.y);
        const stepId = Number(insStep.run(kitId, page.id, sectionOf(no), no, st.repeat ?? 1, i, hasPos ? st.x : null, hasPos ? st.y : null).lastInsertRowid);
        insertStepParts(db, kitId, stepId, st.parts, known, listed);
        if (doneByKey.has(key(doc.id, no))) {
          insDone.run(stepId, doneByKey.get(key(doc.id, no)) ?? now);
          stats.keptDone++;
        }
        stats.steps++;
        stats.parts += st.parts.length;
      });
    }
    rehomeRunners(db, kitId);
    db.prepare("UPDATE kit SET parts_parse_status = 'imported', updated_at = ? WHERE id = ?").run(now, kitId);
    return { jobId, ...stats, warnings: r.warnings };
  });
}

// "13-3 이어서" steps (panels with no printed number, see ai/pipeline.js) are shown folded into the step they
// continue: the nearest earlier step of the same document that is not a continuation itself. They stay
// separate rows in the database, so a page can still be re-read on its own and part positions stay per page.
// steps: in reading order (document, page, seq). Returns Map(continuation id → parent step).
export const isContinuationStep = (no) => / ?이어서( \d+)?$/.test(String(no));
function foldContinuations(steps) {
  const parentOf = new Map();
  const last = new Map(); // document id → last visible step
  for (const s of steps) {
    const p = last.get(s.document_id);
    if (isContinuationStep(s.step_no) && p) parentOf.set(s.id, p);
    else last.set(s.document_id, s);
  }
  return parentOf;
}
const STEP_ORDER_SQL = `SELECT s.id, s.step_no, d.id AS document_id FROM assembly_step s
  LEFT JOIN page p ON p.id = s.page_id LEFT JOIN document d ON d.id = p.document_id
  WHERE s.kit_id = ? ORDER BY p.id IS NULL, d.seq, p.page_no, s.seq, s.id`;

// Everything the viewer and the runner panel need, with usage computed.
export function getParts(db, kitId) {
  const kit = db.prepare('SELECT parts_parse_status FROM kit WHERE id = ?').get(kitId);
  if (!kit) return null;
  const steps = db.prepare(
    `SELECT s.id, s.page_id, s.section, s.step_no, s.repeat, s.x, s.y, COALESCE(sp.completed, 0) AS completed, sp.completed_at,
            d.id AS document_id, d.seq AS doc_seq, d.title AS doc_title
     FROM assembly_step s
     LEFT JOIN page p ON p.id = s.page_id LEFT JOIN document d ON d.id = p.document_id
     LEFT JOIN step_progress sp ON sp.step_id = s.id
     WHERE s.kit_id = ? ORDER BY p.id IS NULL, d.seq, p.page_no, s.seq, s.id`,
  ).all(kitId);
  const rows = db.prepare(
    `SELECT sp.step_id, sp.runner_id, sp.part_no, sp.qty, r.name AS runner FROM step_part sp
     JOIN runner r ON r.id = sp.runner_id JOIN assembly_step s ON s.id = sp.step_id
     WHERE s.kit_id = ? ORDER BY sp.id`,
  ).all(kitId);
  const runnerRows = db.prepare(
    'SELECT r.id, r.name, r.document_id, d.seq AS doc_seq, d.title AS doc_title, r.copies, r.confirmed_max, r.confirmed_at FROM runner r LEFT JOIN document d ON d.id = r.document_id WHERE r.kit_id = ?',
  ).all(kitId);
  const notes = db.prepare('SELECT pn.runner_id, pn.part_no, pn.status FROM part_note pn JOIN runner r ON r.id = pn.runner_id WHERE r.kit_id = ?').all(kitId);
  const sections = db.prepare('SELECT document_id, section, title, runners, page_id FROM assembly_section WHERE kit_id = ?').all(kitId)
    .map((s) => ({ ...s, runners: s.runners ? JSON.parse(s.runners) : null }))
    .sort((a, b) => naturalCmp(a.section, b.section));
  const job = db.prepare("SELECT id, status, imported_at, reviewed_at FROM parse_job WHERE kit_id = ? AND kind = 'parts' ORDER BY id DESC LIMIT 1").get(kitId);
  // printed positions of parts ("page|label" → [{x, y}]) and the pages that were searched
  const spots = new Map();
  const searched = new Set();
  for (const r of db.prepare(
    `SELECT p.id AS page_id, p.spots_at, ps.id, ps.label, ps.x, ps.y, ps.manual FROM page p JOIN document d ON d.id = p.document_id
     LEFT JOIN part_spot ps ON ps.page_id = p.id WHERE d.kit_id = ? AND (p.spots_at IS NOT NULL OR ps.id IS NOT NULL) ORDER BY ps.y, ps.x`,
  ).all(kitId)) {
    if (r.spots_at) searched.add(r.page_id);
    if (r.label == null) continue;
    const k = `${r.page_id}|${r.label}`;
    if (!spots.has(k)) spots.set(k, []);
    spots.get(k).push({ id: r.id, x: r.x, y: r.y, manual: !!r.manual });
  }

  const stepById = new Map(steps.map((s, i) => [s.id, Object.assign(s, { order: i, parts: [], located: searched.has(s.page_id) })]));
  const parentOf = foldContinuations(steps);
  const visibleId = (id) => parentOf.get(id)?.id ?? id;
  const runners = new Map(runnerRows.map((r) => [r.id, { ...r, partsMap: new Map(), notes: new Map() }]));
  for (const n of notes) runners.get(n.runner_id)?.notes.set(n.part_no, n.status);
  for (const row of rows) {
    const step = stepById.get(row.step_id);
    const r = runners.get(row.runner_id);
    // spots: where it is printed on the step's page; [] on a searched page = the AI did not find it
    // (a person may have placed one on a page the AI never searched)
    const where = spots.get(`${step.page_id}|${partLabel(row.runner, row.part_no)}`) ?? (step.located ? [] : null);
    // stepId / pageId: the row the part belongs to and the page it is printed on (differs from the shown step
    // for a folded continuation — editing a step's part list only ever touches its own parts)
    step.parts.push({ runner: row.runner, runnerId: row.runner_id, partNo: row.part_no, qty: row.qty, spots: where, stepId: step.id, pageId: step.page_id });
    const need = row.qty * step.repeat;
    const p = r.partsMap.get(row.part_no) ?? { partNo: row.part_no, needed: 0, used: 0, steps: [] };
    p.needed += need;
    if (step.completed) p.used += need;
    if (!p.steps.includes(visibleId(step.id))) p.steps.push(visibleId(step.id));
    r.partsMap.set(row.part_no, p);
  }
  // fold: the shown step lists its continuations' parts too (×N of the continuation folded into qty) and is
  // done only when all of them are (setStepDone checks them together)
  for (const [cid, parent] of parentOf) {
    const c = stepById.get(cid);
    parent.parts.push(...c.parts.map((p) => ({ ...p, qty: p.qty * c.repeat, rowQty: p.qty })));
    parent.completed = parent.completed && c.completed ? 1 : 0;
    (parent.continuations ??= []).push(cid);
  }

  const runnerList = [...runners.values()].map((r) => {
    const parts = [...r.partsMap.values()].sort((a, b) => a.partNo - b.partNo);
    for (const p of parts) {
      p.manual = r.notes.get(p.partNo) === 'used_manual';
      p.done = p.manual || p.used >= p.needed;
    }
    const accMax = parts.length ? parts[parts.length - 1].partNo : 0;
    const max = Math.max(accMax, r.confirmed_max ?? 0);
    const have = new Set(parts.map((p) => p.partNo));
    const spares = [];
    const gaps = [];
    for (let n = 1; n <= max; n++) {
      if (have.has(n)) continue;
      if (r.notes.get(n) === 'spare') spares.push(n);
      else gaps.push(n);
    }
    const doneCount = parts.filter((p) => p.done).length;
    const complete = parts.length > 0 && doneCount === parts.length;
    const lastStep = parts.flatMap((p) => p.steps).map((id) => stepById.get(id)).sort((a, b) => b.order - a.order)[0];
    return {
      id: r.id,
      name: r.name,
      documentId: r.document_id, // null = shared by the kit
      docSeq: r.doc_seq ?? null,
      docTitle: r.doc_title ?? null,
      copies: r.copies,
      confirmedMax: r.confirmed_max,
      confirmedAt: r.confirmed_at,
      accumulatedMax: accMax,
      max,
      parts: parts.map(({ partNo, needed, used, done, manual, steps: s }) => ({ partNo, needed, used, done, manual, steps: s })),
      total: parts.length,
      done: doneCount,
      gaps,
      spares,
      lastStepId: lastStep?.id ?? null,
      // yes = confirmed by a person; provisional = all accumulated parts used but nobody checked the runner
      discard: complete && !gaps.length ? (r.confirmed_at ? 'yes' : 'provisional') : null,
    };
  }).sort((a, b) => (a.docSeq ?? 0) - (b.docSeq ?? 0) || naturalCmp(a.name, b.name));

  const shown = steps.filter((s) => !parentOf.has(s.id));
  const done = shown.filter((s) => s.completed).length;
  return {
    status: kit.parts_parse_status,
    job: job ?? null,
    sections,
    steps: shown.map(({ order, ...s }) => s),
    runners: runnerList,
    progress: { steps: shown.length, done, next: shown.find((s) => !s.completed)?.id ?? null },
  };
}

const kitOfStep = (db, id) => db.prepare('SELECT kit_id FROM assembly_step WHERE id = ?').get(id)?.kit_id;
const kitOfRunner = (db, id) => db.prepare('SELECT kit_id FROM runner WHERE id = ?').get(id)?.kit_id;

export function setStepDone(db, stepId, completed) {
  const kitId = kitOfStep(db, stepId);
  if (!kitId) throw fail(404, 'not found');
  // a step and the "이어서" continuations folded into it are checked off together
  const parentOf = foldContinuations(db.prepare(STEP_ORDER_SQL).all(kitId));
  const ids = [stepId, ...[...parentOf].filter(([, p]) => p.id === stepId).map(([cid]) => cid)];
  tx(db, () => {
    const now = nowIso();
    for (const id of ids) {
      if (completed) {
        db.prepare(
          `INSERT INTO step_progress (step_id, completed, completed_at) VALUES (?, 1, ?)
           ON CONFLICT (step_id) DO UPDATE SET completed = 1, completed_at = excluded.completed_at`,
        ).run(id, now);
      } else db.prepare('DELETE FROM step_progress WHERE step_id = ?').run(id);
    }
  });
  return getParts(db, kitId);
}

// Review edits of one step: number, repeat, parts (full list of strings), label position.
export function updateStep(db, stepId, p) {
  const kitId = kitOfStep(db, stepId);
  if (!kitId) throw fail(404, 'not found');
  return tx(db, () => {
    if (p.step !== undefined) {
      const no = String(p.step).trim();
      if (!no) throw fail(400, '단계 번호가 필요합니다');
      db.prepare('UPDATE assembly_step SET step_no = ?, section = ? WHERE id = ?').run(no, sectionOf(no), stepId);
    }
    if (p.repeat !== undefined) {
      if (!Number.isInteger(p.repeat) || p.repeat < 1 || p.repeat > 99) throw fail(400, 'repeat는 1~99 정수여야 합니다');
      db.prepare('UPDATE assembly_step SET repeat = ? WHERE id = ?').run(p.repeat, stepId);
    }
    if (p.x !== undefined || p.y !== undefined) {
      if (!in01(p.x) || !in01(p.y)) throw fail(400, 'x, y는 0~1 숫자여야 합니다');
      db.prepare('UPDATE assembly_step SET x = ?, y = ? WHERE id = ?').run(p.x, p.y, stepId);
    }
    if (p.parts !== undefined) {
      if (!Array.isArray(p.parts)) throw fail(400, 'parts는 배열이어야 합니다');
      db.prepare('DELETE FROM step_part WHERE step_id = ?').run(stepId);
      insertStepParts(db, kitId, stepId, p.parts, knownRunners(db, kitId));
      rehomeRunners(db, kitId);
    }
    return getParts(db, kitId);
  });
}

export function deleteStep(db, stepId) {
  const kitId = kitOfStep(db, stepId);
  if (!kitId) throw fail(404, 'not found');
  return tx(db, () => {
    db.prepare('DELETE FROM assembly_step WHERE id = ?').run(stepId);
    rehomeRunners(db, kitId);
    return getParts(db, kitId);
  });
}

// status: 'spare' (a gap that is really a spare/unused part) | 'used_manual' (cut early) | null (clear)
export function setPartNote(db, runnerId, partNo, status) {
  const kitId = kitOfRunner(db, runnerId);
  if (!kitId) throw fail(404, 'not found');
  if (!Number.isInteger(partNo) || partNo < 1) throw fail(400, '부품 번호가 올바르지 않습니다');
  if (status === null) db.prepare('DELETE FROM part_note WHERE runner_id = ? AND part_no = ?').run(runnerId, partNo);
  else if (['spare', 'used_manual'].includes(status)) {
    db.prepare(
      `INSERT INTO part_note (runner_id, part_no, status) VALUES (?, ?, ?)
       ON CONFLICT (runner_id, part_no) DO UPDATE SET status = excluded.status`,
    ).run(runnerId, partNo, status);
  } else throw fail(400, 'status는 spare | used_manual | null');
  return getParts(db, kitId);
}

// A person looked at the real runner: max = its real highest part number (may be above what the AI found).
export function confirmRunner(db, runnerId, max) {
  const kitId = kitOfRunner(db, runnerId);
  if (!kitId) throw fail(404, 'not found');
  if (max === null) db.prepare('UPDATE runner SET confirmed_max = NULL, confirmed_at = NULL WHERE id = ?').run(runnerId);
  else {
    if (!Number.isInteger(max) || max < 1 || max > 999) throw fail(400, '최대 번호는 1~999 정수여야 합니다');
    db.prepare('UPDATE runner SET confirmed_max = ?, confirmed_at = ? WHERE id = ?').run(max, nowIso(), runnerId);
  }
  return getParts(db, kitId);
}

// Labels of the parts the steps on one page use (what to look for on that page).
export function pageStepLabels(db, pageId) {
  const rows = db.prepare(
    'SELECT DISTINCT r.name, sp.part_no FROM step_part sp JOIN assembly_step s ON s.id = sp.step_id JOIN runner r ON r.id = sp.runner_id WHERE s.page_id = ?',
  ).all(pageId);
  return rows.map((r) => partLabel(r.name, r.part_no)).sort(naturalCmp);
}

// Replace a page's part positions (local AI "부품 위치"). spots: [{ label, x, y }] with x, y in 0..1.
export function savePartSpots(db, pageId, spots) {
  return tx(db, () => {
    // labels a person fixed on this page keep their spots; the AI answer for them is dropped
    db.prepare('DELETE FROM part_spot WHERE page_id = ? AND manual = 0').run(pageId);
    const kept = new Set(db.prepare('SELECT DISTINCT label FROM part_spot WHERE page_id = ?').all(pageId).map((r) => r.label));
    const ins = db.prepare('INSERT INTO part_spot (page_id, label, x, y) VALUES (?, ?, ?, ?)');
    let n = 0;
    for (const s of spots) {
      const p = parsePart(s.label);
      if (!p || !in01(s.x) || !in01(s.y)) continue;
      const label = partLabel(p.runner, p.partNo);
      if (kept.has(label)) continue;
      ins.run(pageId, label, s.x, s.y);
      n++;
    }
    db.prepare('UPDATE page SET spots_at = ? WHERE id = ?').run(nowIso(), pageId);
    return n;
  });
}

// ---- part positions fixed by hand (build mode: drag the yellow ring, add, delete) ----
// Any edit marks every spot of that label on that page as manual: the person has looked at it, so a
// re-run of the AI leaves the label alone (a deleted wrong print does not come back).
const pageKit = (db, pageId) => db.prepare('SELECT d.kit_id FROM page p JOIN document d ON d.id = p.document_id WHERE p.id = ?').get(pageId)?.kit_id;
const touchLabel = (db, pageId, label) => db.prepare('UPDATE part_spot SET manual = 1 WHERE page_id = ? AND label = ?').run(pageId, label);
function spotRow(db, id) {
  const r = db.prepare('SELECT id, page_id, label FROM part_spot WHERE id = ?').get(id);
  if (!r) throw fail(404, '위치를 찾을 수 없습니다');
  return r;
}
export function addPartSpot(db, pageId, { label, x, y } = {}) {
  const kitId = pageKit(db, pageId);
  if (kitId == null) throw fail(404, '쪽을 찾을 수 없습니다');
  const p = parsePart(String(label ?? ''));
  if (!p) throw fail(400, '부품 표기가 올바르지 않습니다');
  if (!in01(x) || !in01(y)) throw fail(400, 'x, y는 0~1 숫자여야 합니다');
  const canon = partLabel(p.runner, p.partNo);
  const spotId = tx(db, () => {
    const id = Number(db.prepare('INSERT INTO part_spot (page_id, label, x, y, manual) VALUES (?, ?, ?, ?, 1)').run(pageId, canon, x, y).lastInsertRowid);
    touchLabel(db, pageId, canon);
    return id;
  });
  return { ...getParts(db, kitId), spotId };
}
export function movePartSpot(db, id, { x, y } = {}) {
  if (!in01(x) || !in01(y)) throw fail(400, 'x, y는 0~1 숫자여야 합니다');
  const r = spotRow(db, id);
  tx(db, () => {
    db.prepare('UPDATE part_spot SET x = ?, y = ? WHERE id = ?').run(x, y, id);
    touchLabel(db, r.page_id, r.label);
  });
  return getParts(db, pageKit(db, r.page_id));
}
export function deletePartSpot(db, id) {
  const r = spotRow(db, id);
  tx(db, () => {
    db.prepare('DELETE FROM part_spot WHERE id = ?').run(id);
    touchLabel(db, r.page_id, r.label);
  });
  return getParts(db, pageKit(db, r.page_id));
}

export function reviewParts(db, kitId) {
  if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(kitId)) throw fail(404, 'not found');
  return tx(db, () => {
    const now = nowIso();
    const job = db.prepare("SELECT id FROM parse_job WHERE kit_id = ? AND kind = 'parts' ORDER BY id DESC LIMIT 1").get(kitId);
    if (job) db.prepare("UPDATE parse_job SET status = 'reviewed', reviewed_at = ? WHERE id = ?").run(now, job.id);
    db.prepare("UPDATE kit SET parts_parse_status = 'reviewed', updated_at = ? WHERE id = ?").run(now, kitId);
    return getParts(db, kitId);
  });
}
