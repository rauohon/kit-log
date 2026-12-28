<script setup>
// Mark many pages at once: choose a kind, then click pages, drag across them, or Shift+click a range.
// Every change is saved right away.
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { api } from '../api.js';
import { hasRole, withRole, ROLE_LABEL } from '../roles.js';
import PageThumb from '../components/PageThumb.vue';

const props = defineProps({ id: Number });
const kit = ref(null);
const error = ref('');
const TOOLS = { assembly: '조립', decal: '데칼', other: '표시 지우기' };
const tool = ref('assembly');
const SIZES = { 150: '작게', 210: '보통', 320: '크게' };
const size = ref((() => { try { const v = localStorage.getItem('kitlog:thumbSize'); return SIZES[v] ? v : '210'; } catch { return '210'; } })());
function setSize(v) { size.value = v; try { localStorage.setItem('kitlog:thumbSize', v); } catch {} }

const flat = computed(() => (kit.value?.documents ?? []).flatMap((d) => d.pages));
const count = (r) => flat.value.filter((p) => hasRole(p.role, r)).length;

async function load() {
  try {
    kit.value = await api.kit(props.id);
  } catch (e) {
    error.value = e.message;
  }
}

// ---- saving: one request after another, so a quick undo never overtakes the change it undoes ----
const undo = ref([]);
const saving = ref(0);
let chain = Promise.resolve();
function save(pages) {
  saving.value++;
  chain = chain.then(async () => {
    try {
      await api.setPageRoles(props.id, pages);
      error.value = '';
    } catch (e) {
      error.value = `저장하지 못했습니다: ${e.message}`;
      undo.value = [];
      await load(); // show what is really saved
    } finally {
      saving.value--;
    }
  });
}
function commit(before) {
  const changed = [...before].filter(([p, role]) => p.role !== role);
  if (!changed.length) return;
  undo.value.push(changed.map(([p, role]) => ({ id: p.id, role })));
  save(changed.map(([p]) => ({ id: p.id, role: p.role })));
}
function doUndo() {
  const step = undo.value.pop();
  if (!step) return;
  const by = new Map(flat.value.map((p) => [p.id, p]));
  for (const s of step) if (by.has(s.id)) by.get(s.id).role = s.role;
  save(step);
}

// ---- marking ----
let anchor = null; // last clicked page, start of a Shift range
let stroke = null; // { kind, on, before: Map(page → role before) } while the mouse button is down
function paint(p) {
  if (!stroke.before.has(p)) stroke.before.set(p, p.role);
  p.role = withRole(p.role, stroke.kind, stroke.on);
}
function apply(p, shift) {
  const list = flat.value;
  if (shift && anchor && list.includes(anchor)) {
    const [a, b] = [list.indexOf(anchor), list.indexOf(p)].sort((x, y) => x - y);
    stroke = { kind: tool.value, on: true, before: new Map() };
    list.slice(a, b + 1).forEach(paint);
  } else {
    stroke = { kind: tool.value, on: tool.value === 'other' || !hasRole(p.role, tool.value), before: new Map() }; // again = take it off
    paint(p);
  }
  anchor = p;
}
function finish() {
  if (!stroke) return;
  const { before } = stroke;
  stroke = null;
  commit(before);
}
function onDown(e, p) {
  if (e.pointerType !== 'mouse' || e.button !== 0) return;
  e.preventDefault(); // no text selection while dragging
  apply(p, e.shiftKey);
}
function onEnter(e, p) {
  if (stroke && e.buttons & 1) paint(p);
}
// touch and keyboard arrive only as a click (a touch drag must keep scrolling)
function onClick(e, p) {
  if (e.pointerType === 'mouse') return;
  apply(p, e.shiftKey);
  finish();
}
function onKey(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    doUndo();
  }
}
onMounted(() => {
  load();
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  window.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
  finish();
  window.removeEventListener('pointerup', finish);
  window.removeEventListener('pointercancel', finish);
  window.removeEventListener('keydown', onKey);
});
</script>

