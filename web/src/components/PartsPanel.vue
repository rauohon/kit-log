<script setup>
// Right panel in the viewer's build mode: assembly progress, the selected (or current) step with
// its parts, and runners — usage, gap check (빈 번호), person confirmation, "버려도 됨".
import { ref, computed, watch } from 'vue';
import { PARSE_LABEL } from '../api.js';
import { partLabel, stepPartsList } from '../useParts.js';

const props = defineProps({
  P: { type: Object, required: true }, // useParts() store
  pageLabel: { type: Function, required: true }, // page_id -> "11쪽"
});
const emit = defineEmits(['focus-step', 'focus-part']);
const P = props.P;

const data = computed(() => P.data.value);
const step = computed(() => P.selectedStep.value ?? P.currentStep.value);
const section = computed(() => P.selectedSection.value);
const secParts = computed(() => (section.value ? P.sectionParts(section.value) : []));
const secPieces = computed(() => secParts.value.reduce((n, r) => n + r.pieces, 0));
const pct = computed(() => (data.value.progress.steps ? Math.round((data.value.progress.done / data.value.progress.steps) * 100) : 0));
// by id, not name: a kit with several products has the same runner name more than once (B shared, B of document 2)
const runnerById = computed(() => new Map(data.value.runners.map((r) => [r.id, r])));
// a step with folded "이어서" continuations runs on to later pages: the page of its last part
const lastPage = (step) => step.parts.reduce((pid, p) => p.pageId ?? pid, step.page_id);
const partDone = (p) => runnerById.value.get(p.runnerId)?.parts.find((x) => x.partNo === p.partNo)?.done;
// p.spots: where it is printed (local AI "부품 위치"); [] = the page was searched and it was not found
const noSpot = (p) => Array.isArray(p.spots) && !p.spots.length;
// go to where a runner's part is printed: in the first unfinished step that uses it (else the first one)
function goToPart(runnerId, partNo, stepIds) {
  const list = stepIds.map((id) => P.stepById.value.get(id)).filter(Boolean);
  const s = list.find((x) => !x.completed) ?? list[0];
  if (s) emit('focus-part', s, s.parts.find((x) => x.runnerId === runnerId && x.partNo === partNo));
}
const secStepIds = (runnerId, partNo) => section.value.steps.filter((s) => s.parts.some((x) => x.runnerId === runnerId && x.partNo === partNo)).map((s) => s.id);
function partTitle(p) {
  if (noSpot(p)) return '그림에서 위치를 못 찾았습니다 — 잘못 읽힌 부품일 수 있습니다. 눌러서 직접 찍을 수 있습니다';
  if (p.spots?.length) return p.spots.length > 1 ? `눌러서 그림 속 위치로 (${p.spots.length}곳, 다시 누르면 다음)` : '눌러서 그림 속 위치로';
  return '눌러서 단계로 (위치를 직접 찍을 수 있습니다)';
}

// ---- step editing ----
const editing = ref(false);
const form = ref({ step: '', repeat: 1, parts: '' });
watch(step, () => (editing.value = false));
function startEdit() {
  const s = step.value;
  form.value = { step: s.step_no, repeat: s.repeat, parts: stepPartsList(s).join(' ') };
  editing.value = true;
}
async function saveEdit() {
  const parts = form.value.parts.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const ok = await P.updateStep(step.value, { step: form.value.step, repeat: Number(form.value.repeat), parts });
  if (ok) editing.value = false;
}
async function removeStep() {
  if (!confirm(`${P.stepName(step.value)} 단계를 지울까요? (부품 적립에서도 빠집니다)`)) return;
  await P.deleteStep(step.value);
}

// ---- runners ----
const open = ref(null); // runner id
const gap = ref(null); // { runner, no } chosen gap
const picked = ref(null); // { runner, no } a used part whose box is open (where it is used, take it out)
const gapStep = ref(null);
const maxInput = ref('');
watch(open, (id) => {
  gap.value = null;
  picked.value = null;
  const r = data.value.runners.find((x) => x.id === id);
  maxInput.value = r ? String(r.confirmedMax ?? r.max) : '';
});
const stepNo = (id) => P.stepName(P.stepById.value.get(id));
// steps a part of this runner can be added to: the runner's own product only
const stepsFor = (r) => {
  const scoped = new Set(data.value.runners.map((x) => x.documentId).filter(Boolean));
  return data.value.steps.filter((s) => (r.documentId ? s.document_id === r.documentId : !scoped.has(s.document_id)));
};

