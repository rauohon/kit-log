<script setup>
// The manual AI round trip for one kit: export tagged pages as PNG → copy prompt →
// paste the AI's JSON back and validate it. Kitlog never calls an AI itself.
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '../api.js';
import { renderPageImage, exportFileName, download, safeName, FORMATS } from '../exporter.js';
import { hasRole } from '../roles.js';
import { makeZip } from '../zip.js';
import { decalPrompt, partsPrompt } from '../prompts.js';
import LocalAiPanel from './LocalAiPanel.vue';
import { aiStatus, autoAi } from '../useAi.js';

const props = defineProps({ kit: { type: Object, required: true } });
const emit = defineEmits(['saved']);

// Without an automatic AI the chat way is the way: open. With one it is the fallback: folded.
const chatOpen = ref(null);
watch(aiStatus, (s) => { if (s && chatOpen.value === null) chatOpen.value = !autoAi.value; }, { immediate: true });
// back from the page-marking screen: go on where the user left (chat steps open, in view)
const card = ref(null);
const route = useRoute();
onMounted(() => {
  if (route.query.to !== 'ai') return;
  chatOpen.value = true;
  setTimeout(() => card.value?.scrollIntoView({ block: 'start' }), 50);
});
const noPages = computed(() => !pagesOf.value.decal.length && !pagesOf.value.parts.length);

const KINDS = {
  decal: { label: '데칼', role: 'decal', prompt: decalPrompt },
  parts: { label: '부품', role: 'assembly', prompt: partsPrompt },
};

const tagged = (role) =>
  props.kit.documents.flatMap((doc) => doc.pages.filter((p) => hasRole(p.role, role)).map((page) => ({ doc, page })));
const pagesOf = computed(() => ({ decal: tagged('decal'), parts: tagged('assembly') }));

function describe(list) {
  // "윙제로커스텀 16 · CamScanner 11, 12"
  const byDoc = new Map();
  for (const { doc, page } of list) {
    if (!byDoc.has(doc.id)) byDoc.set(doc.id, { title: doc.title, nos: [] });
    byDoc.get(doc.id).nos.push(page.page_no);
  }
  return [...byDoc.values()].map((d) => `${d.title} ${d.nos.join(', ')}`).join(' · ');
}

// remembered per browser; JPG keeps uploads small (PNG of a colour scan ≈ 9MB/page)
const format = ref((() => { try { return localStorage.getItem('kitlog:exportFormat') || 'jpg'; } catch { return 'jpg'; } })());
watch(format, (f) => { try { localStorage.setItem('kitlog:exportFormat', f); } catch {} });
const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB';

// Chat AIs take a limited number of images per message (ChatGPT · Gemini ≈ 10, Claude 20 — 2026-11),
// and a long JSON answer may be cut off. So pages go out in batches: one folder + one prompt each.
// Each batch is pasted and saved on its own (imports only replace the pages in that result).
const BATCH_SIZES = [5, 10, 20, 0]; // 0 = all at once
const batchSize = ref((() => { try { const v = Number(localStorage.getItem('kitlog:exportBatch') ?? 10); return BATCH_SIZES.includes(v) ? v : 10; } catch { return 10; } })());
watch(batchSize, (n) => { try { localStorage.setItem('kitlog:exportBatch', String(n)); } catch {} copied.value = {}; });
function batchesOf(kind) {
  const list = pagesOf.value[kind];
  const n = batchSize.value || list.length || 1;
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}
const batches = computed(() => ({ decal: batchesOf('decal'), parts: batchesOf('parts') }));
const batchDir = (i) => `묶음${String(i + 1).padStart(2, '0')}`;
const copied = ref({}); // "kind:i" → true, so the user sees which batches already went out

const busy = ref({});
const status = ref({});
const setStatus = (kind, text) => (status.value = { ...status.value, [kind]: text });

