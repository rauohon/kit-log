<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { requestThumb } from '../thumbs.js';

const props = defineProps({ page: { type: Object, required: true }, kind: { type: String, required: true } });
const el = ref(null);
const url = ref('');
const failed = ref(false);
let job = null;
let gone = false;

function start() {
  if (url.value || job || failed.value) return;
  if (props.kind !== 'pdf') return (url.value = `/api/files/${props.page.source_file_id}`);
  job = requestThumb(props.page);
  job.promise.then(
    (u) => { if (gone) URL.revokeObjectURL(u); else url.value = u; },
    () => (failed.value = true),
  );
}
function stop() {
  if (job && !url.value && job.cancel()) job = null; // scrolled past before its turn
}
let io;
onMounted(() => {
  io = new IntersectionObserver(([e]) => (e.isIntersecting ? start() : stop()), { rootMargin: '300px' });
  io.observe(el.value);
});
onBeforeUnmount(() => {
  gone = true;
  io.disconnect();
  stop();
  if (url.value.startsWith('blob:')) URL.revokeObjectURL(url.value);
});
</script>

<template>
  <div ref="el" class="thumb" :style="{ aspectRatio: `${page.width} / ${page.height}` }">
    <img v-if="url" :src="url" alt="" draggable="false" decoding="async" @error="failed = true; url = ''" />
    <span v-else class="small">{{ failed ? '그림을 열 수 없음' : '…' }}</span>
  </div>
</template>

<style scoped>
.thumb { width: 100%; background: #fff; color: #617086; display: grid; place-items: center; overflow: hidden; }
.thumb img { width: 100%; height: 100%; display: block; object-fit: contain; user-select: none; }
</style>
