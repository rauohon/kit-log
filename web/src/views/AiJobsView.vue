<script setup>
// The local AI queue: pick kits from the list, follow what runs, go from a finished job straight
// to review. Jobs run on the server one at a time and continue when this page is closed.
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { api, JOB_LABEL, PARSE_LABEL, BUILD_LABEL } from '../api.js';
import AiJobCard from '../components/AiJobCard.vue';

const jobs = ref([]);
const kits = ref([]);
const status = ref(null);
const error = ref('');
const notice = ref('');
const picked = ref(new Set());
// same choices as a kit's own "로컬 AI" panel; apply to every kit queued from this page
const opts = ref({ classify: true, parts: true, locate: true, decals: true, skipExisting: true });
const anyStage = computed(() => opts.value.classify || opts.value.parts || opts.value.locate || opts.value.decals);
const filter = ref({ q: '', onlyIncomplete: true, onlyNew: false }); // finished models need no tracking: shown only on request
let timer = 0;

const active = computed(() => jobs.value.filter((j) => ['queued', 'running'].includes(j.status)));
const finished = computed(() => jobs.value.filter((j) => !['queued', 'running'].includes(j.status)));
// the job that tells a kit's state (list is newest first): the newest one, but a cancelled run
// doesn't hide an earlier finished one — cancelling changes nothing that was saved
const lastJob = computed(() => {
  const m = new Map();
  for (const j of jobs.value) {
    const cur = m.get(j.kit_id);
    if (!cur || (cur.status === 'cancelled' && j.status !== 'cancelled')) m.set(j.kit_id, j);
  }
  return m;
});
const isNew = (k) => k.decal_parse_status === 'none' && k.parts_parse_status === 'none';
const waiting = (k) => ['queued', 'running'].includes(lastJob.value.get(k.id)?.status);
const rows = computed(() => {
  const q = filter.value.q.trim().toLowerCase();
  return kits.value.filter((k) =>
    k.document_count > 0 &&
    (!filter.value.onlyIncomplete || k.build_status !== 'complete') &&
    (!filter.value.onlyNew || isNew(k)) &&
    (!q || k.name.toLowerCase().includes(q) || (k.series ?? '').toLowerCase().includes(q) || (k.manufacturer ?? '').toLowerCase().includes(q)),
  );
});
// suggestion: unfinished kits never analysed (a finished model needs no decal/part tracking)
const suggested = computed(() => kits.value.filter((k) => k.document_count > 0 && k.build_status !== 'complete' && isNew(k) && !waiting(k)));
const pickedPages = computed(() => kits.value.filter((k) => picked.value.has(k.id)).reduce((n, k) => n + k.page_count, 0));

function toggle(id) {
  const s = new Set(picked.value);
  s.has(id) ? s.delete(id) : s.add(id);
  picked.value = s;
}
const allShown = computed(() => rows.value.length > 0 && rows.value.every((k) => picked.value.has(k.id) || waiting(k)));
function toggleAll() {
  picked.value = allShown.value ? new Set() : new Set(rows.value.filter((k) => !waiting(k)).map((k) => k.id));
}
function pickSuggested() {
  picked.value = new Set(suggested.value.map((k) => k.id));
}

// a row's own button always runs everything (the choices above belong to the selection bar)
const ALL = { classify: true, parts: true, locate: true, decals: true, skipExisting: true };
async function queue(ids, options = opts.value) {
  if (!ids.length) return;
  error.value = '';
  try {
    const r = await api.enqueueAi(ids, { ...options });
    const added = r.filter((x) => !x.already).length;
    notice.value = `대기열에 ${added}개 넣었습니다${r.length - added ? ` (이미 대기 중 ${r.length - added}개)` : ''}.`;
    picked.value = new Set();
    refresh();
  } catch (e) {
    error.value = e.message;
  }
}

