<script setup>
// Click through the folders of this PC and choose one. `within` keeps the choice inside a folder.
import { ref, computed, onMounted } from 'vue';
import { api } from '../api.js';

const props = defineProps({
  start: { type: String, default: '' },
  within: { type: String, default: '' },
  title: { type: String, default: '폴더 고르기' },
});
const emit = defineEmits(['pick', 'close']);
const dialog = ref(null);
const places = ref([]);
const cur = ref(null); // null = the list of places
const error = ref('');
const busy = ref(false);
const typed = ref(''); // a path pasted from Explorer
const goTyped = () => typed.value.trim() && open(typed.value.trim().replace(/^"(.*)"$/, '$1'));

const norm = (p) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
const inside = (p) => !props.within || norm(p) === norm(props.within) || norm(p).startsWith(norm(props.within) + '/');
const canUp = computed(() => cur.value && (props.within ? cur.value.parent && inside(cur.value.parent) : true));
const isDrive = computed(() => cur.value && !cur.value.parent);

async function open(path) {
  busy.value = true;
  error.value = '';
  try {
    cur.value = await api.folders(path);
    return true;
  } catch (e) {
    error.value = e.message;
    return false;
  } finally {
    busy.value = false;
  }
}
async function showPlaces() {
  cur.value = null;
  error.value = '';
  try {
    if (!places.value.length) places.value = (await api.folders()).places;
  } catch (e) {
    error.value = e.message;
  }
}
const up = () => (cur.value.parent ? open(cur.value.parent) : showPlaces());

onMounted(async () => {
  dialog.value.showModal();
  if (props.start && inside(props.start) && (await open(props.start))) return;
  if (props.within) await open(props.within);
  else await showPlaces();
});
</script>

<template>
  <dialog ref="dialog" class="picker" @close="emit('close')">
    <h2>{{ title }}</h2>
    <div class="row">
      <button class="small" :disabled="!canUp || busy" @click="up">↑ 위로</button>
      <button v-if="!within" class="small" :disabled="!cur || busy" @click="showPlaces">처음 목록</button>
      <span class="path small">{{ cur ? cur.path : '어디에 있나요?' }}</span>
    </div>
    <div class="row" style="margin-top: 10px">
      <input type="text" v-model="typed" style="flex: 1; min-width: 0" placeholder="탐색기에서 복사한 경로 붙여넣기" @keydown.enter="goTyped" />
      <button class="small" :disabled="!typed.trim() || busy" @click="goTyped">이동</button>
    </div>
    <div v-if="error" class="notice bad small" style="margin: 10px 0 0">{{ error }}</div>
    <div class="list">
      <template v-if="cur">
        <button v-for="f in cur.folders" :key="f.path" class="item" :disabled="busy" @click="open(f.path)">📁 {{ f.name }}</button>
        <div v-if="!cur.folders.length" class="muted small empty">안에 다른 폴더가 없습니다.</div>
      </template>
      <button v-for="p in cur ? [] : places" :key="p.path" class="item" :disabled="busy" @click="open(p.path)">📁 {{ p.label }} <span class="muted small">{{ p.path }}</span></button>
    </div>
    <div class="muted small">
      <template v-if="!cur">매뉴얼을 모아 둔 폴더를 눌러 들어가세요.</template>
      <template v-else-if="isDrive">드라이브 전체는 고를 수 없습니다. 매뉴얼이 있는 폴더로 들어가세요.</template>
      <template v-else>이 폴더에 바로 있는 매뉴얼 파일: PDF {{ cur.manuals.pdf }}개 · 이미지 {{ cur.manuals.images }}장. 안쪽 폴더의 매뉴얼도 함께 찾습니다.</template>
    </div>
    <div class="row" style="margin-top: 14px">
      <button class="primary" :disabled="!cur || isDrive || busy" @click="emit('pick', cur.path)">이 폴더로 정하기</button>
      <button @click="dialog.close()">취소</button>
    </div>
  </dialog>
</template>

<style scoped>
.picker { width: min(640px, 94vw); padding: 20px 22px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--paper); color: var(--ink); }
.picker::backdrop { background: rgb(0 0 0 / 0.4); }
.path { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.list { height: 320px; overflow-y: auto; margin: 10px 0; border: 1px solid var(--line); border-radius: 8px; }
.item { display: block; width: 100%; padding: 8px 12px; border: 0; border-radius: 0; background: none; color: inherit; text-align: left; font-weight: 400; }
.item:hover, .item:focus-visible { background: var(--soft); }
.empty { padding: 12px; }
</style>
