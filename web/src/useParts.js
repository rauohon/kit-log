// Parts / assembly state for the viewer: steps (with label positions), runners with computed
// usage, and the actions. Every server action returns the whole recomputed parts state.
import { ref, computed } from 'vue';
import { api } from './api.js';

// part label as printed in the JSON: runner names with a digit use "-" (D1-3), others don't (A13)
export const partLabel = (runner, no) => (/^[A-Z]+$/.test(runner) ? `${runner}${no}` : `${runner}-${no}`);
// A shown step can carry the parts of "이어서" continuations folded into it (server parts.js): p.stepId is the
// row a part belongs to, p.pageId the page it is printed on, p.rowQty its count in that row.
export const ownsPart = (step, p) => (p.stepId ?? step.id) === step.id;
// the step's own part list, for editing it (never the folded continuation parts)
export const stepPartsList = (step) => step.parts.filter((p) => ownsPart(step, p)).flatMap((p) => Array(p.qty).fill(partLabel(p.runner, p.partNo)));

export function useParts(kitId, { itemIndexOfPage, current, lineRel }) {
  const data = ref({ status: 'none', job: null, sections: [], steps: [], runners: [], progress: { steps: 0, done: 0, next: null } });
  const error = ref('');
  const selectedStepId = ref(null);

  const steps = computed(() => data.value.steps);
  const hasSteps = computed(() => steps.value.length > 0);
  const stepById = computed(() => new Map(steps.value.map((s) => [s.id, s])));
  const stepsByPage = computed(() => {
    const m = new Map();
    for (const s of steps.value) {
      if (s.page_id == null || s.x == null) continue;
      if (!m.has(s.page_id)) m.set(s.page_id, []);
      m.get(s.page_id).push(s);
    }
    return m;
  });

  // The step being looked at: on the current page, the last one whose label is above the
  // "current" line (one third down the stage); otherwise the last step of an earlier page.
  // Without a label position (older results), the step's place in the page's reading order
  // stands in for its height: 3 steps on a page → 0, 1/3, 2/3.
  const approxY = computed(() => {
    const perPage = new Map();
    for (const s of steps.value) {
      if (!perPage.has(s.page_id)) perPage.set(s.page_id, []);
      perPage.get(s.page_id).push(s);
    }
    const m = new Map();
    for (const list of perPage.values()) list.forEach((s, i) => m.set(s.id, s.y ?? i / list.length));
    return m;
  });
  const currentStep = computed(() => {
    let best = null;
    for (const s of steps.value) {
      const idx = itemIndexOfPage(s.page_id);
      if (idx == null) continue;
      if (idx < current.value) best = s;
      else if (idx === current.value && approxY.value.get(s.id) <= lineRel.value + 0.02) best = s;
    }
    return best;
  });
  const selectedStep = computed(() => stepById.value.get(selectedStepId.value) ?? null);
  // a whole section picked from the step list (its parts summed up, for cutting them all at once)
  const selectedSectionKey = ref(null);
  const nextStep = computed(() => stepById.value.get(data.value.progress.next) ?? null);

  // A kit can bundle several products, each numbering its own steps (01-1 in the main kit and in the
  // aftermarket parts) → name steps with their document when more than one document has steps.
  const multiDoc = computed(() => new Set(steps.value.map((s) => s.document_id)).size > 1);
  const stepName = (s) => (s ? (multiDoc.value ? `문서${s.doc_seq} ${s.step_no}` : s.step_no) : '?');

  // steps grouped by document and section, with the section title from the manual when there is one
  const groups = computed(() => {
    const titles = new Map(data.value.sections.map((s) => [`${s.document_id}|${s.section}`, s.title]));
    const out = [];
    for (const s of steps.value) {
      const key = `${s.document_id}|${s.section ?? ''}`;
      let g = out[out.length - 1];
      if (!g || g.key !== key) {
        const docHead = multiDoc.value && (!g || g.documentId !== s.document_id) ? `문서 ${s.doc_seq} · ${s.doc_title}` : null;
        out.push((g = { key, documentId: s.document_id, docHead, section: s.section ?? '', title: titles.get(key) ?? null, steps: [] }));
      }
      g.steps.push(s);
    }
    return out;
  });
  const selectedSection = computed(() => groups.value.find((g) => g.key === selectedSectionKey.value) ?? null);

  // Parts a section needs, summed over its steps (qty × repeat), grouped by runner.
  // A part counts as done when every step of the section that uses it is done, or it was cut early.
  const runnerById = computed(() => new Map(data.value.runners.map((r) => [r.id, r])));
  function sectionParts(g) {
    const byRunner = new Map();
    for (const s of g.steps) {
      for (const p of s.parts) {
        if (!byRunner.has(p.runnerId)) byRunner.set(p.runnerId, { runnerId: p.runnerId, runner: p.runner, parts: new Map() });
        const m = byRunner.get(p.runnerId).parts;
        const e = m.get(p.partNo) ?? { partNo: p.partNo, need: 0, used: 0 };
        e.need += p.qty * s.repeat;
        if (s.completed) e.used += p.qty * s.repeat;
        m.set(p.partNo, e);
      }
    }
    return [...byRunner.values()]
      .map((r) => {
        const manual = new Set((runnerById.value.get(r.runnerId)?.parts ?? []).filter((x) => x.manual).map((x) => x.partNo));
        const parts = [...r.parts.values()].sort((a, b) => a.partNo - b.partNo).map((e) => ({ ...e, done: e.used >= e.need || manual.has(e.partNo) }));
        return { ...r, parts, pieces: parts.reduce((n, e) => n + e.need, 0) };
      })
      .sort((a, b) => a.runner.localeCompare(b.runner, 'en', { numeric: true }));
  }

  // runners grouped by parts scope: shared by the kit, or a document that is another product
  const runnerGroups = computed(() => {
    const out = [];
    for (const r of data.value.runners) {
      const key = r.documentId ?? 'kit';
      let g = out.find((x) => x.key === key);
      if (!g) out.push((g = { key, head: r.documentId ? `문서 ${r.docSeq} · ${r.docTitle}` : null, runners: [] }));
      g.runners.push(r);
    }
    if (out.length > 1 && !out[0].head) out[0].head = '본체 (공용)';
    return out;
  });

  async function run(fn) {
    error.value = '';
    try {
      const r = await fn();
      if (r) data.value = r;
      return true;
    } catch (e) {
      error.value = e.message;
      return false;
    }
  }
  const load = () => run(() => api.parts(kitId));
  function toggleDone(step) {
    const next = !step.completed;
    step.completed = next ? 1 : 0; // optimistic; the response recomputes runners
    return run(() => api.setStepDone(step.id, next)).then((ok) => ok || (step.completed = next ? 0 : 1));
  }
  const updateStep = (step, patch) => run(() => api.updateStep(step.id, patch));
  const moveStep = (step, x, y) => {
    Object.assign(step, { x, y });
    return updateStep(step, { x, y });
  };
  const deleteStep = (step) => run(() => api.deleteStep(step.id)).then((ok) => ok && selectedStepId.value === step.id && (selectedStepId.value = null));
  const setNote = (runner, partNo, status) => run(() => api.setPartNote(runner.id, partNo, status));
  const confirmRunner = (runner, max) => run(() => api.confirmRunner(runner.id, max));
  const review = () => run(() => api.reviewParts(kitId));
  // a gap judged "missing": the part really is used, in this step
  const addPartToStep = (step, label) => updateStep(step, { parts: [...stepPartsList(step), label] });

  // part positions fixed by hand (the yellow ring in the viewer); addSpot resolves to the new spot id
  async function addSpot(pageId, label, x, y) {
    let id = null;
    await run(async () => {
      const r = await api.addPartSpot(pageId, { label, x, y });
      id = r.spotId;
      return r;
    });
    return id;
  }
  const moveSpot = (id, x, y) => run(() => api.movePartSpot(id, { x, y }));
  const deleteSpot = (id) => run(() => api.deletePartSpot(id));

  return {
    addSpot, moveSpot, deleteSpot,
    selectedSectionKey, selectedSection, sectionParts,
    data, error, selectedStepId, steps, hasSteps, stepById, stepsByPage, currentStep, selectedStep, nextStep, groups, runnerGroups, multiDoc, stepName,
    load, toggleDone, updateStep, moveStep, deleteStep, setNote, confirmRunner, review, addPartToStep,
  };
}
