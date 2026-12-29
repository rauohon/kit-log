<script setup>
// Continuous vertical scroll through every page of every document of the kit.
// Only pages near the viewport are actually rendered (152-page manuals exist); the rest
// are placeholders with the right size so the scrollbar and positions stay correct.
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { hasRole, withRole, ROLE_LABEL } from '../roles.js';
import { api, PARSE_LABEL } from '../api.js';
import { releaseAllExcept } from '../pdf.js';
import PageCanvas from '../components/PageCanvas.vue';
import DecalLayer from '../components/DecalLayer.vue';
import StepLayer from '../components/StepLayer.vue';
import PartsPanel from '../components/PartsPanel.vue';
import { useParts, partLabel } from '../useParts.js';
import { renderPageImage, exportFileName, download, FORMATS } from '../exporter.js';

const props = defineProps({ id: Number });
const route = useRoute();
const router = useRouter();

const kit = ref(null);
const error = ref('');
const stage = ref(null);
const stageSize = ref({ w: 800, h: 600 });
const current = ref(0); // index into items
const lineRel = ref(0); // where the "current" line crosses the current page, 0..1 (for the current step)
const near = ref(new Set()); // item keys close to the viewport → rendered

// Zoom is relative to "fit width" (100% = each page's width fills the stage).
const zoom = ref({ mode: 'width', factor: 1 });
const PAD = 12; // keep in sync with .stage-inner padding

// page list on the left can be hidden for a bigger manual area (remembered per browser)
// ?side=0 (kit list "보기") starts with it folded without changing the remembered choice
const showSide = ref(route.query.side === '0' ? false : (() => { try { return localStorage.getItem('kitlog:viewer:side') !== '0'; } catch { return true; } })());
watch(showSide, (v) => { try { localStorage.setItem('kitlog:viewer:side', v ? '1' : '0'); } catch {} });
// notes drawn on top of the PDF in another app: the button shows once a page with notes was drawn,
// the choice is remembered per kit
const notesKey = `kitlog:viewer:notes:${props.id}`;
const kitHasNotes = ref(false);
const showNotes = ref((() => { try { return localStorage.getItem(notesKey) !== '0'; } catch { return true; } })());
watch(showNotes, (v) => { try { localStorage.setItem(notesKey, v ? '1' : '0'); } catch {} });
const MIN_F = 0.2;
const MAX_F = 8;

const items = computed(() =>
  (kit.value?.documents ?? []).flatMap((d, di) =>
    d.pages.map((p, pi) => ({ key: `${d.id}:${p.page_no}`, doc: d, di, page: p, pi, firstOfDoc: pi === 0 })),
  ),
);
const cur = computed(() => items.value[current.value]);

function scaleFor(p) {
  const fitW = (stageSize.value.w - PAD * 2) / p.width;
  if (zoom.value.mode === 'page') return Math.max(0.01, Math.min(fitW, (stageSize.value.h - PAD * 2) / p.height));
  return Math.max(0.01, fitW * (zoom.value.mode === 'width' ? 1 : zoom.value.factor));
}
const percent = computed(() => {
  if (!cur.value) return 100;
  const p = cur.value.page;
  return Math.round((scaleFor(p) / ((stageSize.value.w - PAD * 2) / p.width)) * 100);
});

// ---- position memory ----
const storeKey = () => `kitlog:viewer:${props.id}`;
function remember() {
  try {
    localStorage.setItem(storeKey(), JSON.stringify({ doc: cur.value?.doc.id, page: cur.value?.page.page_no }));
  } catch {}
}
function recall() {
  try {
    return JSON.parse(localStorage.getItem(storeKey()) || 'null');
  } catch {
    return null;
  }
}
const indexOf = (docId, pageNo) => items.value.findIndex((it) => it.doc.id === docId && it.page.page_no === pageNo);

// ---- element lookup / scrolling ----
const pageEls = new Map(); // key -> element
// One stable ref callback per page: an inline arrow would be a new function on every render,
// and Vue would call old(null)/new(el) each time, which can drop the element from the map.
const refFns = new Map();
const pageRef = (key) => {
  if (!refFns.has(key)) refFns.set(key, (el) => setPageEl(key, el));
  return refFns.get(key);
};
function setPageEl(key, el) {
  if (el && pageEls.get(key) === el) return;
  if (el) {
    pageEls.set(key, el);
    io?.observe(el);
  } else {
    const old = pageEls.get(key);
    if (old) io?.unobserve(old);
    pageEls.delete(key);
  }
}
function scrollToIndex(i, behavior = 'auto') {
  const it = items.value[i];
  const el = it && pageEls.get(it.key);
  if (!el || !stage.value) return;
  stage.value.scrollTo({ top: el.offsetTop - PAD, behavior });
  current.value = i;
}

// The current page is the one crossing a line one third down the stage.
function updateCurrent() {
  const el = stage.value;
  if (!el) return;
  const line = el.scrollTop + el.clientHeight / 3;
  let best = current.value;
  for (let i = 0; i < items.value.length; i++) {
    const pe = pageEls.get(items.value[i].key);
    if (!pe) continue;
    if (pe.offsetTop <= line) best = i;
    else break;
  }
  current.value = best;
  const pe = items.value[best] && pageEls.get(items.value[best].key);
  lineRel.value = pe ? (line - pe.offsetTop) / Math.max(1, pe.offsetHeight) : 0;
}
let raf = 0;
let settle = 0;
function onScroll() {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(updateCurrent);
  clearTimeout(settle);
  settle = setTimeout(syncUrl, 250);
}
function syncUrl() {
  if (!cur.value) return;
  router.replace({ query: { doc: cur.value.doc.id, page: cur.value.page.page_no, ...(mode.value !== 'view' && { mode: mode.value }) } });
  remember();
}
watch(current, () => nextTick(() => document.querySelector('.pages .current')?.scrollIntoView({ block: 'nearest' })));

// ---- render window ----
let io = null;
function makeObserver() {
  io = new IntersectionObserver(
    (entries) => {
      const s = new Set(near.value);
      for (const e of entries) {
        const key = e.target.dataset.key;
        e.isIntersecting ? s.add(key) : s.delete(key);
      }
      near.value = s;
    },
    { root: stage.value, rootMargin: '150% 0px' },
  );
  for (const el of pageEls.values()) io.observe(el);
}

// ---- decals: review (fix AI positions) and work (blue slashes) ----
const MODES = { view: '보기', review: '데칼 검수', work: '데칼 작업', build: '조립' };
const mode = ref(MODES[route.query.mode] ? route.query.mode : 'view');
const tool = ref(''); // '' | add (review) | slash (work)
const decals = ref({ status: 'none', job: null, locations: [], marks: [] });
const selectedId = ref(null);
const decalError = ref('');
const EMPTY = Object.freeze([]);
watch(mode, () => {
  tool.value = '';
  syncUrl();
});