async function exportPng(kind) {
  const list = pagesOf.value[kind];
  busy.value = { ...busy.value, [kind]: true };
  try {
    const groups = batches.value[kind];
    const files = [];
    let n = 0;
    for (const [b, group] of groups.entries()) {
      for (const { doc, page } of group) {
        setStatus(kind, `그리는 중 ${++n}/${list.length}…`);
        const name = exportFileName(props.kit.name, doc.seq, page.page_no, format.value);
        files.push({ name: groups.length > 1 ? `${batchDir(b)}/${name}` : name, data: await renderPageImage(page, doc.kind, format.value) });
      }
    }
    if (files.length === 1) download(new Blob([files[0].data], { type: FORMATS[format.value].mime }), files[0].name);
    else download(makeZip(files), `${safeName(props.kit.name)}_${KINDS[kind].label}_${files.length}쪽.zip`);
    const sizes = files.map((f) => f.data.length);
    const split = groups.length > 1 ? ` · 묶음 ${groups.length}개(폴더별로 올리세요)` : '';
    setStatus(kind, `${files.length}개 저장함 (다운로드 폴더)${split} · 장당 최대 ${mb(Math.max(...sizes))}`);
  } catch (e) {
    setStatus(kind, `실패: ${e.message}`);
  } finally {
    busy.value = { ...busy.value, [kind]: false };
  }
}

async function copyPrompt(kind, b = 0) {
  const groups = batches.value[kind];
  const text = KINDS[kind].prompt(props.kit, groups[b], format.value);
  copied.value = { ...copied.value, [`${kind}:${b}`]: true };
  try {
    await navigator.clipboard.writeText(text);
    setStatus(kind, groups.length > 1
      ? `${batchDir(b)} 지시문을 복사했습니다. 새 AI 채팅에 ${batchDir(b)} 폴더의 이미지와 함께 붙여넣으세요.`
      : '지시문을 복사했습니다. AI 채팅에 이미지와 함께 붙여넣으세요.');
  } catch {
    promptText.value = { kind, text }; // clipboard blocked: show it for manual copy
  }
}
const promptText = ref(null);

// ---- JSON validation ----
const openJson = ref(null); // kind
const jsonText = ref('');
const result = ref(null);
const checking = ref(false);
function toggleJson(kind) {
  openJson.value = openJson.value === kind ? null : kind;
  result.value = null;
  saved.value = null;
}
watch(jsonText, () => { result.value = null; saved.value = null; });
async function pickFile(e) {
  const f = e.target.files?.[0];
  if (f) jsonText.value = await f.text();
  e.target.value = '';
}
async function validate() {
  checking.value = true;
  saved.value = null;
  try {
    result.value = await api.validateResult(props.kit.id, openJson.value, jsonText.value);
  } catch (e) {
    result.value = { ok: false, errors: [{ path: '', msg: e.message }], warnings: [] };
  } finally {
    checking.value = false;
  }
}