function cells(r) {
  const byNo = new Map(r.parts.map((p) => [p.partNo, p]));
  const out = [];
  for (let n = 1; n <= r.max; n++) {
    const p = byNo.get(n);
    if (p) out.push({ n, kind: p.done ? (p.manual ? 'manual' : 'done') : 'todo', part: p });
    else out.push({ n, kind: r.spares.includes(n) ? 'spare' : 'gap' });
  }
  return out;
}
function clickCell(r, c) {
  const same = (gap.value ?? picked.value)?.runner.id === r.id && (gap.value ?? picked.value)?.no === c.n;
  gap.value = null;
  picked.value = null;
  if (same) return; // second click closes the box
  if (c.kind === 'gap') openGap(r, c.n);
  else if (c.kind === 'spare') P.setNote(r, c.n, null);
  else {
    picked.value = { runner: r, no: c.n };
    goToPart(r.id, c.n, c.part.steps);
  }
}
function openGap(r, n) {
  gap.value = { runner: r, no: n };
  const allowed = stepsFor(r);
  gapStep.value = allowed.some((s) => s.id === step.value?.id) ? step.value.id : allowed[0]?.id ?? null;
}
// the open part, fresh from the latest state
const pickedPart = computed(() => {
  if (!picked.value) return null;
  const r = data.value.runners.find((x) => x.id === picked.value.runner.id);
  const p = r?.parts.find((x) => x.partNo === picked.value.no);
  return p ? { r, p } : null;
});
// a part wrongly in a step (AI misread, or added by mistake from the gap box): take it out of that step.
// If no step uses it any more it becomes a gap again → open the gap box (spare / no such number).
async function removeFromStep(r, n, stepId) {
  const s = P.stepById.value.get(stepId);
  if (!s) return;
  // the part may sit in a folded "이어서" row: edit the row(s) that own it, each with only its own parts
  const owners = [...new Set(s.parts.filter((p) => p.runnerId === r.id && p.partNo === n).map((p) => p.stepId ?? s.id))];
  for (const oid of owners) {
    const labels = s.parts
      .filter((p) => (p.stepId ?? s.id) === oid && !(p.runnerId === r.id && p.partNo === n))
      .flatMap((p) => Array(p.rowQty ?? p.qty).fill(partLabel(p.runner, p.partNo)));
    if (!(await P.updateStep({ id: oid }, { parts: labels }))) return;
  }
  picked.value = null;
  const nr = data.value.runners.find((x) => x.name === r.name && x.documentId === r.documentId);
  if (nr && !nr.parts.some((p) => p.partNo === n) && !nr.spares.includes(n)) openGap(nr, n);
}
function cellTitle(c) {
  if (c.kind === 'gap') return `${c.n}번: 어느 단계에도 없음 — 눌러서 예비·없는 번호 / 누락 판정`;
  if (c.kind === 'spare') return `${c.n}번: 예비·없는 번호로 판정 — 누르면 판정 취소`;
  const where = c.part.steps.map(stepNo).join(', ');
  if (c.kind === 'manual') return `${c.n}번: 미리 사용 처리 (${where})`;
  if (c.kind === 'done') return `${c.n}번: 사용 (${where})`;
  return `${c.n}번: ${where}에서 사용 예정`;
}
async function gapSpare() {
  await P.setNote(gap.value.runner, gap.value.no, 'spare');
  gap.value = null;
}
async function gapAdd() {
  const s = P.stepById.value.get(Number(gapStep.value));
  if (!s) return;
  await P.addPartToStep(s, partLabel(gap.value.runner.name, gap.value.no));
  gap.value = null;
}
function confirmMax(r) {
  const n = Number(maxInput.value);
  if (!Number.isInteger(n) || n < 1) return;
  P.confirmRunner(r, n);
}
function badge(r) {
  if (r.discard === 'yes') return { cls: 'ok', text: '버려도 됨' };
  if (r.discard === 'provisional') return { cls: 'warn', text: '버려도 됨(잠정)' };
  if (r.gaps.length) return { cls: 'bad', text: `확인 필요 ${r.gaps.length}` };
  return null;
}
</script>