function groupByPage(list) {
  const m = new Map();
  for (const x of list) {
    if (!m.has(x.page_id)) m.set(x.page_id, []);
    m.get(x.page_id).push(x);
  }
  return m;
}
const locsByPage = computed(() => groupByPage(decals.value.locations));
const marksByPage = computed(() => groupByPage(decals.value.marks));
const itemByPage = computed(() => new Map(items.value.map((it, i) => [it.page.id, i])));
const selected = computed(() => decals.value.locations.find((l) => l.id === selectedId.value) ?? null);
const progress = computed(() => {
  let total = 0;
  let done = 0;
  for (const l of decals.value.locations) {
    total += l.count;
    done += l.done;
  }
  return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
});
const showLayer = (it) =>
  near.value.has(it.key) && (locsByPage.value.has(it.page.id) || marksByPage.value.has(it.page.id) || (!!tool.value && mode.value !== 'view'));
const slotW = (it) => Math.round(it.page.width * scaleFor(it.page));
const slotH = (it) => Math.round(it.page.height * scaleFor(it.page));

// list: pages in reading order, numbers sorted inside a page
const query = ref('');
const onlyTodo = ref(false);
const numKey = (n) => {
  const m = /^(\d+)/.exec(n);
  return m ? Number(m[1]) : Infinity;
};
const groups = computed(() => {
  const q = query.value.trim();
  const out = [];
  for (const it of items.value) {
    let list = locsByPage.value.get(it.page.id);
    if (!list) continue;
    list = list.filter((l) => (!q || l.number.startsWith(q)) && (!onlyTodo.value || l.done < l.count));
    if (!list.length) continue;
    list = [...list].sort(
      (a, b) => (a.section ?? '').localeCompare(b.section ?? '') || numKey(a.number) - numKey(b.number) || a.number.localeCompare(b.number) || a.y - b.y,
    );
    out.push({ it, list });
  }
  return out;
});
function pageLabel(loc) {
  const it = items.value[itemByPage.value.get(loc.page_id)];
  if (!it) return '';
  return `${kit.value.documents.length > 1 ? it.doc.title + ' · ' : ''}${it.page.page_no}쪽`;
}
const docPrefix = (it) => (kit.value.documents.length > 1 ? `문서 ${it.di + 1} · ` : '');
function oppText(loc) {
  const byId = (id) => decals.value.locations.find((l) => l.id === id);
  const parts = [];
  if (loc.opposite_of_id && byId(loc.opposite_of_id)) parts.push(`${byId(loc.opposite_of_id).number}번의 반대쪽`);
  const rev = decals.value.locations.filter((l) => l.opposite_of_id === loc.id).map((l) => l.number);
  if (rev.length) parts.push(`반대쪽은 ${rev.join(', ')}번`);
  return parts.join(' · ');
}
watch(selectedId, (id) => nextTick(() => id && document.querySelector(`[data-loc="${id}"]`)?.scrollIntoView({ block: 'nearest' })));

// Jump within the stage: smooth only for short moves. A long smooth scroll gets cut off half way
// (seen 2026-11-18: a jump of several pages stopped after ~4000px), so far targets jump directly.
// instant: jumping to another page — a smooth scroll gets cut off while that page renders and the
// stage keeps its viewed point (a folded "이어서" part on the next page, 2026-11-27)
function scrollStageTo(top, left, { instant = false } = {}) {
  const st = stage.value;
  const far = instant || Math.abs(top - st.scrollTop) > st.clientHeight * 1.5;
  st.scrollTo({ top, ...(left != null && { left }), behavior: far ? 'auto' : 'smooth' });
}

// centre the stage on a location
function focusLoc(loc) {
  selectedId.value = loc.id;
  const it = items.value[itemByPage.value.get(loc.page_id)];
  const el = it && pageEls.get(it.key);
  const st = stage.value;
  if (!el || !st) return;
  scrollStageTo(el.offsetTop + loc.y * el.offsetHeight - st.clientHeight / 2, el.offsetLeft + loc.x * el.offsetWidth - st.clientWidth / 2);
}

// optimistic: change locally, revert on failure
async function act(fn, revert) {
  decalError.value = '';
  try {
    await fn();
  } catch (e) {
    revert?.();
    decalError.value = e.message;
  }
}
function advance(loc) {
  const prev = loc.done;
  const next = prev >= loc.count ? 0 : prev + 1;
  loc.done = next;
  act(() => api.setDecalProgress(loc.id, next), () => (loc.done = prev));
}
function moveLoc(loc, x, y) {
  const prev = { x: loc.x, y: loc.y };
  Object.assign(loc, { x, y, reviewed: 1 });
  selectedId.value = loc.id;
  act(() => api.updateDecal(loc.id, { x, y }), () => Object.assign(loc, prev));
}
function addLoc(pageId, x, y) {
  const n = window.prompt('추가할 데칼 번호', '');
  if (!n?.trim()) return;
  act(async () => {
    const loc = await api.addDecal(pageId, { number: n.trim(), x, y });
    decals.value.locations.push(loc);
    selectedId.value = loc.id;
  });
}
function editSelected(field, raw) {
  const loc = selected.value;
  if (!loc) return;
  const v = field === 'count' ? Number(raw) : String(raw).trim();
  if (field === 'number' && !v) return;
  const prev = { ...loc };
  loc[field] = field === 'section' ? v || null : v;
  if (field === 'count' && loc.done > v) loc.done = v;
  act(() => api.updateDecal(loc.id, { [field]: loc[field] }), () => Object.assign(loc, prev));
}
function deleteSelected() {
  const loc = selected.value;
  if (!loc) return;
  if (loc.done && !confirm(`${loc.number}번은 붙인 기록이 있습니다. 지울까요?`)) return;
  const arr = decals.value.locations;
  const i = arr.findIndex((l) => l.id === loc.id);
  const [removed] = arr.splice(i, 1);
  selectedId.value = null;
  act(() => api.deleteDecal(loc.id), () => arr.splice(i, 0, removed));
}
function finishReview() {
  act(async () => {
    decals.value = await api.reviewDecals(props.id);
    mode.value = 'work';
  });
}
function addMark(pageId, m) {
  act(async () => decals.value.marks.push(await api.addMark(pageId, m)));
}
function deleteMark(m) {
  const arr = decals.value.marks;
  const i = arr.findIndex((x) => x.id === m.id);
  if (i < 0) return;
  const [removed] = arr.splice(i, 1);
  act(() => api.deleteMark(m.id), () => arr.splice(i, 0, removed));
}