async function refresh() {
  try {
    [jobs.value, kits.value] = await Promise.all([api.aiJobs(), api.kits()]);
    error.value = '';
  } catch (e) {
    error.value = e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, active.value.length ? 3000 : 15000);
}
onMounted(async () => {
  refresh();
  try {
    status.value = await api.aiStatus();
  } catch (e) {
    status.value = { ok: false, msg: e.message };
  }
});
onBeforeUnmount(() => clearTimeout(timer));

const jobCls = (s) => ({ done: 'ok', failed: 'bad', cancelled: 'plain', running: '', queued: 'plain' })[s];
const parseCls = (s) => ({ reviewed: 'ok', imported: 'warn', failed: 'bad' })[s] ?? 'plain';
</script>

<template>
  <div class="page-head">
    <div>
      <h1>AI 작업</h1>
      <div class="small muted">{{ status?.provider === 'claude' ? '쪽 이미지를 Anthropic으로 보내 Claude API로 키트를 하나씩 분석합니다(요금 발생).' : '이 PC의 로컬 AI가 키트를 하나씩 분석합니다.' }} 창을 닫아도 계속되고, 서버를 다시 켜면 이어서 합니다.</div>
    </div>
  </div>
  <div v-if="status && !status.ok" class="notice bad">{{ status.msg }}</div>
  <div v-if="error" class="notice bad">{{ error }}</div>
  <div v-if="notice" class="notice">{{ notice }}</div>

  <div v-if="active.length" class="card">
    <h2>진행·대기 <span class="muted small">{{ active.length }}</span></h2>
    <div class="list">
      <AiJobCard v-for="j in active" :key="j.id" :job="j" show-kit @changed="refresh" />
    </div>
  </div>

  <div class="card">
    <div class="row" style="align-items: baseline">
      <h2 style="margin: 0">키트</h2>
      <span class="small muted" v-if="status?.ok">모델 {{ status.model }}</span>
    </div>
    <div class="row filters">
      <input v-model="filter.q" placeholder="이름·작품·제조사 찾기" />
      <label class="small"><input v-model="filter.onlyIncomplete" type="checkbox" /> 미완성만</label>
      <label class="small"><input v-model="filter.onlyNew" type="checkbox" /> 분석 안 한 것만</label>
      <span class="spacer"></span>
      <button v-if="suggested.length" class="small" @click="pickSuggested" title="완성하지 않았고 데칼·부품 결과가 하나도 없는 키트">분석 안 한 미완성 키트 {{ suggested.length }}개 고르기</button>
    </div>
    <div v-if="picked.size" class="row pickbar">
      <b>{{ picked.size }}개 선택</b><span class="small muted">약 {{ pickedPages }}쪽</span>
      <button class="primary small" :disabled="!status?.ok || !anyStage" @click="queue([...picked])">선택한 키트 분석</button>
      <button class="small" @click="picked = new Set()">선택 해제</button>
      <div class="opts small">
        <label title="표시 안 된 쪽만 (사람이 고른 쪽 종류는 그대로)"><input v-model="opts.classify" type="checkbox" /> 쪽 종류 판단</label>
        <label><input v-model="opts.parts" type="checkbox" /> 부품</label>
        <label title="단계 부품이 그림 어디에 인쇄돼 있는지 — 단계 부품은 바꾸지 않습니다"><input v-model="opts.locate" type="checkbox" /> 부품 위치</label>
        <label><input v-model="opts.decals" type="checkbox" /> 데칼</label>
        <label><input v-model="opts.skipExisting" type="checkbox" /> 이미 결과가 있는 쪽은 건너뛰기</label>
      </div>
    </div>
    <table class="kits">
      <thead>
        <tr>
          <th><input type="checkbox" :checked="allShown" title="보이는 키트 모두" @change="toggleAll" /></th>
          <th>키트</th>
          <th class="hide-sm">쪽</th>
          <th>데칼</th>
          <th>부품</th>
          <th>AI 분석</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="k in rows" :key="k.id" :class="{ sel: picked.has(k.id) }">
          <td><input type="checkbox" :checked="picked.has(k.id)" :disabled="waiting(k)" @change="toggle(k.id)" /></td>
          <td>
            <router-link :to="`/kits/${k.id}`">{{ k.name }}</router-link>
            <span v-if="k.build_status === 'complete'" class="badge ok tiny">{{ BUILD_LABEL.complete }}</span>
            <div class="small muted">{{ [k.manufacturer, k.series].filter(Boolean).join(' · ') }}</div>
          </td>
          <td class="hide-sm small muted">{{ k.page_count }}</td>
          <td><span class="badge" :class="parseCls(k.decal_parse_status)">{{ PARSE_LABEL[k.decal_parse_status] }}</span><span v-if="k.decal_total" class="small muted"> {{ k.decal_done }}/{{ k.decal_total }}</span></td>
          <td><span class="badge" :class="parseCls(k.parts_parse_status)">{{ PARSE_LABEL[k.parts_parse_status] }}</span><span v-if="k.step_total" class="small muted"> {{ k.step_done }}/{{ k.step_total }}단계</span></td>
          <td>
            <template v-if="lastJob.get(k.id)">
              <span class="badge" :class="jobCls(lastJob.get(k.id).status)">{{ JOB_LABEL[lastJob.get(k.id).status] }}</span>
              <span v-if="lastJob.get(k.id).status === 'running' && lastJob.get(k.id).total" class="small muted"> {{ Math.round((lastJob.get(k.id).done / lastJob.get(k.id).total) * 100) }}%</span>
            </template>
            <span v-else class="small muted">—</span>
          </td>
          <td class="acts">
            <button v-if="!waiting(k)" class="small" :disabled="!status?.ok" @click="queue([k.id], ALL)" :title="isNew(k) ? '' : '결과가 있는 쪽은 그대로 두고, 아직 결과가 없는 쪽만 읽습니다'">{{ isNew(k) ? '분석' : '빠진 쪽 분석' }}</button>
            <router-link v-if="k.decal_total && k.decal_parse_status !== 'reviewed'" :to="`/kits/${k.id}/view?mode=review`"><button class="small">데칼 검수</button></router-link>
            <router-link v-if="k.step_total" :to="`/kits/${k.id}/view?mode=build`"><button class="small">조립</button></router-link>
          </td>
        </tr>
        <tr v-if="!rows.length"><td colspan="7" class="muted small">조건에 맞는 키트가 없습니다.</td></tr>
      </tbody>
    </table>
    <div class="small muted" style="margin-top: 6px">"빠진 쪽 분석"은 결과가 있는 쪽(검수한 것 포함)과 직접 붙인 쪽 표시는 그대로 두고, 아직 결과가 없는 쪽만 읽습니다. 쪽 표시는 안 해도 됩니다.</div>
  </div>

  <div class="card">
    <h2>끝난 작업 <span class="muted small">{{ finished.length }}</span></h2>
    <div v-if="!finished.length" class="muted small">아직 없습니다.</div>
    <div class="list">
      <AiJobCard v-for="j in finished" :key="j.id" :job="j" show-kit @changed="refresh" />
    </div>
  </div>
</template>

<style scoped>
.list { display: flex; flex-direction: column; gap: 8px; }
.filters { margin: 10px 0; gap: 12px; flex-wrap: wrap; }
.filters input[type='text'], .filters input:not([type]) { min-width: 200px; }
.pickbar { flex-wrap: wrap; }
.pickbar .opts { flex-basis: 100%; display: flex; gap: 14px; flex-wrap: wrap; }
.pickbar { position: sticky; top: 58px; z-index: 3; background: var(--soft); border: 1px solid var(--accent); border-radius: 8px; padding: 6px 10px; margin-bottom: 8px; }
.kits { width: 100%; border-collapse: collapse; }
.kits th, .kits td { padding: 6px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: middle; }
.kits th { font-size: 12px; color: var(--muted); font-weight: 600; }
.kits tr.sel { background: var(--soft); }
.kits td.acts { white-space: nowrap; text-align: right; }
.kits td.acts > * { margin-left: 4px; }
.tiny { font-size: 10px; padding: 0 6px; margin-left: 6px; }
@media (max-width: 700px) { .hide-sm { display: none; } }
</style>