// ---- save ----
const saved = ref(null);
const saving = ref(false);
async function save(kind) {
  if (kind === 'decal' && props.kit.decal_total && !confirm('이미 등록된 데칼 위치가 있습니다. 새 결과로 바꿀까요?\n(같은 번호·가까운 위치는 붙인 기록을 그대로 이어받습니다)')) return;
  if (kind === 'parts' && props.kit.step_total && !confirm('이 결과에 있는 쪽의 단계를 새 결과로 바꿀까요?\n(같은 단계 번호는 완료 표시를 그대로 이어받습니다. 다른 쪽의 단계는 그대로 둡니다)')) return;
  saving.value = true;
  try {
    saved.value = kind === 'decal' ? await api.importDecals(props.kit.id, jsonText.value) : await api.importParts(props.kit.id, jsonText.value);
    emit('saved');
  } catch (e) {
    result.value = { ok: false, errors: e.data?.errors ?? [{ path: '', msg: e.message }], warnings: [] };
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div ref="card" class="card">
    <div class="row" style="align-items: baseline">
      <h2 style="margin: 0">AI 분석</h2>
      <span class="muted small">매뉴얼에서 조립 단계 · 부품 · 데칼 위치를 읽습니다</span>
    </div>
    <LocalAiPanel v-if="autoAi" :kit="kit" @saved="emit('saved')" />
    <details class="chat" :open="chatOpen" @toggle="(e) => (chatOpen = e.target.open)">
    <summary><strong>채팅 AI로 분석</strong> <span class="muted small">ChatGPT, Claude, Gemini 같은 채팅 AI를 직접 씁니다</span></summary>
    <ol class="how small">
      <li>조립 쪽과 데칼 쪽이 어디인지 표시합니다.
        <router-link :to="`/kits/${kit.id}/pages`"><button class="small" :class="{ primary: noPages }">쪽 표시하기</button></router-link></li>
      <li>아래에서 이미지를 저장하고 지시문을 복사해, 채팅 AI에 함께 올립니다. 매뉴얼 이미지가 그 AI 회사로 전송됩니다.</li>
      <li>AI의 답을 복사해 "답 붙여넣기"에 넣고 저장합니다.</li>
    </ol>
    <div class="row" style="margin-bottom: 8px">
      <label class="small muted">이미지 형식
        <select v-model="format" style="margin-left: 4px"><option v-for="(f, key) in FORMATS" :key="key" :value="key">{{ f.label }}</option></select>
      </label>
      <label class="small muted" title="채팅 AI는 한 번에 올릴 수 있는 이미지 수가 정해져 있습니다(ChatGPT·Gemini 약 10장, Claude 20장)">한 번에
        <select v-model.number="batchSize" style="margin-left: 4px"><option v-for="n in BATCH_SIZES" :key="n" :value="n">{{ n ? `${n}쪽씩` : '전부' }}</option></select>
      </label>
    </div>
    <div v-for="(k, kind) in KINDS" :key="kind" class="ai-row">
      <div class="ai-head">
        <strong>{{ k.label }}</strong>
        <span v-if="pagesOf[kind].length" class="small">{{ k.role === 'decal' ? '데칼' : '조립' }} 쪽 {{ pagesOf[kind].length }}개 · <span class="muted">{{ describe(pagesOf[kind]) }}</span></span>
        <span v-else class="muted small">"{{ k.role === 'decal' ? '데칼' : '조립' }}"로 표시한 쪽이 없습니다.</span>
      </div>
      <div class="row ai-actions">
        <button class="small" :disabled="!pagesOf[kind].length || busy[kind]" @click="exportPng(kind)">① 이미지 저장</button>
        <button v-if="batches[kind].length <= 1" class="small" :disabled="!pagesOf[kind].length" @click="copyPrompt(kind)">② 지시문 복사</button>
        <span v-else class="batch-btns">
          <span class="small muted">② 지시문</span>
          <button v-for="(g, b) in batches[kind]" :key="b" class="small" :class="{ done: copied[`${kind}:${b}`] }"
            :title="`${batchDir(b)} · ${describe(g)}`" @click="copyPrompt(kind, b)">{{ b + 1 }}</button>
        </span>
        <button class="small" :class="{ on: openJson === kind }" @click="toggleJson(kind)">③ 답 붙여넣기</button>
        <span v-if="status[kind]" class="muted small">{{ status[kind] }}</span>
      </div>

      <div v-if="openJson === kind" class="json-box">
        <textarea v-model="jsonText" rows="8" placeholder="AI가 준 답을 그대로 붙여넣으세요"></textarea>
        <div class="row" style="margin-top: 6px">
          <label class="btn small file-btn">파일로 열기<input type="file" accept=".json,application/json,text/plain" @change="pickFile" /></label>
          <button class="primary small" :disabled="!jsonText.trim() || checking" @click="validate">답 확인</button>
          <button v-if="result?.ok && !saved" class="primary small" :disabled="saving" @click="save(kind)">저장</button>
          <span class="muted small">문제가 없으면 저장할 수 있습니다.</span>
        </div>
        <div v-if="saved && kind === 'decal'" class="notice ok-notice">
          저장했습니다 · {{ saved.pages }}쪽, 새로 {{ saved.added }}개<template v-if="saved.kept"> · 이어받음 {{ saved.kept }}개</template><template v-if="saved.removed"> · 빠짐 {{ saved.removed }}개</template>
          <template v-if="saved.keptDone"> · 붙인 기록 {{ saved.keptDone }}개 유지</template>
          <strong v-if="saved.lostDone"> · 붙인 기록 {{ saved.lostDone }}개는 새 결과에 같은 위치가 없어 사라졌습니다</strong>
          <router-link :to="`/kits/${kit.id}/view?mode=review`" style="margin-left: 8px"><button class="primary small">검수하러 가기</button></router-link>
        </div>
        <div v-if="saved && kind === 'parts'" class="notice ok-notice">
          저장했습니다 · {{ saved.pages }}쪽, {{ saved.steps }}단계, 부품 표기 {{ saved.parts }}개
          <template v-if="saved.keptDone"> · 완료한 단계 {{ saved.keptDone }}개 유지</template>
          <template v-if="saved.removed"> · 빠진 단계 {{ saved.removed }}개</template>
          <strong v-if="saved.lostDone"> · 완료 표시 {{ saved.lostDone }}개는 새 결과에 같은 단계 번호가 없어 사라졌습니다</strong>
          <router-link :to="`/kits/${kit.id}/view?mode=build`" style="margin-left: 8px"><button class="primary small">조립 화면으로</button></router-link>
        </div>
        <div v-if="result" class="result">
          <div v-if="result.ok" class="notice">
            형식 문제 없음 ·
            <template v-if="kind === 'decal'">{{ result.summary.pages }}쪽, 데칼 번호 {{ result.summary.decals }}개</template>
            <template v-else>{{ result.summary.pages }}쪽, {{ result.summary.steps }}단계, 부품 표기 {{ result.summary.parts }}개 · 런너 {{ Object.keys(result.summary.runners).join(' ') }}</template>
          </div>
          <div v-if="result.errors.length" class="notice bad">
            <strong>오류 {{ result.errors.length }}개</strong> — AI에게 이 오류를 알려 주고 다시 받거나, 직접 고친 뒤 다시 확인하세요
            <ul><li v-for="(e, i) in result.errors.slice(0, 50)" :key="i"><code v-if="e.path">{{ e.path }}</code> {{ e.msg }}</li></ul>
            <div v-if="result.errors.length > 50" class="small">… 외 {{ result.errors.length - 50 }}개</div>
          </div>
          <div v-if="result.warnings.length" class="notice warn">
            <strong>확인할 점 {{ result.warnings.length }}개</strong>
            <ul><li v-for="(w, i) in result.warnings.slice(0, 50)" :key="i"><code v-if="w.path">{{ w.path }}</code> {{ w.msg }}</li></ul>
          </div>
        </div>
      </div>
    </div>

    <div v-if="promptText" class="json-box">
      <div class="small muted">클립보드 복사가 막혀 있어 아래에 표시합니다. 전체 선택해서 복사하세요.</div>
      <textarea :value="promptText.text" rows="10" readonly @focus="$event.target.select()"></textarea>
      <button class="small" @click="promptText = null">닫기</button>
    </div>
    </details>
    <details v-if="aiStatus && !autoAi" class="chat">
      <summary class="muted small">내 PC에서 자동으로 분석하려면</summary>
      <p class="small muted" style="margin: 8px 0 0"><a href="https://ollama.com/" target="_blank" rel="noopener">Ollama</a>를 설치하고 <code>ollama pull qwen3-vl:32b-instruct</code> 로 모델을 받으면 여기에 "자동 분석"이 나타납니다. 그래픽 메모리 32GB인 PC에서만 확인했습니다.</p>
    </details>
  </div>
</template>

<style scoped>
.ai-row { padding: 10px 0; border-top: 1px solid var(--line); }
.chat { border-top: 1px solid var(--line); padding-top: 12px; margin-top: 10px; }
.chat > summary { cursor: pointer; }
.card { scroll-margin-top: 70px; }
.how { margin: 10px 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
.ai-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
.ai-actions { margin-top: 8px; }
.json-box { margin-top: 10px; }
.json-box textarea { width: 100%; font-family: Consolas, monospace; font-size: 12px; }
.file-btn { position: relative; overflow: hidden; display: inline-block; padding: 3px 10px; font-size: 13px; }
.file-btn input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.result { margin-top: 10px; }
.result ul { margin: 6px 0 0; padding-left: 18px; font-size: 13px; }
.ok-notice { margin-top: 10px; }
.batch-btns { display: inline-flex; gap: 3px; align-items: baseline; flex-wrap: wrap; }
.batch-btns button { min-width: 28px; padding-left: 6px; padding-right: 6px; }
.batch-btns button.done { background: #e4f4ec; border-color: #9fd3b8; color: #13835c; }
button.on { background: var(--soft); border-color: var(--accent); color: var(--accent); }
</style>
