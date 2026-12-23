<script setup>
// "로컬 AI로 분석" for one kit: options, queue it, follow the job. The work runs on the server
// (server/ai/), so this panel can be closed — the job keeps going.
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { api } from '../api.js';
import AiJobCard from './AiJobCard.vue';

const props = defineProps({ kit: { type: Object, required: true } });
const emit = defineEmits(['saved']);

const status = ref(null);
const jobs = ref([]);
const opts = ref({ classify: true, parts: true, locate: true, decals: true, skipExisting: true });
const error = ref('');
// newest job, unless it was cancelled and an earlier run finished (cancelling changes nothing saved)
const latest = computed(() => {
  const j = jobs.value[0] ?? null;
  if (j?.status !== 'cancelled') return j;
  return jobs.value.find((x) => x.status !== 'cancelled') ?? j;
});
const remote = computed(() => status.value?.provider === 'claude'); // pages leave this PC
const active = computed(() => latest.value && ['queued', 'running'].includes(latest.value.status));

let timer = 0;
let lastDoneId = null;
async function refresh() {
  try {
    jobs.value = await api.aiJobs(props.kit.id);
    const j = latest.value;
    // a job just finished: the kit's roles / parse statuses changed
    if (j && j.status === 'done' && lastDoneId !== null && lastDoneId !== j.id) emit('saved');
    if (j && !['queued', 'running'].includes(j.status)) lastDoneId = j.id;
    else if (lastDoneId === null) lastDoneId = 0;
  } catch (e) {
    error.value = e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, active.value ? 2000 : 15000);
}
async function start() {
  error.value = '';
  try {
    await api.enqueueAi([props.kit.id], opts.value);
    lastDoneId = 0;
    refresh();
  } catch (e) {
    error.value = e.message;
  }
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
const tagged = computed(() => props.kit.documents.some((d) => d.pages.some((p) => p.role !== 'other')));
</script>

<template>
  <div class="local">
    <div class="row" style="align-items: baseline">
      <strong>{{ remote ? 'Claude API' : '로컬 AI' }}</strong>
      <span v-if="status?.ok" class="small muted">{{ status.model }} · {{ remote ? '쪽 이미지를 Anthropic으로 보내 분석(요금 발생)' : '이 PC에서 분석' }}, 창을 닫아도 계속됩니다</span>
      <span v-else-if="status" class="small bad-text">{{ status.msg }}</span>
    </div>
    <div class="row opts small">
      <label><input v-model="opts.classify" type="checkbox" /> 쪽 종류 판단<span class="muted">{{ tagged ? ' (표시 안 된 쪽만)' : ' (전체 쪽)' }}</span></label>
      <label><input v-model="opts.parts" type="checkbox" /> 부품</label>
      <label title="단계 부품이 그림 어디에 인쇄돼 있는지 — 단계 부품은 바꾸지 않습니다"><input v-model="opts.locate" type="checkbox" /> 부품 위치</label>
      <label><input v-model="opts.decals" type="checkbox" /> 데칼</label>
      <label><input v-model="opts.skipExisting" type="checkbox" /> 이미 결과가 있는 쪽은 건너뛰기</label>
    </div>
    <div class="row">
      <button class="primary small" :disabled="active || !status?.ok || !(opts.parts || opts.locate || opts.decals || opts.classify)" @click="start">{{ remote ? 'Claude API로 분석' : '로컬 AI로 분석' }}</button>
      <span class="small muted">쪽 표시를 안 해도 됩니다. 결과는 "결과 등록" 상태로 저장되니 검수하세요.</span>
    </div>
    <div v-if="error" class="notice bad small">{{ error }}</div>
    <AiJobCard v-if="latest" :job="latest" @changed="refresh" />
  </div>
</template>

<style scoped>
.local { display: flex; flex-direction: column; gap: 8px; padding: 10px 0; border-bottom: 1px solid var(--line); }
.opts { gap: 14px; flex-wrap: wrap; }
.bad-text { color: var(--bad); }
</style>
