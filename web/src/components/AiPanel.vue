<script setup>
// The manual AI round trip for one kit: export tagged pages as PNG → copy prompt →
// paste the AI's JSON back and validate it. Kitlog never calls an AI itself.
import { ref, computed, watch } from 'vue';
import { api } from '../api.js';
import { renderPageImage, exportFileName, download, safeName, FORMATS } from '../exporter.js';
import { makeZip } from '../zip.js';
import { decalPrompt, partsPrompt } from '../prompts.js';
import LocalAiPanel from './LocalAiPanel.vue';

const props = defineProps({ kit: { type: Object, required: true } });
const emit = defineEmits(['saved']);

const KINDS = {
  decal: { label: '데칼', role: 'decal', prompt: decalPrompt },
  parts: { label: '부품', role: 'assembly', prompt: partsPrompt },
};

const tagged = (role) =>
  props.kit.documents.flatMap((doc) => doc.pages.filter((p) => p.role === role).map((page) => ({ doc, page })));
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
      ? `${batchDir(b)} 프롬프트를 복사했습니다. 새 AI 채팅에 ${batchDir(b)} 폴더의 이미지와 함께 붙여넣으세요.`
      : '프롬프트를 복사했습니다. AI 채팅에 이미지와 함께 붙여넣으세요.');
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
  <div class="card">
    <div class="row" style="align-items: baseline">
      <h2 style="margin: 0">AI 분석</h2>
      <span class="spacer"></span>
      <label class="small muted">내보내기 형식
        <select v-model="format" style="margin-left: 4px"><option v-for="(f, key) in FORMATS" :key="key" :value="key">{{ f.label }}</option></select>
      </label>
      <label class="small muted" title="채팅 AI는 한 번에 올릴 수 있는 이미지 수가 정해져 있습니다(ChatGPT·Gemini 약 10장, Claude 20장)">한 번에
        <select v-model.number="batchSize" style="margin-left: 4px"><option v-for="n in BATCH_SIZES" :key="n" :value="n">{{ n ? `${n}쪽씩` : '전부' }}</option></select>
      </label>
    </div>
    <LocalAiPanel :kit="kit" @saved="emit('saved')" />
    <div class="small muted manual-head">직접 요청 — 이미지를 내보내 외부 AI 채팅에 붙여넣고, 답을 가져옵니다</div>
    <div v-for="(k, kind) in KINDS" :key="kind" class="ai-row">
      <div class="ai-head">
        <strong>{{ k.label }}</strong>
        <span v-if="pagesOf[kind].length" class="small">{{ k.role === 'decal' ? '데칼' : '조립' }} 쪽 {{ pagesOf[kind].length }}개 · <span class="muted">{{ describe(pagesOf[kind]) }}</span></span>
        <span v-else class="muted small">뷰어에서 쪽을 "{{ k.role === 'decal' ? '데칼' : '조립' }}"로 표시하면 여기서 내보낼 수 있습니다.</span>
      </div>
      <div class="row ai-actions">
        <button class="small" :disabled="!pagesOf[kind].length || busy[kind]" @click="exportPng(kind)">① 이미지 내보내기</button>
        <button v-if="batches[kind].length <= 1" class="small" :disabled="!pagesOf[kind].length" @click="copyPrompt(kind)">② 프롬프트 복사</button>
        <span v-else class="batch-btns">
          <span class="small muted">② 프롬프트</span>
          <button v-for="(g, b) in batches[kind]" :key="b" class="small" :class="{ done: copied[`${kind}:${b}`] }"
            :title="`${batchDir(b)} · ${describe(g)}`" @click="copyPrompt(kind, b)">{{ b + 1 }}</button>
        </span>
        <button class="small" :class="{ on: openJson === kind }" @click="toggleJson(kind)">③ JSON 검증</button>
        <span v-if="status[kind]" class="muted small">{{ status[kind] }}</span>
      </div>

      <div v-if="openJson === kind" class="json-box">
        <textarea v-model="jsonText" rows="8" placeholder="AI가 준 JSON을 붙여넣으세요 (```json 블록째 붙여도 됩니다)"></textarea>
        <div class="row" style="margin-top: 6px">
          <label class="btn small file-btn">JSON 파일 열기<input type="file" accept=".json,application/json,text/plain" @change="pickFile" /></label>
          <button class="primary small" :disabled="!jsonText.trim() || checking" @click="validate">검증</button>
          <button v-if="result?.ok && !saved" class="primary small" :disabled="saving" @click="save(kind)">저장</button>
          <span class="muted small">검증을 통과하면 저장할 수 있습니다.</span>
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
            <strong>오류 {{ result.errors.length }}개</strong> — 고친 뒤 다시 검증하세요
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
  </div>
</template>

<style scoped>
.ai-row { padding: 10px 0; border-top: 1px solid var(--line); }
.manual-head { margin-top: 10px; }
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