<template>
  <header class="bar">
    <div class="row">
      <router-link :to="`/kits/${id}`">← {{ kit?.name ?? '키트' }}</router-link>
      <strong>쪽 표시하기</strong>
      <span class="tools">
        <button v-for="(l, r) in TOOLS" :key="r" class="small" :class="[r, { on: tool === r }]" :aria-pressed="tool === r" @click="tool = r">{{ l }}</button>
      </span>
      <button class="small" :disabled="!undo.length" title="Ctrl+Z" @click="doUndo">되돌리기</button>
      <span class="small muted">조립 {{ count('assembly') }}쪽 · 데칼 {{ count('decal') }}쪽 · 표시 없음 {{ count('other') }}쪽<template v-if="saving"> · 저장 중…</template></span>
      <span class="spacer"></span>
      <span class="tools"><button v-for="(l, v) in SIZES" :key="v" class="small" :class="{ on: size === String(v) }" @click="setSize(String(v))">{{ l }}</button></span>
      <router-link :to="{ path: `/kits/${id}`, query: { to: 'ai' } }"><button class="primary small">다 했어요</button></router-link>
    </div>
    <div class="small muted help">
      <b>{{ TOOLS[tool] }}</b>{{ tool === 'other' ? '를' : ' 쪽을' }} 누르거나 끌어서 여러 쪽을 고르세요. 한 쪽을 누르고 Shift를 누른 채 다른 쪽을 누르면 그 사이가 모두 표시됩니다. 바로 저장됩니다.<br />
      <b>조립</b>: 조립 순서와 부품 번호가 있는 쪽 · <b>데칼</b>: 데칼 붙일 자리에 번호가 있는 쪽 · 표지, 런너 전체 그림, 도색 안내는 표시하지 않습니다. 한 쪽에 둘 다 있으면 둘 다 표시하세요.
    </div>
    <div v-if="error" class="notice bad small" style="margin: 8px 0 0">{{ error }}</div>
  </header>
  <div class="stage">
    <section v-for="d in kit?.documents ?? []" :key="d.id">
      <h2 v-if="kit.documents.length > 1">{{ d.title }} <span class="muted small">{{ d.pages.length }}쪽</span></h2>
      <div class="grid" :style="{ gridTemplateColumns: `repeat(auto-fill, minmax(${size}px, 1fr))` }">
        <div v-for="p in d.pages" :key="p.id" class="cell">
          <button class="pg" :class="p.role" :aria-label="`${p.page_no}쪽 ${ROLE_LABEL[p.role] || '표시 없음'}`"
            @pointerdown="onDown($event, p)" @pointerenter="onEnter($event, p)" @click="onClick($event, p)">
            <PageThumb :page="p" :kind="d.kind" />
            <span class="tag">{{ p.page_no }}<template v-if="ROLE_LABEL[p.role]"> · {{ ROLE_LABEL[p.role] }}</template></span>
          </button>
          <router-link class="zoom small" :to="{ path: `/kits/${id}/view`, query: { doc: d.id, page: p.page_no } }" target="_blank" title="새 탭에서 크게 보기">크게</router-link>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.bar { padding: 10px 20px; background: var(--paper); border-bottom: 1px solid var(--line); }
.help { margin-top: 6px; }
.tools { display: inline-flex; gap: 4px; }
.tools .on { background: var(--soft); border-color: var(--accent); color: var(--accent); }
.tools .assembly.on { background: var(--ok); border-color: var(--ok); color: #fff; }
.tools .decal.on { background: var(--mark); border-color: var(--mark); color: #fff; }
.tools .other.on { background: #34405a; border-color: #34405a; color: #fff; }
.stage { flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 16px 20px 60px; }
.stage h2 { margin: 12px 0 8px; }
.grid { display: grid; gap: 12px; align-items: start; }
.cell { position: relative; }
.pg { display: block; width: 100%; padding: 0; border: 4px solid var(--line); border-radius: 10px; overflow: hidden; position: relative; touch-action: manipulation; }
.pg:hover { border-color: var(--muted); }
.pg:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.pg.assembly { border-color: var(--ok); }
.pg.decal { border-color: var(--mark); }
.pg.both { border-color: var(--ok) var(--mark) var(--mark) var(--ok); }
.tag { position: absolute; left: 6px; top: 6px; padding: 1px 9px; border-radius: 99px; background: #34405a; color: #fff; font-size: 13px; font-weight: 700; }
.assembly .tag { background: var(--ok); }
.decal .tag { background: var(--mark); }
.both .tag { background: linear-gradient(100deg, var(--ok) 50%, var(--mark) 50%); }
.zoom { position: absolute; right: 9px; bottom: 9px; padding: 1px 8px; border-radius: 6px; background: rgb(255 255 255 / .9); color: #34405a; border: 1px solid #c9d1de; }
</style>
