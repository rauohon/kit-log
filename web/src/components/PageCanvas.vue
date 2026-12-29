<script setup>
// Draws one manual page at `scale` (CSS px per page unit) and hosts an SVG overlay.
// Overlay coordinates are normalized 0..1 (viewBox 0 0 1 1), so anything drawn there
// stays on the same spot of the page at every zoom level.
import { ref, watch, onBeforeUnmount, computed } from 'vue';
import { getPdf, hasNotes, notesMode } from '../pdf.js';

const props = defineProps({
  page: { type: Object, required: true }, // { source_file_id, file_page, width, height }
  kind: { type: String, required: true }, // 'pdf' | 'images'
  scale: { type: Number, required: true },
  notes: { type: Boolean, default: true }, // draw the notes added on top of the PDF
});
const emit = defineEmits(['rendered', 'error', 'has-notes']);

const canvas = ref(null);
const loading = ref(true);
const cssW = computed(() => Math.round(props.page.width * props.scale));
const cssH = computed(() => Math.round(props.page.height * props.scale));

// Browsers cap canvas size; big scans (e.g. 2927x4000pt) at high zoom would exceed it.
// Past this pixel budget the canvas is stretched by CSS instead (slightly soft, never blank).
const MAX_CANVAS_PIXELS = 32e6;

let task = null;
let timer = null;
let renderedKey = '';

async function renderPdf() {
  const key = `${props.page.source_file_id}:${props.page.file_page}`;
  task?.cancel();
  task = null;
  try {
    const doc = await getPdf(props.page.source_file_id);
    const p = await doc.getPage(props.page.file_page);
    const dpr = window.devicePixelRatio || 1;
    let s = props.scale * dpr;
    const base = p.getViewport({ scale: 1 });
    const area = base.width * base.height * s * s;
    if (area > MAX_CANVAS_PIXELS) s *= Math.sqrt(MAX_CANVAS_PIXELS / area);
    const viewport = p.getViewport({ scale: s });
    // Render offscreen, then swap, so the old image stays visible while zooming.
    const off = document.createElement('canvas');
    off.width = Math.floor(viewport.width);
    off.height = Math.floor(viewport.height);
    task = p.render({ canvas: off, viewport, annotationMode: notesMode(props.notes) });
    await task.promise;
    const c = canvas.value;
    if (!c) return;
    c.width = off.width;
    c.height = off.height;
    c.getContext('2d').drawImage(off, 0, 0);
    if (renderedKey !== key) hasNotes(p).then((yes) => yes && emit('has-notes')).catch(() => {});
    renderedKey = key;
    loading.value = false;
    emit('rendered');
  } catch (e) {
    if (e?.name === 'RenderingCancelledException') return;
    loading.value = false;
    emit('error', e);
  }
}

// New page: render right away. Zoom only: stretch now, re-render when zooming settles.
watch(
  () => [props.page.source_file_id, props.page.file_page, props.kind],
  () => {
    loading.value = true;
    if (props.kind === 'pdf') {
      clearTimeout(timer);
      renderPdf();
    }
  },
  { immediate: true },
);
watch(
  () => props.scale,
  () => {
    if (props.kind !== 'pdf' || !renderedKey) return;
    clearTimeout(timer);
    timer = setTimeout(renderPdf, 180);
  },
);
watch(
  () => props.notes,
  () => {
    if (props.kind !== 'pdf') return;
    clearTimeout(timer);
    renderPdf();
  },
);

onBeforeUnmount(() => {
  clearTimeout(timer);
  task?.cancel();
});
</script>

<template>
  <div class="page" :style="{ width: cssW + 'px', height: cssH + 'px' }">
    <canvas v-if="kind === 'pdf'" ref="canvas" class="layer"></canvas>
    <img
      v-else
      class="layer"
      :src="`/api/files/${page.source_file_id}`"
      draggable="false"
      alt=""
      @load="loading = false; emit('rendered')"
      @error="(e) => { loading = false; emit('error', e); }"
    />
    <svg class="layer overlay" viewBox="0 0 1 1" preserveAspectRatio="none">
      <slot :scale="scale" :width="cssW" :height="cssH" />
    </svg>
    <div v-if="loading" class="loading">불러오는 중…</div>
  </div>
</template>

<style scoped>
.page { position: relative; background: #fff; box-shadow: 0 2px 14px rgb(0 0 0 / 0.18); flex: none; }
.layer { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
img.layer { user-select: none; }
.overlay { overflow: visible; }
.loading { position: absolute; inset: 0; display: grid; place-items: center; color: #617086; font-size: 14px; }
</style>
