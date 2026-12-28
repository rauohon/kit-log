<script setup>
// "새 버전으로 바꾸기" in the top bar. The server does the work (server/update.js), and Kitlog.exe restarts
// itself; this page waits for the new version and loads again. Hidden when started without Kitlog.exe.
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../api.js';

const DONE = 'kitlog:updated';
const dialog = ref(null);
const st = ref(null); // state from the server
const done = ref('');
const error = ref('');
const checked = ref(false);
const gone = ref(0); // since when the server has not answered, during the swap
const late = ref(false);
let loaded = ''; // the version this page belongs to
let timer;

const phase = computed(() => st.value?.phase ?? 'none');
const working = computed(() => ['download', 'test', 'swap'].includes(phase.value));
const stale = computed(() => !!st.value && !working.value && st.value.current !== loaded); // updated from another tab

async function refresh() {
  try {
    const s = await api.update();
    const was = phase.value;
    if (s) {
      loaded ||= s.current;
      if (working.value && s.current !== loaded) {
        sessionStorage.setItem(DONE, s.current);
        location.reload();
        return;
      }
    }
    if (s || !working.value) st.value = s; // just after a restart the server may not have a state yet
    gone.value = 0;
    late.value = false;
    if (s?.error) error.value = s.error;
    if (was === 'checking' && s?.phase === 'none' && !s.error) checked.value = true;
  } catch {
    if (working.value) {
      st.value = { ...st.value, phase: 'swap' };
      gone.value ||= Date.now();
      late.value = Date.now() - gone.value > 120000;
    }
  }
}
async function loop() {
  await refresh();
  timer = setTimeout(loop, working.value || phase.value === 'checking' ? 700 : 30000);
}
async function run(command) {
  error.value = '';
  checked.value = false;
  try {
    st.value = await api.updateDo(command);
  } catch (e) {
    error.value = e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(loop, 500);
}
function open() {
  if (stale.value) return location.reload();
  error.value = st.value.error;
  checked.value = false;
  dialog.value.showModal();
}

onMounted(async () => {
  done.value = sessionStorage.getItem(DONE) ?? '';
  sessionStorage.removeItem(DONE);
  await loop();
  if (done.value && st.value) dialog.value.showModal();
});
onUnmounted(() => clearTimeout(timer));
</script>

<template>
  <template v-if="st">
    <button v-if="stale" class="primary up" @click="open">새 버전입니다 · 새로고침</button>
    <button v-else-if="phase === 'available'" class="primary up" @click="open">⬆ 새 버전으로 바꾸기</button>
    <button v-else class="small up ver" title="새 버전 확인" @click="open">{{ working ? '바꾸는 중…' : `버전 ${st.current}` }}</button>

    <dialog ref="dialog" class="update" @close="done = ''" @cancel="working && $event.preventDefault()">
      <template v-if="done">
        <h2>✓ 새 버전으로 바뀌었습니다</h2>
        <p>버전 {{ done }}</p>
      </template>
      <template v-else-if="phase === 'download'">
        <h2>새 버전을 받고 있습니다</h2>
        <progress max="100" :value="st.pct"></progress>
        <p class="muted">{{ st.pct < 99 ? `${st.pct}%` : '거의 다 됐습니다. 백신이 검사하느라 1~2분 걸릴 수 있습니다.' }}</p>
      </template>
      <template v-else-if="phase === 'test'">
        <h2>새 버전을 시험하고 있습니다</h2>
        <progress></progress>
        <p class="muted">기록의 복사본으로 켜 봅니다. 백신이 검사하면 몇 분 걸릴 수 있습니다.</p>
      </template>
      <template v-else-if="phase === 'swap'">
        <h2>새 버전으로 바꾸고 있습니다</h2>
        <progress></progress>
        <p v-if="late" class="bad">다시 켜지지 않고 있습니다. Kitlog.exe를 직접 실행한 다음 이 화면을 새로고침하세요. 기록은 그대로 있습니다.</p>
        <p v-else class="muted">곧 다시 켜지고 이 화면이 저절로 새로 열립니다. 창을 닫지 마세요.</p>
      </template>
      <template v-else-if="phase === 'available'">
        <h2>새 버전이 있습니다</h2>
        <p>버전 {{ st.version }}(으)로 바꿀까요? <span class="muted">(지금 {{ st.current }})</span></p>
        <p class="muted">보통 1~2분, 백신이 검사하면 몇 분 걸립니다. 끝나면 저절로 다시 켜집니다. 기록과 설정은 그대로 있습니다.</p>
      </template>
      <template v-else>
        <h2>Kitlog {{ st.current }}</h2>
        <p v-if="checked">✓ 최신 버전입니다</p>
        <p v-else class="muted">새 버전이 있는지 하루 한 번 GitHub에서 확인합니다.</p>
      </template>
      <p v-if="error" class="bad">{{ error }}</p>

      <div class="actions">
        <button v-if="['download', 'test'].includes(phase)" @click="run('cancel')">그만두기</button>
        <template v-else-if="phase !== 'swap'">
          <button @click="dialog.close()">{{ phase === 'available' && !done ? '나중에' : '닫기' }}</button>
          <button v-if="!done && phase === 'available'" class="primary" @click="run('install')">{{ error ? '다시 해 보기' : '지금 바꾸기' }}</button>
          <button v-else-if="!done" class="primary" :disabled="phase === 'checking'" @click="run('check')">{{ phase === 'checking' ? '확인하는 중…' : '새 버전 확인' }}</button>
        </template>
      </div>
    </dialog>
  </template>
</template>

<style scoped>
.up { margin-left: auto; }
.ver { color: var(--muted); border-color: transparent; }
.update { width: min(460px, 92vw); border: 1px solid var(--line); border-radius: var(--radius); background: var(--paper); color: var(--ink); padding: 22px 24px; }
.update::backdrop { background: rgb(0 0 0 / .4); }
.update h2 { margin: 0 0 10px; font-size: 19px; }
.update p { margin: 8px 0; word-break: keep-all; }
.update progress { width: 100%; height: 10px; accent-color: var(--accent); }
.bad { color: var(--bad); }
.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
</style>
