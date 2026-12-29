<script setup>
// Check off everything that is left of a kit at once. The parent opens it with ask(reason):
//   button: the person asked for it · import: results came into a finished kit · complete: just set to "완성"
import { ref, computed, nextTick } from 'vue';
import { api } from '../api.js';

const props = defineProps({ kit: { type: Object, required: true } });
const emit = defineEmits(['update']);

const reason = ref('');
const steps = ref(false);
const decals = ref(false);
const result = ref(null); // the last marking, while it can still be taken back
const undone = ref(false);
const busy = ref(false);
const error = ref('');
const box = ref(null);

const stepsLeft = computed(() => props.kit.step_total - props.kit.step_done);
const decalsLeft = computed(() => props.kit.decal_total - props.kit.decal_done);
const TITLE = {
  button: '남은 것을 한 번에 완료로 표시합니다.',
  import: '이미 완성한 키트예요. 모두 완료로 표시할까요?',
  complete: '완성으로 바꿨습니다. 남은 것도 완료로 표시할까요?',
};
const summary = computed(() => [
  result.value?.steps && `조립 ${result.value.steps}단계`,
  result.value?.decals && `데칼 ${result.value.decals}장`,
].filter(Boolean).join(', '));

async function ask(why) {
  if (!stepsLeft.value && !decalsLeft.value) return;
  reason.value = why;
  steps.value = stepsLeft.value > 0;
  // a built kit can still be waiting for its decals
  decals.value = decalsLeft.value > 0 && why !== 'complete';
  result.value = null;
  undone.value = false;
  error.value = '';
  await nextTick();
  box.value?.scrollIntoView({ block: 'nearest' }); // the import buttons are further down the page
}
async function run(fn) {
  busy.value = true;
  error.value = '';
  try {
    await fn();
  } catch (e) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}
const mark = () =>
  run(async () => {
    const r = await api.markDone(props.kit.id, { steps: steps.value, decals: decals.value });
    result.value = r;
    reason.value = '';
    emit('update', r.kit);
  });
const undo = () =>
  run(async () => {
    const r = await api.undoMarkDone(props.kit.id, result.value.undo);
    result.value = null;
    undone.value = true;
    emit('update', r.kit);
  });
defineExpose({ ask });
</script>

<template>
  <div v-if="reason" ref="box" class="card mark-done">
    <strong>{{ TITLE[reason] }}</strong>
    <div class="row" style="margin-top: 8px">
      <label v-if="stepsLeft"><input type="checkbox" v-model="steps" /> 조립 {{ stepsLeft }}단계</label>
      <label v-if="decalsLeft"><input type="checkbox" v-model="decals" /> 데칼 {{ decalsLeft }}장</label>
      <button class="primary" :disabled="busy || (!steps && !decals)" @click="mark">완료로 표시</button>
      <button :disabled="busy" @click="reason = ''">{{ reason === 'button' ? '취소' : '나중에' }}</button>
    </div>
    <div class="muted small" style="margin-top: 6px">이미 완료한 것은 그대로 둡니다. 완료한 날짜는 오늘로 남습니다.</div>
  </div>
  <div v-else-if="result" class="notice row">
    <span>완료로 표시했습니다: {{ summary }}</span>
    <button class="small" :disabled="busy" @click="undo">되돌리기</button>
  </div>
  <div v-else-if="undone" class="notice">되돌렸습니다. 원래 완료했던 것은 그대로입니다.</div>
  <div v-if="error" class="notice bad">{{ error }}</div>
</template>

<style scoped>
.mark-done { scroll-margin-top: 80px; }
</style>