<template>
  <div class="pp">
    <div class="block">
      <div class="row"><strong>조립</strong><span class="badge plain">{{ PARSE_LABEL[data.status] }}</span><span class="spacer"></span>
        <span class="small"><b>{{ data.progress.done }}</b>/{{ data.progress.steps }}단계 · {{ pct }}%</span></div>
      <div class="bar"><span :style="{ width: pct + '%' }"></span></div>
      <div class="row">
        <button v-if="P.nextStep.value" class="small" @click="emit('focus-step', P.nextStep.value)">다음 단계 {{ P.stepName(P.nextStep.value) }} →</button>
        <span v-else-if="data.progress.steps" class="badge ok">모든 단계 완료</span>
        <span class="spacer"></span>
        <button v-if="data.status === 'imported'" class="small primary" @click="P.review()" title="단계·부품을 다 확인했으면">검수 완료</button>
      </div>
    </div>

    <div v-if="P.error.value" class="notice bad small err">{{ P.error.value }}</div>

    <div v-if="section" class="block">
      <div class="row sec-headrow">
        <strong class="big">{{ section.section || '기타' }}</strong>
        <span v-if="section.title" class="sec-t">{{ section.title }}</span>
        <span v-if="P.multiDoc.value" class="badge plain">문서 {{ section.steps[0].doc_seq }}</span>
        <span class="spacer"></span>
        <button class="small" title="단계 보기로" @click="P.selectedSectionKey.value = null">✕</button>
      </div>
      <div class="small muted">{{ section.steps.length }}단계 중 {{ section.steps.filter((s) => s.completed).length }} 완료 · 부품 {{ secPieces }}개 (런너 {{ secParts.length }}종) — 섹션 전체에 필요한 부품</div>
      <div v-for="r in secParts" :key="r.runnerId" class="sec-runner">
        <b class="sec-rname">{{ r.runner }}</b>
        <div class="chips">
          <button v-for="p in r.parts" :key="p.partNo" class="part" :class="{ used: p.done }" :title="(p.need > 1 ? `${p.need}개 필요 · ` : '') + '눌러서 그림 속 위치로'" @click="goToPart(r.runnerId, p.partNo, secStepIds(r.runnerId, p.partNo))">{{ p.partNo }}<small v-if="p.need > 1">×{{ p.need }}</small></button>
        </div>
      </div>
      <div v-if="!secParts.length" class="small muted">이 섹션에는 읽힌 부품이 없습니다.</div>
    </div>

    <div v-else-if="step" class="block">
      <div class="row">
        <strong class="big">{{ step.step_no }}</strong>
        <span v-if="P.multiDoc.value" class="badge plain" :title="step.doc_title">문서 {{ step.doc_seq }}</span>
        <span v-if="step.repeat > 1" class="badge">×{{ step.repeat }}</span>
        <span class="small muted">{{ pageLabel(step.page_id) }}<template v-if="lastPage(step) !== step.page_id"> ~ {{ pageLabel(lastPage(step)) }}</template><template v-if="!P.selectedStep.value"> · 지금 보는 단계</template></span>
        <span class="spacer"></span>
        <button class="small" :class="step.completed ? '' : 'primary'" @click="P.toggleDone(step)">{{ step.completed ? '완료 취소' : '완료' }}</button>
      </div>
      <template v-if="!editing">
        <div class="chips">
          <button v-for="(p, i) in step.parts" :key="i" class="part" :class="{ used: step.completed || partDone(p), nospot: noSpot(p), spot: p.spots?.length }" :title="partTitle(p)" @click="emit('focus-part', step, p)">{{ partLabel(p.runner, p.partNo) }}<small v-if="p.qty > 1">×{{ p.qty }}</small><small v-if="noSpot(p)" class="q">?</small></button>
          <span v-if="!step.parts.length" class="muted small">부품 없음</span>
        </div>
        <div class="row"><span class="spacer"></span><button class="small" @click="startEdit">고치기</button></div>
      </template>
      <div v-else class="edit">
        <div class="row">
          <label class="small">단계 <input v-model="form.step" class="w70" /></label>
          <label class="small">배수 × <input v-model="form.repeat" type="number" min="1" max="99" class="w50" /></label>
        </div>
        <textarea v-model="form.parts" rows="3" placeholder="H4 E3 H3 D1-1 (띄어쓰기로 구분, 같은 부품을 두 번 쓰면 두 번)"></textarea>
        <div class="row">
          <button class="small danger" @click="removeStep">단계 삭제</button>
          <span class="spacer"></span>
          <button class="small" @click="editing = false">취소</button>
          <button class="small primary" @click="saveEdit">저장</button>
        </div>
      </div>
    </div>

    <div class="block runners">
      <div class="row"><strong>런너</strong><span class="small muted">눌러서 번호 보기</span></div>
      <template v-for="g in P.runnerGroups.value" :key="g.key">
      <div v-if="g.head" class="rgroup small muted" :title="g.head">{{ g.head }}</div>
      <div v-for="r in g.runners" :key="r.id" class="runner" :class="{ open: open === r.id }">
        <button class="rhead" @click="open = open === r.id ? null : r.id">
          <b class="rname">{{ r.name }}<small v-if="r.copies > 1">×{{ r.copies }}</small></b>
          <span class="rbar"><span :style="{ width: (r.total ? (r.done / r.total) * 100 : 0) + '%' }"></span></span>
          <span class="small">{{ r.done }}/{{ r.total }}</span>
          <span v-if="badge(r)" class="badge" :class="badge(r).cls">{{ badge(r).text }}</span>
        </button>
        <div v-if="open === r.id" class="rbody">
          <div class="cells">
            <button v-for="c in cells(r)" :key="c.n" class="cell" :class="[c.kind, { picked: (gap && gap.runner.id === r.id && gap.no === c.n) || (picked && picked.runner.id === r.id && picked.no === c.n) }]" :title="cellTitle(c)" @click="clickCell(r, c)">{{ c.n }}</button>
          </div>
          <div class="legend small muted"><span class="lg done">사용</span><span class="lg todo">남음</span><span class="lg gap">빈 번호</span><span class="lg spare">예비·없음</span></div>
          <div v-if="gap && gap.runner.id === r.id" class="gapbox small">
            <b>{{ partLabel(r.name, gap.no) }}</b>은(는) 어느 단계에도 없습니다.
            <div class="row">
              <button class="small" title="남는 예비 부품이거나, 런너에 이 번호가 아예 없음" @click="gapSpare">예비·없는 번호</button>
              <span class="muted">또는 누락 →</span>
              <select v-model="gapStep" class="small-select"><option v-for="s in stepsFor(r)" :key="s.id" :value="s.id">{{ s.step_no }}</option></select>
              <button class="small" @click="gapAdd">단계에 추가</button>
            </div>
          </div>
          <div v-if="pickedPart && pickedPart.r.id === r.id" class="partbox small">
            <div><b>{{ partLabel(r.name, pickedPart.p.partNo) }}</b> 사용 단계</div>
            <div v-for="sid in pickedPart.p.steps" :key="sid" class="row">
              <a href="#" title="그 단계의 이 부품 위치로" @click.prevent="emit('focus-part', P.stepById.value.get(sid), P.stepById.value.get(sid)?.parts.find((x) => x.runnerId === r.id && x.partNo === pickedPart.p.partNo))">{{ stepNo(sid) }}</a>
              <span class="spacer"></span>
              <button class="small" title="이 단계에 잘못 들어간 부품이면 뺍니다" @click="removeFromStep(r, pickedPart.p.partNo, sid)">이 단계에서 빼기</button>
            </div>
            <div class="row">
              <button v-if="pickedPart.p.manual" class="small" @click="P.setNote(r, pickedPart.p.partNo, null); picked = null">미리 사용 처리 취소</button>
              <button v-else-if="!pickedPart.p.done" class="small" title="단계보다 먼저 잘라냈을 때" @click="P.setNote(r, pickedPart.p.partNo, 'used_manual'); picked = null">미리 잘라냄 (사용 처리)</button>
            </div>
          </div>
          <div v-if="r.lastStepId" class="small muted">마지막 사용: <a href="#" @click.prevent="emit('focus-step', P.stepById.value.get(r.lastStepId))">{{ stepNo(r.lastStepId) }}</a></div>
          <div class="row confirm small">
            <template v-if="r.confirmedAt">
              <span class="badge ok">확인 완료 · 최대 {{ r.confirmedMax }}</span>
              <span class="spacer"></span>
              <button class="small" @click="P.confirmRunner(r, null)">확인 취소</button>
            </template>
            <template v-else>
              <span>실물 최대 번호</span>
              <input v-model="maxInput" class="w50" inputmode="numeric" />
              <button class="small primary" @click="confirmMax(r)">확인 완료</button>
            </template>
          </div>
          <div v-if="!r.confirmedAt" class="small muted">AI는 끝번호 누락을 모릅니다. 실물 런너의 마지막 번호를 보고 확인해야 "버려도 됨"이 확정됩니다.</div>
        </div>
      </div>
      </template>
      <div v-if="!data.runners.length" class="small muted">아직 부품 데이터가 없습니다. 키트 상세의 AI 분석에서 부품 결과를 저장하세요.</div>
    </div>
  </div>
