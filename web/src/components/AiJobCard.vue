<script setup>
// One local-AI job: where it is (stage n/3, elapsed), what it produced, and the next thing to do
// with it — review the decals, open the assembly view, run again.
import { ref, computed } from 'vue';
import { api, JOB_LABEL } from '../api.js';

const props = defineProps({ job: { type: Object, required: true }, showKit: { type: Boolean, default: false } });
const emit = defineEmits(['changed']);
const showLog = ref(false);
const showAllWarn = ref(false);
const busy = ref(false);

const j = computed(() => props.job);
const r = computed(() => j.value.result);
const active = computed(() => ['queued', 'running'].includes(j.value.status));
const pct = computed(() => (j.value.total ? Math.round((j.value.done / j.value.total) * 100) : 0));
const cls = computed(() => ({ done: 'ok', failed: 'bad', cancelled: 'plain', running: '', queued: 'plain' })[j.value.status]);
const when = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

// stages this job runs, in order, and which one is current
const STAGES = [['classify', '쪽 종류'], ['parts', '부품'], ['decals', '데칼']];
const stages = computed(() => STAGES.filter(([k]) => j.value.options?.[k] !== false));
const stageNo = computed(() => stages.value.findIndex(([k]) => k === j.value.stage) + 1);
const minutes = (a, b) => {
  if (!a) return '';
  const m = Math.max(0, Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 60000));
  return m < 1 ? '1분 미만' : `${m}분`;
};

const kitLink = (mode) => `/kits/${j.value.kit_id}/view?mode=${mode}`;
async function rerun() {
  busy.value = true;
  try {
    await api.enqueueAi([j.value.kit_id], j.value.options);
    emit('changed');
  } finally {
    busy.value = false;
  }
}
async function cancel() {
  await api.cancelAi(j.value.id);
  emit('changed');
}
const warnings = computed(() => (showAllWarn.value ? r.value?.warnings ?? [] : (r.value?.warnings ?? []).slice(0, 3)));
</script>

<template>
  <div class="job" :class="job.status">
    <div class="row">
      <span class="badge" :class="cls">{{ JOB_LABEL[job.status] }}</span>
      <router-link v-if="showKit" :to="`/kits/${job.kit_id}`"><b>{{ job.kit_name }}</b></router-link>
      <span class="small muted">{{ job.message }}</span>
      <span class="spacer"></span>
      <span v-if="job.status === 'running'" class="small muted">{{ minutes(job.started_at) }} 경과</span>
      <span v-else-if="job.finished_at && job.started_at" class="small muted">{{ when(job.finished_at) }} · {{ minutes(job.started_at, job.finished_at) }} 걸림</span>
      <span v-else class="small muted">{{ when(job.created_at) }}</span>
      <button v-if="active" class="small" @click="cancel">취소</button>
    </div>

    <template v-if="job.status === 'running'">
      <div class="stages small">
        <span v-for="([k, label], i) in stages" :key="k" :class="{ now: k === job.stage, past: stageNo > i + 1 }">{{ i + 1 }}. {{ label }}</span>
      </div>
      <div v-if="job.total" class="bar"><span :style="{ width: pct + '%' }"></span></div>
    </template>

    <template v-if="r && job.status === 'done'">
      <div class="small summary">
        <template v-if="r.classified">쪽 종류 {{ r.classified }}쪽 판단 · </template>
        <template v-if="r.parts">부품 {{ r.parts.pages }}쪽 {{ r.parts.steps }}단계 · </template>
        <template v-if="r.decals">데칼 {{ r.decals.pages }}쪽 {{ r.decals.added + r.decals.kept }}개 · </template>
        <template v-if="r.skipped?.length">{{ r.skipped.join(', ') }} 건너뜀 · </template>
        <template v-if="!r.parts && !r.decals">새로 저장한 결과 없음</template>
        <span v-else class="muted">"결과 등록" 상태 — 검수하세요</span>
      </div>
      <div class="row actions">
        <router-link v-if="r.decals" :to="kitLink('review')"><button class="small primary">데칼 검수</button></router-link>
        <router-link v-if="r.parts" :to="kitLink('build')"><button class="small primary">조립 화면</button></router-link>
        <router-link :to="`/kits/${job.kit_id}`"><button class="small">키트 보기</button></router-link>
        <button class="small" :disabled="busy" title="같은 설정으로 한 번 더. 결과가 있는 쪽은 (건너뛰기 설정이면) 그대로 둡니다" @click="rerun">{{ job.options?.skipExisting === false ? '다시 분석' : '빠진 쪽 분석' }}</button>
      </div>
      <ul v-if="r.warnings?.length" class="warns small">
        <li v-for="(w, i) in warnings" :key="i">{{ w }}</li>
        <li v-if="r.warnings.length > 3"><button class="link" @click="showAllWarn = !showAllWarn">{{ showAllWarn ? '접기' : `확인할 점 ${r.warnings.length}개 모두 보기` }}</button></li>
      </ul>
    </template>

    <div v-if="job.status === 'failed' || job.status === 'cancelled'" class="row actions">
      <button class="small" :disabled="busy" @click="rerun">{{ job.status === 'failed' ? '다시 시도' : '다시 시작' }}</button>
      <span v-if="job.status === 'cancelled'" class="small muted">이미 저장된 쪽은 건너뛰고 이어서 합니다</span>
    </div>

    <button v-if="job.log" class="link small" @click="showLog = !showLog">{{ showLog ? '기록 닫기' : '기록 보기' }}</button>
    <pre v-if="showLog" class="log">{{ job.log }}</pre>
  </div>
</template>

<style scoped>
.job { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
.job.running { border-color: var(--accent); }
.stages { display: flex; gap: 12px; color: var(--muted); }
.stages .past { color: var(--ok); }
.stages .now { color: var(--accent); font-weight: 700; }
.bar { height: 6px; border-radius: 3px; background: var(--soft); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--accent); transition: width .3s; }
.actions { gap: 6px; }
.warns { margin: 0; padding-left: 18px; color: var(--warn); }
.log { max-height: 220px; overflow: auto; font-size: 12px; background: var(--soft); padding: 6px 8px; border-radius: 6px; margin: 0; white-space: pre-wrap; }
button.link { border: 0; background: none; color: var(--accent); padding: 0; align-self: flex-start; }
</style>