// ---- assembly steps / parts ----
const P = useParts(props.id, { itemIndexOfPage: (pid) => itemByPage.value.get(pid), current, lineRel });
const sideTab = ref('steps'); // steps | pages (steps only when the kit has them)
const stepsTab = computed(() => P.hasSteps.value && sideTab.value === 'steps');
function focusStep(step, { select = true } = {}) {
  if (!step) return;
  if (select) {
    P.selectedStepId.value = step.id;
    P.selectedSectionKey.value = null;
  }
  const idx = itemByPage.value.get(step.page_id);
  const it = items.value[idx];
  const el = it && pageEls.get(it.key);
  const st = stage.value;
  if (!el || !st) return;
  if (step.y == null) return scrollToIndex(idx);
  // put the step label on the "current" line (one third down)
  scrollStageTo(el.offsetTop + step.y * el.offsetHeight - st.clientHeight / 3 + 30);
}
// "where is A13?": centre the stage on where the part is printed (local AI "부품 위치") and pulse a
// yellow ring there. Clicking the same part again goes to its next print. The ring stays (dimmed)
// while the part is focused: drag it to fix the position; the bar at the bottom adds / deletes one.
// No spots -> the step itself, and the bar offers to place one by clicking the page.
const fp = ref(null); // focused part: { stepId, runnerId, partNo, label, pageId, spotId }
const pulseN = ref(0);
const picking = ref(false);
const spotError = ref('');
const fpPart = computed(() => {
  const f = fp.value;
  return (f && P.stepById.value.get(f.stepId)?.parts.find((p) => p.runnerId === f.runnerId && p.partNo === f.partNo)) ?? null;
});
const fpSpots = computed(() => fpPart.value?.spots ?? []);
const fpSpot = computed(() => fpSpots.value.find((sp) => sp.id === fp.value?.spotId) ?? null);
function closePart() {
  fp.value = null;
  picking.value = false;
  spotError.value = '';
}
function focusPart(step, part) {
  if (!step || !part) return;
  // the section summary stays open: its part chips lead here too
  P.selectedStepId.value = step.id;
  picking.value = false;
  spotError.value = '';
  const prev = fp.value;
  const same = prev && prev.stepId === step.id && prev.runnerId === part.runnerId && prev.partNo === part.partNo;
  const spots = part.spots ?? [];
  const i = same ? spots.findIndex((sp) => sp.id === prev.spotId) + 1 : 0;
  fp.value = {
    stepId: step.id, runnerId: part.runnerId, partNo: part.partNo, label: partLabel(part.runner, part.partNo),
    pageId: part.pageId ?? step.page_id, spotId: spots.length ? spots[i % spots.length].id : null, // a folded continuation part is printed on its own page
  };
  if (!spots.length) {
    // a folded "이어서" part with no known position: show its own page (where a position would be placed)
    if (part.pageId && part.pageId !== step.page_id) return scrollToIndex(itemByPage.value.get(part.pageId));
    return focusStep(step, { select: false });
  }
  goToSpot();
}
function goToSpot() {
  const sp = fpSpot.value;
  const idx = itemByPage.value.get(fp.value.pageId);
  const it = sp && items.value[idx];
  const el = it && pageEls.get(it.key);
  const st = stage.value;
  if (!el || !st) return;
  scrollStageTo(el.offsetTop + sp.y * el.offsetHeight - st.clientHeight / 2, el.offsetLeft + sp.x * el.offsetWidth - st.clientWidth / 2, { instant: idx !== current.value });
  pulseN.value++;
}
// drag the ring (pointer capture on the ring; slot-relative 0..1)
let spotPress = null;
const spotDrag = ref(null);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
function spotDown(e) {
  if (e.button !== 0) return;
  e.stopPropagation(); // no stage panning
  e.currentTarget.setPointerCapture(e.pointerId);
  spotPress = { sx: e.clientX, sy: e.clientY, moved: false, slot: e.currentTarget.closest('.slot') };
}
function spotMove(e) {
  if (!spotPress) return;
  if (!spotPress.moved && Math.hypot(e.clientX - spotPress.sx, e.clientY - spotPress.sy) < 4) return;
  spotPress.moved = true;
  const r = spotPress.slot.getBoundingClientRect();
  spotDrag.value = { x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) };
}
async function spotUp() {
  if (!spotPress) return;
  const d = spotPress.moved && spotDrag.value;
  spotPress = null;
  const sp = fpSpot.value;
  if (d && sp) {
    Object.assign(sp, d); // optimistic; the response replaces the parts state
    await P.moveSpot(sp.id, d.x, d.y);
  }
  spotDrag.value = null;
}
function spotCancel() {
  spotPress = null;
  spotDrag.value = null;
}
const ringPos = computed(() => spotDrag.value ?? fpSpot.value);
async function deleteFocusedSpot() {
  const sp = fpSpot.value;
  if (!sp) return;
  if (await P.deleteSpot(sp.id)) fp.value = { ...fp.value, spotId: null };
}
// "위치 찍기": the next plain click on the step's page places the part there
async function placeSpot(e) {
  const slot = e.target instanceof Element && e.target.closest('.slot');
  const it = slot && items.value.find((x) => x.key === slot.dataset.key);
  if (!it || it.page.id !== fp.value.pageId) {
    spotError.value = `${pageLabelOf(fp.value.pageId)}에 찍어 주세요 (이 단계가 있는 쪽)`;
    return;
  }
  const r = slot.getBoundingClientRect();
  const id = await P.addSpot(it.page.id, fp.value.label, clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height));
  if (id == null) return;
  picking.value = false;
  spotError.value = '';
  fp.value = { ...fp.value, spotId: id };
  pulseN.value++;
}
function startPicking() {
  picking.value = true;
  spotError.value = '';
}
watch(mode, (m) => m !== 'build' && closePart());
// folded sections in the step list, remembered per kit
const foldKey = `kitlog:viewer:folded:${props.id}`;
const folded = ref(new Set((() => { try { return JSON.parse(localStorage.getItem(foldKey) || '[]'); } catch { return []; } })()));
function toggleFold(key) {
  const s = new Set(folded.value);
  s.has(key) ? s.delete(key) : s.add(key);
  folded.value = s;
  try { localStorage.setItem(foldKey, JSON.stringify([...s])); } catch {}
}
// a section from the step list: go to its first step and show the section's parts on the right
function focusSection(g) {
  P.selectedStepId.value = null;
  P.selectedSectionKey.value = g.key;
  if (mode.value === 'view') mode.value = 'build'; // the parts summary lives in the build panel
  focusStep(g.steps[0], { select: false });
}
const pageLabelOf = (pid) => {
  const it = items.value[itemByPage.value.get(pid)];
  return it ? `${kit.value.documents.length > 1 ? `문서 ${it.di + 1} · ` : ''}${it.page.page_no}쪽` : '';
};
watch(() => P.currentStep.value?.id, (id) => nextTick(() => id && document.querySelector(`[data-steprow="${id}"]`)?.scrollIntoView({ block: 'nearest' })));