</template>

<style scoped>
.pp { display: flex; flex-direction: column; min-height: 0; overflow-y: auto; }
.block { padding: 10px 12px; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 8px; }
.err { margin: 8px 12px 0; }
.big { font-size: 24px; line-height: 1; }
.bar, .rbar { height: 8px; border-radius: 4px; background: var(--soft); overflow: hidden; display: block; }
.bar span, .rbar span { display: block; height: 100%; background: var(--ok); transition: width .2s; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.part { font-size: 13px; font-weight: 700; padding: 2px 7px; border-radius: 6px; border: 1px solid var(--line); background: var(--paper); }
.part small { font-size: 10px; margin-left: 2px; }
.part.used { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
button.part { cursor: pointer; line-height: inherit; }
button.part.spot:hover { outline: 2px solid #ffc400; }
.part.nospot { border-style: dashed; border-color: var(--bad); }
.part .q { color: var(--bad); }
.edit { display: flex; flex-direction: column; gap: 6px; }
.sec-headrow { flex-wrap: nowrap; }
.sec-t { font-weight: 700; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sec-runner { display: grid; grid-template-columns: 34px 1fr; gap: 6px; align-items: start; }
.sec-rname { font-size: 15px; padding-top: 2px; }
.edit textarea { width: 100%; font-family: Consolas, monospace; font-size: 13px; }
.w70 { width: 70px; padding: 2px 6px; }
.w50 { width: 56px; padding: 2px 6px; }
.runner { border: 1px solid var(--line); border-radius: 8px; }
.rgroup { margin-top: 4px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.runner.open { border-color: var(--accent); }
.rhead { display: grid; grid-template-columns: 48px 1fr auto auto; gap: 8px; align-items: center; width: 100%; border: 0; background: none; padding: 6px 8px; text-align: left; }
.rname small { font-size: 10px; margin-left: 2px; color: var(--muted); }
.rbody { padding: 4px 8px 8px; display: flex; flex-direction: column; gap: 8px; }
.cells { display: grid; grid-template-columns: repeat(auto-fill, minmax(30px, 1fr)); gap: 3px; }
.cell { padding: 2px 0; font-size: 12px; font-weight: 700; border-radius: 5px; }
.cell.done { background: var(--ok); border-color: var(--ok); color: #fff; }
.cell.manual { background: var(--ok-soft); border: 1.5px dashed var(--ok); color: var(--ok); }
.cell.gap { background: var(--bad-soft); border-color: var(--bad); color: var(--bad); }
.cell.spare { color: var(--muted); text-decoration: line-through; opacity: .7; }
.cell.picked { outline: 3px solid #ffc400; }
.legend { display: flex; gap: 10px; flex-wrap: wrap; }
.lg::before { content: ''; display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 4px; vertical-align: -1px; border: 1px solid var(--line); }
.lg.done::before { background: var(--ok); border-color: var(--ok); }
.lg.gap::before { background: var(--bad-soft); border-color: var(--bad); }
.lg.spare::before { opacity: .5; }
.partbox { background: var(--soft); border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
.gapbox { background: var(--bad-soft); border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 6px; }
.small-select { padding: 1px 4px; font-size: 12px; }
.confirm { align-items: center; }
button.danger { color: var(--bad); border-color: var(--bad); }
</style>
