<script setup>
// Assembly-step marks for one page (build mode): a ring around each printed step number
// ("06-4"), green with a check when the step is done. Click selects, drag fixes a misplaced label.
// Screen-pixel viewBox like DecalLayer, coordinates stored as 0..1.
import { ref, computed } from 'vue';

const props = defineProps({
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  steps: { type: Array, default: () => [] },
  selectedId: { type: Number, default: null },
});
const emit = defineEmits(['select', 'move']);

const svg = ref(null);
const R = computed(() => Math.max(20, props.width * 0.03));

function toPage(e) {
  const r = svg.value.getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
}
let press = null;
const dragPos = ref(null);
function onDown(e, s) {
  if (e.button !== 0) return;
  e.stopPropagation(); // no stage panning
  e.currentTarget.setPointerCapture(e.pointerId);
  press = { id: s.id, sx: e.clientX, sy: e.clientY, moved: false };
}
function onMove(e, s) {
  if (!press || press.id !== s.id) return;
  if (!press.moved && Math.hypot(e.clientX - press.sx, e.clientY - press.sy) < 5) return;
  press.moved = true;
  dragPos.value = { id: s.id, ...toPage(e) };
}
function onUp(e, s) {
  if (!press || press.id !== s.id) return;
  const moved = press.moved && dragPos.value;
  press = null;
  if (moved) emit('move', s, dragPos.value.x, dragPos.value.y);
  dragPos.value = null;
  emit('select', s);
}
const pos = (s) => {
  const p = dragPos.value?.id === s.id ? dragPos.value : s;
  return { x: p.x * props.width, y: p.y * props.height };
};
</script>

<template>
  <svg ref="svg" class="step-layer" :viewBox="`0 0 ${width} ${height}`" :width="width" :height="height">
    <g
      v-for="s in steps"
      :key="s.id"
      :data-step="s.id"
      class="st"
      :class="{ done: s.completed, selected: s.id === selectedId }"
      :transform="`translate(${pos(s).x} ${pos(s).y})`"
      @pointerdown="onDown($event, s)"
      @pointermove="onMove($event, s)"
      @pointerup="onUp($event, s)"
      @pointercancel="press = null; dragPos = null"
    >
      <title>{{ s.step_no }}{{ s.completed ? ' · 완료' : '' }}</title>
      <circle class="hit" :r="R * 1.3" />
      <circle v-if="s.id === selectedId" class="sel" :r="R * 1.3 + 4" />
      <circle class="ring" :r="R * 1.3" />
      <g v-if="s.completed" :transform="`translate(${R * 1.05} ${-R * 1.05})`">
        <circle class="badge" :r="R * 0.5" />
        <path class="check" :d="`M ${-R * 0.25} 0 L ${-R * 0.06} ${R * 0.2} L ${R * 0.28} ${-R * 0.2}`" />
      </g>
    </g>
  </svg>
</template>

<style scoped>
.step-layer { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
.hit { fill: transparent; pointer-events: all; cursor: pointer; }
.ring { fill: none; stroke: #4263eb; stroke-width: 3; stroke-dasharray: 7 5; pointer-events: none; }
.st.done .ring { stroke: #13835c; stroke-dasharray: none; fill: rgb(19 131 92 / 0.12); }
.badge { fill: #13835c; stroke: #fff; stroke-width: 2; }
.check { fill: none; stroke: #fff; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; }
.sel { fill: none; stroke: #ffc400; stroke-width: 4; }
.st:hover .ring { stroke-width: 4; }
</style>