// ---- loading ----
async function load() {
  error.value = '';
  try {
    [kit.value, decals.value] = await Promise.all([api.kit(props.id), api.decals(props.id), P.load()]);
    if (!kit.value.documents.length) return;
    releaseAllExcept(kit.value.documents.flatMap((d) => d.files.map((f) => f.id)));
    api.opened(props.id);
    const q = route.query;
    const last = recall();
    let start = 0;
    if (q.doc) start = indexOf(Number(q.doc), Number(q.page) || 1);
    else if (last?.doc) start = indexOf(last.doc, last.page || 1);
    await nextTick();
    // measure before laying out pages so the first scroll lands on the right page
    stageSize.value = { w: stage.value.clientWidth, h: stage.value.clientHeight };
    if (!io) makeObserver();
    await nextTick();
    scrollToIndex(Math.max(0, start));
  } catch (e) {
    error.value = e.message;
  }
}
watch(() => props.id, load, { immediate: true });

// ---- navigation ----
const step = (delta) => scrollToIndex(Math.min(Math.max(current.value + delta, 0), items.value.length - 1));
const pageInput = ref('');
watch(cur, (it) => (pageInput.value = it ? String(it.page.page_no) : ''), { immediate: true });
function jump() {
  const n = Number(pageInput.value);
  const docPages = cur.value?.doc.pages.length ?? 0;
  if (n >= 1 && n <= docPages) scrollToIndex(indexOf(cur.value.doc.id, n));
  else if (cur.value) pageInput.value = String(cur.value.page.page_no);
}

// ---- keep a point of the document in place while sizes change (zoom, resize) ----
function keepAnchor(change, anchor) {
  const el = stage.value;
  if (!el || !items.value.length) return change();
  const r = el.getBoundingClientRect();
  const ax = anchor ? anchor.x - r.left : el.clientWidth / 2;
  const ay = anchor ? anchor.y - r.top : el.clientHeight / 3;
  // find the page under the anchor and the relative position inside it
  const y = el.scrollTop + ay;
  let idx = current.value;
  for (let i = 0; i < items.value.length; i++) {
    const pe = pageEls.get(items.value[i].key);
    if (pe && pe.offsetTop <= y) idx = i;
    else if (pe) break;
  }
  const pe = pageEls.get(items.value[idx].key);
  const relY = pe ? (y - pe.offsetTop) / pe.offsetHeight : 0;
  const relX = (el.scrollLeft + ax) / Math.max(1, el.scrollWidth);
  change();
  nextTick(() => {
    const pe2 = pageEls.get(items.value[idx].key);
    if (!pe2) return;
    el.scrollTop = pe2.offsetTop + relY * pe2.offsetHeight - ay;
    el.scrollLeft = relX * el.scrollWidth - ax;
  });
}
const curFactor = () => percent.value / 100;
const applyZoom = (next, anchor) => keepAnchor(() => (zoom.value = next), anchor);
const setFactor = (f, anchor) => applyZoom({ mode: 'custom', factor: Math.min(MAX_F, Math.max(MIN_F, f)) }, anchor);
const zoomIn = (anchor) => setFactor(curFactor() * 1.25, anchor);
const zoomOut = (anchor) => setFactor(curFactor() / 1.25, anchor);
const fit = (mode) => applyZoom({ mode, factor: 1 });

// Bound on the whole viewer so Ctrl+wheel over the sidebar/toolbar doesn't zoom the browser page.
function onWheel(e) {
  if (!e.ctrlKey) return; // plain wheel scrolls
  e.preventDefault();
  const overStage = stage.value?.contains(e.target);
  const anchor = overStage ? { x: e.clientX, y: e.clientY } : undefined;
  e.deltaY < 0 ? zoomIn(anchor) : zoomOut(anchor);
}

// ---- drag to pan ----
let drag = null;
const dragging = ref(false);
function onPointerDown(e) {
  if (e.button !== 0 && e.button !== 1) return;
  drag = { x: e.clientX, y: e.clientY, l: stage.value.scrollLeft, t: stage.value.scrollTop, id: e.pointerId };
}
function onPointerMove(e) {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!dragging.value && Math.hypot(dx, dy) < 4) return;
  if (!dragging.value) {
    dragging.value = true;
    stage.value.setPointerCapture(drag.id);
  }
  stage.value.scrollLeft = drag.l - dx;
  stage.value.scrollTop = drag.t - dy;
}
function onPointerUp(e) {
  // a press that began on the page itself (rings stop it) and did not pan = a click
  const click = !!drag && !dragging.value && e?.type === 'pointerup';
  drag = null;
  dragging.value = false;
  if (click && picking.value && fp.value) placeSpot(e);
}

// ---- page role + single-page image ----
// The local AI tags pages itself now; a person's tag only corrects it (and picks pages for the
// manual "직접 요청" export). So this lives in a small menu on each page's tag, not the toolbar.
const roleError = ref('');
const menuKey = ref(null); // item key whose page-tag menu is open
function onWindowPointer(e) {
  if (menuKey.value && !(e.target instanceof Element && e.target.closest('.tag-wrap'))) menuKey.value = null;
}
async function setRole(it, next) {
  menuKey.value = null;
  if (!it || it.page.role === next) return;
  const prev = it.page.role;
  it.page.role = next; // optimistic; kit is reactive so sidebar/badges update at once
  roleError.value = '';
  try {
    await api.setPageRole(it.page.id, next);
  } catch (e) {
    it.page.role = prev;
    roleError.value = e.message;
  }
}
// keyboard D / A on the current page: toggle
const flipRole = (it, kind) => setRole(it, withRole(it.page.role, kind, !hasRole(it.page.role, kind)));
const toggleRole = (kind) => cur.value && flipRole(cur.value, kind);
const exporting = ref(false);
async function exportPage(it) {
  menuKey.value = null;
  if (!it || exporting.value) return;
  exporting.value = true;
  try {
    let fmt = 'jpg';
    try { fmt = localStorage.getItem('kitlog:exportFormat') || 'jpg'; } catch {}
    const data = await renderPageImage(it.page, it.doc.kind, fmt);
    download(new Blob([data], { type: FORMATS[fmt].mime }), exportFileName(kit.value.name, it.doc.seq, it.page.page_no, fmt));
  } catch (e) {
    roleError.value = `이미지 저장 실패: ${e.message}`;
  } finally {
    exporting.value = false;
  }
}

// ---- keyboard ----
function onKey(e) {
  if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
  const k = e.key;
  if (k === 'Escape') {
    if (picking.value) picking.value = false;
    else if (fp.value) closePart();
    else if (tool.value) tool.value = '';
    else selectedId.value = null;
  } else if (k === 'Delete' && mode.value === 'review' && selected.value) deleteSelected();
  else if (k === 's' || k === 'S') showSide.value = !showSide.value;
  else if (k === 'ArrowRight') step(1);
  else if (k === 'ArrowLeft') step(-1);
  else if (k === '+' || k === '=') zoomIn();
  else if (k === '-') zoomOut();
  else if (k === '0') fit('width');
  else if (k === 'd' || k === 'D') toggleRole('decal');
  else if (k === 'a' || k === 'A') toggleRole('assembly');
  else return;
  e.preventDefault();
}

