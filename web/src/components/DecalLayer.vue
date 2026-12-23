<script setup>
// Decal overlay for one page, laid over the page slot in the viewer.
// Drawn in screen pixels (viewBox = slot size) so circles stay round and hit targets keep a
// minimum on-screen size at every zoom; stored coordinates stay normalized 0..1.
//   view   : slashes only, no interaction
//   review : coloured markers + number labels; drag to move, click to select, "add" tool places new ones
//   work   : click a number to advance its progress (0 → 1 → … → count → 0); "slash" tool draws free slashes
import { ref, computed } from 'vue';

const props = defineProps({
  pageId: { type: Number, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  locations: { type: Array, default: () => [] },
  marks: { type: Array, default: () => [] },
  mode: { type: String, default: 'view' }, // view | review | work
  tool: { type: String, default: '' }, // '' | add | slash
  selectedId: { type: Number, default: null },
});
const emit = defineEmits(['select', 'advance', 'move', 'add', 'add-mark', 'delete-mark']);

const svg = ref(null);
// on-screen radius: at least 16px (32px target), grows with the page so it covers the printed mark
const R = computed(() => Math.max(16, props.width * 0.011));
const SLASH = '#1f6fff';

function toPage(e) {
  const r = svg.value.getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
}

// ---- marker drag / click ----
let press = null;
const dragPos = ref(null); // { id, x, y } normalized, while dragging
function onMarkerDown(e, loc) {
  if (props.mode === 'view' || props.tool) return;
  if (e.button !== 0) return;
  e.stopPropagation(); // keep the stage from panning
  e.currentTarget.setPointerCapture(e.pointerId);
  press = { id: loc.id, sx: e.clientX, sy: e.clientY, moved: false };
}
function onMarkerMove(e, loc) {
  if (!press || press.id !== loc.id) return;
  if (!press.moved && Math.hypot(e.clientX - press.sx, e.clientY - press.sy) < 4) return;
  if (props.mode !== 'review') return;
  press.moved = true;
  dragPos.value = { id: loc.id, ...toPage(e) };
}
function onMarkerUp(e, loc) {
  if (!press || press.id !== loc.id) return;
  const p = press;
  press = null;
  if (p.moved && dragPos.value) {
    const { x, y } = dragPos.value;
    dragPos.value = null;
    emit('move', loc, x, y);
    return;
  }
  dragPos.value = null;
  if (props.mode === 'work') emit('advance', loc);
  emit('select', loc);
}
const posOf = (loc) => (dragPos.value?.id === loc.id ? dragPos.value : loc);

// ---- tools on the background ----
const drawing = ref(null); // { x1, y1, x2, y2 } normalized
function onBgDown(e) {
  if (e.button !== 0) return;
  e.stopPropagation();
  const p = toPage(e);
  if (props.tool === 'add') return emit('add', props.pageId, p.x, p.y);
  if (props.tool === 'slash') {
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.value = { x1: p.x, y1: p.y, x2: p.x, y2: p.y };
  }
}
function onBgMove(e) {
  if (!drawing.value) return;
  const p = toPage(e);
  drawing.value = { ...drawing.value, x2: p.x, y2: p.y };
}
function onBgUp() {
  const d = drawing.value;
  drawing.value = null;
  if (!d) return;
  const lenPx = Math.hypot((d.x2 - d.x1) * props.width, (d.y2 - d.y1) * props.height);
  if (lenPx < 6) {
    // a plain click: a standard slash centred on the point, the size of a number mark
    const dx = (R.value * 0.9) / props.width;
    const dy = (R.value * 0.9) / props.height;
    const c = (v) => Math.min(1, Math.max(0, v));
    emit('add-mark', props.pageId, { x1: c(d.x1 - dx), y1: c(d.y1 + dy), x2: c(d.x1 + dx), y2: c(d.y1 - dy) });
  } else emit('add-mark', props.pageId, d);
}
function onMarkClick(e, m) {
  if (props.mode !== 'work' || props.tool !== 'slash') return;
  e.stopPropagation();
  emit('delete-mark', m);
}

const px = (loc) => ({ x: posOf(loc).x * props.width, y: posOf(loc).y * props.height });
function kindOf(loc) {
  if (loc.confidence != null && loc.confidence < 0.6) return 'doubt';
  if (loc.opposite_of_id) return 'opp';
  if (loc.count > 1) return 'both';
  return 'one';
}
</script>

<template>
  <svg
    ref="svg"
    class="decal-layer"
    :class="[mode, tool && 'tool-' + tool]"
    :viewBox="`0 0 ${width} ${height}`"
    :width="width"
    :height="height"
  >
    <rect
      v-if="tool && mode !== 'view'"
      class="bg"
      x="0" y="0" :width="width" :height="height"
      @pointerdown="onBgDown" @pointermove="onBgMove" @pointerup="onBgUp" @pointercancel="drawing = null"
    />

    <!-- free slashes -->
    <g v-for="m in marks" :key="'m' + m.id" class="free" @pointerdown="onMarkClick($event, m)">
      <line class="hit" :x1="m.x1 * width" :y1="m.y1 * height" :x2="m.x2 * width" :y2="m.y2 * height" />
      <line :x1="m.x1 * width" :y1="m.y1 * height" :x2="m.x2 * width" :y2="m.y2 * height" :stroke="SLASH" :stroke-width="Math.max(3, R * 0.22)" stroke-linecap="round" />
    </g>
    <line v-if="drawing" :x1="drawing.x1 * width" :y1="drawing.y1 * height" :x2="drawing.x2 * width" :y2="drawing.y2 * height"
      :stroke="SLASH" :stroke-width="Math.max(3, R * 0.22)" stroke-linecap="round" opacity=".6" />

    <g
      v-for="loc in locations"
      :key="loc.id"
      :data-id="loc.id"
      class="loc"
      :class="[kindOf(loc), { selected: loc.id === selectedId, done: loc.done >= loc.count, partial: loc.done > 0 && loc.done < loc.count }]"
      :transform="`translate(${px(loc).x} ${px(loc).y})`"
      @pointerdown="onMarkerDown($event, loc)"
      @pointermove="onMarkerMove($event, loc)"
      @pointerup="onMarkerUp($event, loc)"
      @pointercancel="press = null; dragPos = null"
    >
      <circle class="hit" :r="R" />
      <circle v-if="loc.id === selectedId" class="sel" :r="R + 4" />
      <template v-if="mode === 'review'">
        <circle class="ring" :r="R" />
        <circle class="dot" r="2.5" />
        <text class="label" :x="R * 0.75" :y="-R * 0.75">{{ loc.section ? loc.section + '-' : '' }}{{ loc.number }}<tspan v-if="loc.count > 1">×{{ loc.count }}</tspan></text>
      </template>
      <template v-if="loc.done > 0">
        <line class="slash" :x1="-R * 0.9" :y1="R * 0.9" :x2="R * 0.9" :y2="-R * 0.9" :stroke="SLASH"
          :stroke-width="Math.max(3, R * 0.22)" :opacity="loc.done < loc.count ? 0.45 : 1" />
      </template>
      <text v-if="mode === 'work' && loc.count > 1 && loc.done > 0" class="frac" :x="R * 0.8" :y="R * 1.2">{{ loc.done }}/{{ loc.count }}</text>
    </g>
  </svg>
</template>

<style scoped>
.decal-layer { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
.bg { fill: transparent; pointer-events: all; }
.tool-add .bg { cursor: copy; }
.tool-slash .bg { cursor: crosshair; }

.hit { fill: transparent; stroke: none; }
.review .loc .hit, .work .loc .hit { pointer-events: all; cursor: pointer; }
.review .loc .hit { cursor: grab; }
.review.tool-add .loc .hit, .work.tool-slash .loc .hit { pointer-events: none; }

.ring { fill: none; stroke-width: 3; }
.dot { fill: currentColor; }
.loc.one { color: #0a9a3c; }
.loc.both { color: #9b2fd0; }
.loc.opp { color: #e07800; }
.loc.doubt { color: #e0263b; }
.loc .ring { stroke: currentColor; }
.loc.doubt .ring { stroke-dasharray: 5 4; }
.label { font: 700 13px/1 system-ui, sans-serif; fill: currentColor; stroke: #fff; stroke-width: 3.5px; paint-order: stroke; pointer-events: none; }
.frac { font: 700 12px/1 system-ui, sans-serif; fill: #1f6fff; stroke: #fff; stroke-width: 3px; paint-order: stroke; pointer-events: none; }
.slash { stroke-linecap: round; pointer-events: none; }
.sel { fill: none; stroke: #ffc400; stroke-width: 4; animation: pulse 1.2s ease-in-out 2; }
.work .loc:hover .hit { fill: rgb(31 111 255 / 0.12); }
.review .loc:hover .ring { stroke-width: 4; }

.free line.hit { stroke: transparent; stroke-width: 16; }
.work.tool-slash .free line.hit { pointer-events: stroke; cursor: not-allowed; }
.free line { pointer-events: none; }

@keyframes pulse { 50% { stroke-width: 9; stroke-opacity: .5; } }
@media (prefers-reduced-motion: reduce) { .sel { animation: none; } }
</style>