let ro;
onMounted(() => {
  window.addEventListener('keydown', onKey);
  window.addEventListener('pointerdown', onWindowPointer);
  ro = new ResizeObserver(([entry]) => {
    const next = { w: entry.contentRect.width, h: entry.contentRect.height };
    if (next.w === stageSize.value.w && next.h === stageSize.value.h) return;
    keepAnchor(() => (stageSize.value = next));
  });
  watch(
    stage,
    (el) => {
      if (!el) return;
      ro.observe(el);
      if (!io) makeObserver();
    },
    { immediate: true },
  );
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('pointerdown', onWindowPointer);
  ro?.disconnect();
  io?.disconnect();
  cancelAnimationFrame(raf);
  clearTimeout(settle);
  remember(); // not syncUrl: the router is already on the next route
});

const ROLE_SHORT = { decal: '데', assembly: '조', both: '조데', other: '' };
const renderErrors = ref({});
</script>

<template>
  <div v-if="error" class="notice bad" style="margin: 16px">{{ error }}</div>
  <div v-else-if="kit && !kit.documents.length" class="notice warn" style="margin: 16px">이 키트에는 문서가 없습니다.</div>
  <div v-else-if="kit" class="viewer" :class="{ 'with-panel': mode !== 'view', 'no-side': !showSide }" @wheel="onWheel">
    <aside v-if="showSide" class="sidebar">
      <div class="side-list">
      <router-link :to="`/kits/${kit.id}`" class="back" :title="kit.name">← {{ kit.name }}</router-link>
      <div v-if="P.hasSteps.value" class="side-tabs">
        <button class="small" :class="{ on: sideTab === 'steps' }" @click="sideTab = 'steps'">단계</button>
        <button class="small" :class="{ on: sideTab === 'pages' }" @click="sideTab = 'pages'">쪽</button>
      </div>
      <div v-if="stepsTab" class="step-list">
        <div v-for="g in P.groups.value" :key="g.key" class="step-group">
          <button v-if="g.docHead" class="step-doc" :title="`${g.docHead} — 처음 단계로`" @click="focusStep(g.steps[0])">{{ g.docHead }}</button>
          <div class="sec-head" :class="{ complete: g.steps.every((s) => s.completed), 'has-current': folded.has(g.key) && g.steps.some((s) => s.id === P.currentStep.value?.id) }">
            <button class="fold" :title="folded.has(g.key) ? '펼치기' : '접기'" @click="toggleFold(g.key)">{{ folded.has(g.key) ? '▸' : '▾' }}</button>
            <button class="sec-name" :class="{ picked: P.selectedSectionKey.value === g.key }" :title="`${g.section} ${g.title ?? ''} — 처음으로 가고 필요한 부품 보기`" @click="focusSection(g)">
              {{ g.section || '기타' }}<span v-if="g.title" class="muted sec-title">{{ g.title }}</span>
            </button>
            <span class="sec-count">{{ g.steps.filter((s) => s.completed).length }}/{{ g.steps.length }}</span>
          </div>
          <div
            v-for="s in folded.has(g.key) ? [] : g.steps"
            :key="s.id"
            :data-steprow="s.id"
            class="step-row"
            :class="{ current: P.currentStep.value?.id === s.id, sel: P.selectedStepId.value === s.id, done: s.completed }"
            @click="focusStep(s)"
          >
            <input type="checkbox" :checked="!!s.completed" title="단계 완료" @click.stop @change="P.toggleDone(s)" />
            <span class="step-no">{{ s.step_no }}</span><span v-if="s.repeat > 1" class="muted small">×{{ s.repeat }}</span>
          </div>
        </div>
      </div>
      <template v-else>
      <div v-for="d in kit.documents" :key="d.id" class="doc">
        <div class="doc-title" :title="d.title">{{ d.title }} <span class="muted">{{ d.pages.length }}</span></div>
        <div class="pages">
          <button
            v-for="p in d.pages"
            :key="p.id"
            :class="{ current: cur && cur.doc.id === d.id && cur.page.page_no === p.page_no, [p.role]: true }"
            :title="p.printed_no ? `인쇄 쪽 ${p.printed_no}` : ''"
            @click="scrollToIndex(indexOf(d.id, p.page_no))"
          >
            {{ p.page_no }}<sup v-if="ROLE_SHORT[p.role]">{{ ROLE_SHORT[p.role] }}</sup>
          </button>
        </div>
      </div>
      </template>
      </div>
      <div class="side-foot">
        <button class="small fold" title="쪽 목록 접기 (S)" @click="showSide = false">◀ 쪽 목록 접기</button>
      </div>
    </aside>

    <section class="main">
      <div class="toolbar" v-if="cur">
        <router-link v-if="!showSide" :to="`/kits/${kit.id}`" class="small back-inline" :title="kit.name">←</router-link>
        <strong class="doc-name" :title="cur.doc.title">{{ cur.doc.title }}</strong>
        <span v-if="P.currentStep.value" class="badge cur-step" title="지금 보는 단계">단계 {{ P.stepName(P.currentStep.value) }}</span>
        <button class="small" :disabled="current === 0" @click="step(-1)" title="이전 쪽 (←)">▲</button>
        <input class="page-input" v-model="pageInput" @keydown.enter="jump" @blur="jump" aria-label="쪽 번호" />
        <span class="muted small">/ {{ cur.doc.pages.length }}</span>
        <button class="small" :disabled="current === items.length - 1" @click="step(1)" title="다음 쪽 (→)">▼</button>
        <span v-if="cur.page.printed_no" class="muted small">인쇄 {{ cur.page.printed_no }}</span>
        <span v-if="roleError" class="badge bad">{{ roleError }}</span>
        <span class="mode-group" title="데칼 검수·작업">
          <button v-for="(label, m) in MODES" :key="m" class="small" :class="{ on: mode === m }" @click="mode = m">{{ label }}</button>
        </span>
        <span class="spacer"></span>
        <button v-if="kitHasNotes" class="small" title="다른 프로그램에서 PDF 위에 쓴 펜 표시를 감추거나 보여줍니다. PDF 파일은 바뀌지 않아요" @click="showNotes = !showNotes">{{ showNotes ? 'PDF 필기 숨기기' : 'PDF 필기 보이기' }}</button>
        <button class="small" @click="zoomOut()" title="축소 (-)">−</button>
        <span class="small zoom-pct">{{ percent }}%</span>
        <button class="small" @click="zoomIn()" title="확대 (+)">+</button>
        <button class="small" :class="{ on: zoom.mode === 'width' }" @click="fit('width')" title="폭 맞춤 (0)">폭 맞춤</button>
        <button class="small" :class="{ on: zoom.mode === 'page' }" @click="fit('page')">쪽 맞춤</button>
      </div>
      <div
        ref="stage"
        class="stage"
        :class="{ dragging, picking }"
        @scroll="onScroll"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      >
        <div class="stage-inner">
          <template v-for="it in items" :key="it.key">
            <div v-if="it.firstOfDoc && kit.documents.length > 1" class="doc-divider">{{ it.doc.title }}</div>
            <div
              class="slot"
              :data-key="it.key"
              :ref="pageRef(it.key)"
              :style="{ width: slotW(it) + 'px', height: slotH(it) + 'px' }"
            >
              <PageCanvas v-if="near.has(it.key)" :page="it.page" :kind="it.doc.kind" :scale="scaleFor(it.page)" :notes="showNotes" @has-notes="kitHasNotes = true"
                @error="(e) => (renderErrors[it.key] = e?.message || '페이지를 그리지 못했습니다')" />
              <div v-else class="placeholder">{{ it.page.page_no }}</div>
              <DecalLayer
                v-if="showLayer(it)"
                :page-id="it.page.id"
                :width="slotW(it)"
                :height="slotH(it)"
                :locations="locsByPage.get(it.page.id) ?? EMPTY"
                :marks="marksByPage.get(it.page.id) ?? EMPTY"
                :mode="mode"
                :tool="tool"
                :selected-id="selectedId"
                @select="(l) => (selectedId = l.id)"
                @advance="advance"
                @move="moveLoc"
                @add="addLoc"
                @add-mark="addMark"
                @delete-mark="deleteMark"
              />
              <StepLayer
                v-if="mode === 'build' && near.has(it.key) && P.stepsByPage.value.has(it.page.id)"
                :width="slotW(it)"
                :height="slotH(it)"
                :steps="P.stepsByPage.value.get(it.page.id)"
                :selected-id="P.selectedStepId.value"
                @select="(s) => { P.selectedStepId.value = s.id; P.selectedSectionKey.value = null; }"
                @move="P.moveStep"
              />
              <div
                v-if="ringPos && fp.pageId === it.page.id"
                :key="pulseN"
                class="spot-mark"
                :class="{ moving: spotDrag }"
                :style="{ left: ringPos.x * 100 + '%', top: ringPos.y * 100 + '%' }"
                title="끌어서 위치 고치기"
                @pointerdown="spotDown"
                @pointermove="spotMove"
                @pointerup="spotUp"
                @pointercancel="spotCancel"
              ><span class="spot-label">{{ fp.label }}</span></div>
              <div v-if="renderErrors[it.key]" class="notice bad slot-error">{{ renderErrors[it.key] }}</div>
              <div class="tag-wrap" @pointerdown.stop>
                <button class="page-tag" :class="it.page.role" title="쪽 종류 고치기 · 이미지 저장" @click="menuKey = menuKey === it.key ? null : it.key">
                  {{ it.page.page_no }}쪽 · {{ ROLE_LABEL[it.page.role] || '쪽 종류' }} ▾
                </button>
                <div v-if="menuKey === it.key" class="tag-menu">
                  <div class="tag-menu-head">쪽 종류 <span class="muted">(둘 다 고를 수 있음)</span></div>
                  <button :class="{ on: hasRole(it.page.role, 'decal') }" :aria-pressed="hasRole(it.page.role, 'decal')" @click="flipRole(it, 'decal')">데칼 쪽<kbd>D</kbd></button>
                  <button :class="{ on: hasRole(it.page.role, 'assembly') }" :aria-pressed="hasRole(it.page.role, 'assembly')" @click="flipRole(it, 'assembly')">조립 쪽<kbd>A</kbd></button>
                  <button :class="{ on: it.page.role === 'other' }" @click="setRole(it, 'other')">그 밖의 쪽</button>
                  <hr />
                  <button :disabled="exporting" title="긴 변 2400px — 외부 AI에 직접 요청할 때 (형식은 키트 상세의 AI 분석에서)" @click="exportPage(it)">{{ exporting ? '저장 중…' : '이 쪽 이미지 저장' }}</button>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
      <div v-if="fp && fpPart" class="spot-bar" @pointerdown.stop>
        <b>{{ fp.label }}</b>
        <span v-if="picking">{{ pageLabelOf(fp.pageId) }}에서 부품 번호가 있는 곳을 클릭하세요</span>
        <span v-else-if="fpSpot">{{ fpSpots.length > 1 ? `${fpSpots.indexOf(fpSpot) + 1}/${fpSpots.length}곳 · ` : '' }}노란 원을 끌어 옮길 수 있어요</span>
        <span v-else-if="fpSpots.length">{{ fpSpots.length }}곳</span>
        <span v-else>{{ fpPart.spots ? '찾은 위치 없음' : '이 쪽은 아직 부품 위치를 찾지 않았어요' }}</span>
        <template v-if="!picking">
          <button class="small" @click="startPicking">{{ fpSpots.length ? '위치 추가' : '위치 찍기' }}</button>
          <button v-if="fpSpot" class="small" @click="deleteFocusedSpot">이 위치 지우기</button>
        </template>
        <button v-else class="small" @click="picking = false">취소</button>
        <button class="small" title="닫기 (Esc)" @click="closePart">✕</button>
        <span v-if="spotError || P.error.value" class="bad">{{ spotError || P.error.value }}</span>
      </div>
      <div class="statusbar muted small" v-if="cur">
        <button v-if="!showSide" class="small unfold" title="쪽 목록 펼치기 (S)" @click="showSide = true">쪽 목록 ▶</button>
        {{ kit.documents.length > 1 ? `문서 ${cur.di + 1}/${kit.documents.length} · ` : '' }}전체 {{ items.length }}쪽 중 {{ current + 1 }} · 휠 스크롤 · Ctrl+휠 확대 · 드래그 이동 · ←/→ 쪽 이동 · 0 폭 맞춤 · D 데칼 · A 조립 · S 쪽 목록<template v-if="mode !== 'view'"> · Esc 선택 해제</template>
      </div>
    </section>

    <aside v-if="mode === 'build'" class="panel">
      <PartsPanel :P="P" :page-label="pageLabelOf" @focus-step="focusStep" @focus-part="focusPart" />
    </aside>
    <aside v-if="mode === 'review' || mode === 'work'" class="panel">
      <template v-if="mode === 'review'">
        <div class="panel-head">
          <div class="row"><strong>검수</strong><span class="badge plain">{{ PARSE_LABEL[decals.status] }}</span><span class="spacer"></span><span class="small muted">위치 {{ decals.locations.length }}개</span></div>
          <div class="legend small"><span class="lg one">일반</span><span class="lg both">양쪽 ×2</span><span class="lg opp">반대쪽 번호</span><span class="lg doubt">애매</span></div>
          <div class="row">
            <button class="small" :class="{ on: tool === 'add' }" @click="tool = tool === 'add' ? '' : 'add'">+ 위치 추가</button>
            <span class="spacer"></span>
            <button class="primary small" :disabled="!decals.locations.length" @click="finishReview">검수 완료</button>
          </div>
          <div class="small muted">끌어서 옮기기 · 클릭해서 선택 · Del 삭제<template v-if="tool === 'add'"> · <b>그림을 클릭하면 그 자리에 추가</b></template></div>
        </div>
        <div v-if="selected" class="editor">
          <div class="row">
            <label class="small">번호 <input :key="'n' + selected.id" class="num-input" :value="selected.number" @change="editSelected('number', $event.target.value)" /></label>
            <label class="small">구역 <input :key="'s' + selected.id" class="num-input" :value="selected.section ?? ''" placeholder="-" @change="editSelected('section', $event.target.value)" /></label>
            <label class="small">장수
              <select :value="selected.count" @change="editSelected('count', $event.target.value)"><option :value="1">1</option><option :value="2">2 (양쪽)</option></select>
            </label>
          </div>
          <div class="row small">
            <span class="muted">{{ pageLabel(selected) }}<template v-if="oppText(selected)"> · {{ oppText(selected) }}</template><template v-if="selected.confidence != null"> · 확신 {{ Math.round(selected.confidence * 100) }}%</template></span>
            <span class="spacer"></span>
            <button class="small danger" @click="deleteSelected">삭제</button>
          </div>
        </div>
      </template>

      <template v-else>
        <div class="panel-head">
          <div class="row"><strong>데칼 작업</strong><span class="spacer"></span><span class="small"><b>{{ progress.done }}</b>/{{ progress.total }}장 · {{ progress.pct }}%</span></div>
          <div class="bar"><span :style="{ width: progress.pct + '%' }"></span></div>
          <div class="row">
            <button class="small" :class="{ on: tool === 'slash' }" @click="tool = tool === 'slash' ? '' : 'slash'">자유 빗금</button>
            <span v-if="decals.locations.length && decals.status !== 'reviewed'" class="badge warn">검수 전 결과</span>
          </div>
          <div class="small muted">
            <template v-if="tool === 'slash'">그림에서 끌거나 클릭해 빗금 · 기존 자유 빗금을 클릭하면 삭제</template>
            <template v-else>그림의 번호를 클릭하면 파란 빗금 · 양쪽은 1/2 → 2/2 · 한 번 더 누르면 취소</template>
          </div>
        </div>
        <div v-if="selected" class="editor row">
          <strong class="big-num">{{ selected.section ? selected.section + '-' : '' }}{{ selected.number }}</strong>
          <span class="small muted">{{ pageLabel(selected) }}<template v-if="oppText(selected)"><br />{{ oppText(selected) }}</template></span>
          <span class="spacer"></span>
          <button class="primary small" @click="advance(selected)">
            {{ selected.done >= selected.count ? '취소' : selected.count > 1 ? `붙임 ${selected.done + 1}/${selected.count}` : '붙임' }}
          </button>
        </div>
      </template>

      <div v-if="decalError" class="notice bad small panel-error">{{ decalError }}</div>
      <div class="row filter">
        <input v-model="query" class="search" placeholder="번호 찾기" inputmode="numeric" />
        <label v-if="mode === 'work'" class="small"><input v-model="onlyTodo" type="checkbox" /> 안 붙인 것만</label>
      </div>
      <div class="loc-list">
        <div v-for="g in groups" :key="g.it.key" class="loc-group">
          <div class="group-title small muted">{{ docPrefix(g.it) }}{{ g.it.page.page_no }}쪽 · {{ g.list.length }}</div>
          <div class="chips">
            <button
              v-for="l in g.list"
              :key="l.id"
              :data-loc="l.id"
              class="loc-chip"
              :class="{ sel: l.id === selectedId, done: l.done >= l.count, partial: l.done > 0 && l.done < l.count }"
              :title="l.count > 1 ? '양쪽 2장' : ''"
              @click="focusLoc(l)"
              @dblclick="mode === 'work' && advance(l)"
            >{{ l.section ? l.section + '-' : '' }}{{ l.number }}<small v-if="l.count > 1">{{ mode === 'work' && l.done ? `${l.done}/${l.count}` : '×2' }}</small></button>
          </div>
        </div>
        <div v-if="!decals.locations.length" class="muted small">
          아직 데칼 위치가 없습니다. 키트 상세의 AI 분석에서 결과를 저장하세요.<template v-if="mode === 'work'"> AI 결과 없이도 자유 빗금은 쓸 수 있습니다.</template>
        </div>
        <div v-else-if="!groups.length" class="muted small">조건에 맞는 번호가 없습니다.</div>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.viewer { display: grid; grid-template-columns: 220px 1fr; flex: 1; min-height: 0; }
.viewer.with-panel { grid-template-columns: 180px 1fr 270px; }
.viewer.no-side { grid-template-columns: 1fr; }
.viewer.no-side.with-panel { grid-template-columns: 1fr 270px; }
.back-inline { font-weight: 700; padding: 0 4px; }
.panel { border-left: 1px solid var(--line); background: var(--paper); display: flex; flex-direction: column; min-height: 0; }
.panel-head, .editor { padding: 10px 12px; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 8px; }
.editor.row { flex-direction: row; align-items: center; }
.big-num { font-size: 26px; line-height: 1; min-width: 44px; }
.num-input { width: 56px; padding: 2px 6px; }
.legend { display: flex; gap: 10px; flex-wrap: wrap; }
.lg::before { content: ''; display: inline-block; width: 10px; height: 10px; border-radius: 50%; border: 2.5px solid currentColor; margin-right: 4px; vertical-align: -1px; }
.lg.one { color: #0a9a3c; }
.lg.both { color: #9b2fd0; }
.lg.opp { color: #e07800; }
.lg.doubt { color: #e0263b; }
.bar { height: 8px; border-radius: 4px; background: var(--soft); overflow: hidden; }
.bar span { display: block; height: 100%; background: #1f6fff; transition: width .2s; }
.panel-error { margin: 8px 12px 0; }
.filter { padding: 8px 12px; }
.search { width: 110px; padding: 3px 8px; }
.loc-list { overflow-y: auto; padding: 0 12px 12px; flex: 1; min-height: 0; }
.loc-group { margin-top: 8px; }
.group-title { margin-bottom: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.loc-chip { min-width: 38px; padding: 3px 6px; font-size: 13px; font-weight: 700; border-radius: 6px; }
.loc-chip small { font-size: 10px; font-weight: 600; margin-left: 2px; opacity: .8; }
.loc-chip.partial { background: color-mix(in srgb, #1f6fff 18%, var(--paper)); border-color: #1f6fff; }
.loc-chip.done { background: #1f6fff; border-color: #1f6fff; color: #fff; text-decoration: line-through; text-decoration-thickness: 2px; }
.loc-chip.sel { outline: 3px solid #ffc400; outline-offset: 1px; }
button.danger { color: var(--bad); border-color: var(--bad); }
.mode-group { display: inline-flex; gap: 4px; margin-left: 8px; }
.side-tabs { display: flex; gap: 4px; margin-bottom: 10px; }
.side-tabs button { flex: 1; }
.step-group { margin-bottom: 12px; }
.step-row { display: flex; align-items: center; gap: 6px; padding: 3px 6px; border-radius: 6px; cursor: pointer; font-size: 13px; }
.step-row:hover { background: var(--soft); }
.step-row.current { background: var(--soft); box-shadow: inset 3px 0 0 var(--accent); }
.step-row.sel { outline: 2px solid #ffc400; }
.step-row.done .step-no { color: var(--ok); text-decoration: line-through; }
.step-no { font-weight: 700; }
.cur-step { font-size: 13px; }
.sec-title { margin-left: 6px; font-weight: 600; }
.step-doc { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 0; font-size: 12px; font-weight: 700; color: var(--accent); margin: 10px 0 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.step-doc:hover { text-decoration: underline; }
.sec-head { display: flex; align-items: center; gap: 2px; margin-bottom: 4px; border-radius: 6px; }
.sec-head.has-current { box-shadow: inset 3px 0 0 var(--accent); background: var(--soft); }
.sec-head .fold { border: 0; background: none; padding: 0 4px; font-size: 11px; color: var(--muted); width: 18px; }
.sec-name { flex: 1; min-width: 0; text-align: left; border: 0; background: none; padding: 2px 4px; font-size: 13px; font-weight: 700; border-radius: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.sec-name:hover { background: var(--soft); }
.sec-name.picked { outline: 2px solid #ffc400; }
.sec-count { font-size: 11px; color: var(--muted); padding-right: 4px; }
.sec-head.complete .sec-name, .sec-head.complete .sec-count { color: var(--ok); }
.with-panel .doc-name { max-width: 120px; }
.with-panel .toolbar { gap: 4px; }
.sidebar { border-right: 1px solid var(--line); background: var(--paper); display: flex; flex-direction: column; min-height: 0; }
.side-list { overflow-y: auto; padding: 12px; flex: 1; min-height: 0; }
.side-foot { padding: 8px 12px; border-top: 1px solid var(--line); }
.fold { width: 100%; font-size: 12px; }
.back { display: block; margin-bottom: 12px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.doc { margin-bottom: 14px; }
.doc-title { font-size: 13px; font-weight: 700; margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pages { display: grid; grid-template-columns: repeat(auto-fill, minmax(38px, 1fr)); gap: 4px; }
.pages button { padding: 3px 0; font-size: 12px; font-weight: 600; border-radius: 6px; position: relative; }
.pages button sup { font-size: 9px; margin-left: 1px; }
.pages button.decal { border-color: var(--mark); }
.pages button.assembly { border-color: var(--ok); }
.pages button.both { border-color: var(--ok) var(--mark) var(--mark) var(--ok); }
.pages button.current { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }

.main { display: grid; grid-template-rows: auto 1fr auto; min-width: 0; min-height: 0; }
.toolbar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--paper); flex-wrap: wrap; }
.doc-name { max-width: 260px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-right: 8px; }
.page-input { width: 52px; text-align: center; padding: 3px 6px; }
.zoom-pct { min-width: 44px; text-align: center; }
button.on { background: var(--soft); border-color: var(--accent); color: var(--accent); }
.page-tag.decal { background: var(--mark); }
.page-tag.assembly { background: var(--ok); }
.page-tag.both { background: linear-gradient(100deg, var(--ok) 50%, var(--mark) 50%); }

.stage { overflow: auto; background: color-mix(in srgb, var(--bg) 70%, #000 8%); position: relative; cursor: grab; }
.stage.dragging { cursor: grabbing; user-select: none; }
.stage-inner { padding: 12px; display: flex; flex-direction: column; align-items: center; gap: 12px; width: max-content; min-width: 100%; }
.doc-divider { align-self: stretch; text-align: center; font-weight: 700; color: var(--muted); padding: 8px 0 0; border-top: 1px dashed var(--line); margin-top: 8px; }
.slot { position: relative; flex: none; }
.placeholder { position: absolute; inset: 0; background: var(--paper); opacity: .6; display: grid; place-items: center; color: var(--muted); font-size: 28px; font-weight: 700; }
.tag-wrap { position: absolute; left: 8px; top: 8px; z-index: 4; }
.page-tag { font-size: 13px; font-weight: 700; padding: 3px 10px; border: 2px solid #fff; border-radius: 999px; background: #34405a; color: #fff; cursor: pointer; line-height: 18px; box-shadow: 0 2px 8px rgb(0 0 0 / .3); }
.page-tag:hover { filter: brightness(1.15); }
.tag-menu { position: absolute; top: calc(100% + 4px); left: 0; min-width: 190px; background: var(--paper); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 6px 20px rgb(0 0 0 / .18); padding: 4px; display: flex; flex-direction: column; }
.tag-menu button { border: 0; background: none; text-align: left; padding: 6px 8px; border-radius: 6px; font-size: 13px; display: flex; justify-content: space-between; align-items: center; }
.tag-menu button:hover { background: var(--soft); }
.tag-menu button.on { color: var(--accent); font-weight: 700; }
.tag-menu kbd { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
.tag-menu hr { border: 0; border-top: 1px solid var(--line); margin: 4px 0; }
.tag-menu-head { font-size: 11px; font-weight: 700; padding: 4px 8px 2px; }
.slot-error { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); }
.unfold { font-size: 12px; padding: 1px 8px; margin-right: 8px; }
.statusbar { padding: 4px 12px; border-top: 1px solid var(--line); background: var(--paper); }

@media (max-width: 700px) {
  .viewer { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
  .sidebar { max-height: 120px; border-right: 0; border-bottom: 1px solid var(--line); }
  .viewer.with-panel { grid-template-columns: 1fr; grid-template-rows: auto 1fr 40vh; }
  .panel { border-left: 0; border-top: 1px solid var(--line); }
}
/* part position pointer: a ring that pulses three times where the part label is printed */
.spot-mark { position: absolute; width: 56px; height: 56px; margin: -28px 0 0 -28px; border-radius: 50%; border: 4px solid #ffc400; box-shadow: 0 0 0 3px rgb(0 0 0 / .35); cursor: move; touch-action: none; animation: spot-pulse .8s ease-out 3, spot-dim .5s ease 2.4s forwards; }
.spot-mark:hover, .spot-mark.moving { opacity: 1 !important; }
.spot-label { position: absolute; left: 100%; top: -12px; margin-left: 2px; padding: 0 5px; border-radius: 4px; background: #ffc400; color: #000; font: 700 12px/18px sans-serif; white-space: nowrap; pointer-events: none; }
@keyframes spot-dim { to { opacity: .55; } }
.stage.picking { cursor: crosshair; }
.main { position: relative; }
.spot-bar { position: absolute; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 5; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center; max-width: calc(100% - 32px); padding: 6px 10px; border-radius: 8px; background: var(--paper); color: var(--ink); border: 2px solid #ffc400; box-shadow: 0 4px 16px rgb(0 0 0 / .25); font-size: 13px; }
.spot-bar .bad { color: var(--bad); }
@keyframes spot-pulse { from { transform: scale(1.8); opacity: .2; } 40% { opacity: 1; } to { transform: scale(1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .spot-mark { animation: none; opacity: .8; } }
</style>
