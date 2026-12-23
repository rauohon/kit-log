<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { api, BUILD_LABEL, PARSE_LABEL } from '../api.js';
import { autoAi } from '../useAi.js';
import StartGuide from '../components/StartGuide.vue';

const router = useRouter();
const route = useRoute();
const kits = ref([]);
const tax = ref({ manufacturer: [], series: [], tag: [], grade: [] });
// Default view: unfinished kits only (finished ones are archive). Filters can arrive via the URL
// (links from the 분류 screen) — those show every matching kit, as the counts there do.
const DEFAULT_FILTER = { q: '', manufacturer: '', series: '', tag: '', build: 'incomplete' };
const fromQuery = pickQuery(route.query);
const filter = ref({ ...DEFAULT_FILTER, ...(Object.keys(fromQuery).length ? { build: '' } : {}), ...fromQuery });
function pickQuery(q) {
  return Object.fromEntries(['manufacturer', 'series', 'tag', 'build'].filter((k) => q[k]).map((k) => [k, String(q[k])]));
}
const config = ref(null);
const loaded = ref(false);
const error = ref('');

// selection + bulk edit
const picked = ref(new Set());
const bulk = ref({ field: 'manufacturer', value: '' });

async function load() {
  const f = filter.value;
  kits.value = await api.kits({ ...f, q: f.q.trim() });
  const visible = new Set(kits.value.map((k) => k.id));
  picked.value = new Set([...picked.value].filter((id) => visible.has(id)));
  loaded.value = true;
}
async function loadTax() {
  tax.value = await api.taxonomy();
}

onMounted(async () => {
  await Promise.all([loadTax(), load(), api.config().then((c) => (config.value = c))]);
});

let t;
watch(filter, () => {
  clearTimeout(t);
  t = setTimeout(load, 150);
}, { deep: true });

const counts = computed(() => ({
  total: kits.value.length,
  incomplete: kits.value.filter((k) => k.build_status === 'incomplete').length,
}));
const anyFilter = computed(() => Object.entries(filter.value).some(([k, v]) => v !== DEFAULT_FILTER[k]));
const allPicked = computed(() => kits.value.length > 0 && kits.value.every((k) => picked.value.has(k.id)));

function toggle(id) {
  const s = new Set(picked.value);
  s.has(id) ? s.delete(id) : s.add(id);
  picked.value = s;
}
function toggleAll() {
  picked.value = allPicked.value ? new Set() : new Set(kits.value.map((k) => k.id));
}

const BULK_FIELDS = {
  manufacturer: { label: '제조사 지정', list: () => tax.value.manufacturer.map((e) => e.name) },
  series: { label: '작품 지정', list: () => tax.value.series.map((e) => e.name) },
  grade: { label: '등급 지정', list: () => tax.value.grade },
  addTag: { label: '태그 추가', list: () => tax.value.tag.map((e) => e.name) },
  removeTag: { label: '태그 빼기', list: () => tax.value.tag.map((e) => e.name) },
};

async function deletePicked() {
  const names = kits.value.filter((k) => picked.value.has(k.id)).map((k) => k.name);
  const list = names.slice(0, 8).join(', ') + (names.length > 8 ? ` 외 ${names.length - 8}개` : '');
  if (!confirm(`키트 ${names.length}개를 Kitlog에서 지울까요?
${list}

데칼·부품 기록도 함께 지워집니다. 원본 매뉴얼 파일은 그대로 남습니다.`)) return;
  error.value = '';
  try {
    await api.bulkDelete([...picked.value]);
    picked.value = new Set();
    await Promise.all([loadTax(), load(), api.config().then((c) => (config.value = c))]);
  } catch (e) {
    error.value = e.message;
  }
}

// ---- local AI: queue the picked kits (runs one after another on the server) ----
const aiNotice = ref('');
async function queueAi() {
  error.value = '';
  try {
    const r = await api.enqueueAi([...picked.value], { classify: true, parts: true, locate: true, decals: true, skipExisting: true });
    const added = r.filter((x) => !x.already).length;
    aiNotice.value = `AI 대기열에 ${added}개 추가${r.length - added ? ` (이미 대기 중 ${r.length - added}개)` : ''} — 진행은 "AI 작업"에서 볼 수 있습니다`;
  } catch (e) {
    error.value = e.message;
  }
}

// ---- merge several picked kits into one chosen "keep" kit ----
const merging = ref(false);
const keepId = ref(null);
const pickedKits = computed(() => kits.value.filter((k) => picked.value.has(k.id)));
const keepKit = computed(() => pickedKits.value.find((k) => k.id === keepId.value));
const goneKits = computed(() => pickedKits.value.filter((k) => k.id !== keepId.value));
// No default on purpose: which kit survives must be the user's explicit choice
// (page counts tie often, e.g. a 16-page etching sheet vs a 16-page manual).
function startMerge() {
  keepId.value = null;
  merging.value = true;
}
async function runMerge() {
  if (!keepKit.value || !goneKits.value.length) return;
  const gone = goneKits.value.map((k) => `"${k.name}"`).join(', ');
  const msg = `"${keepKit.value.name}"만 남기고 ${gone}의 문서·태그를 그 안으로 옮깁니다.\n옮겨진 키트는 목록에서 없어집니다. 원본 파일은 그대로입니다.`;
  if (!confirm(msg)) return;
  error.value = '';
  const keep = keepKit.value;
  try {
    for (const k of goneKits.value) await api.mergeKit(k.id, keep.id);
    merging.value = false;
    picked.value = new Set();
    router.push(`/kits/${keep.id}`);
  } catch (e) {
    error.value = e.message;
    await load();
  }
}
watch(() => picked.value.size, (n) => n < 2 && (merging.value = false));

async function applyBulk() {
  error.value = '';
  const { field, value } = bulk.value;
  const v = value.trim();
  const change =
    field === 'addTag' ? { addTags: [v] } : field === 'removeTag' ? { removeTags: [v] } : { set: { [field]: v || null } };
  if ((field === 'addTag' || field === 'removeTag') && !v) return;
  try {
    await api.bulk([...picked.value], change);
    bulk.value.value = '';
    await Promise.all([loadTax(), load()]);
  } catch (e) {
    error.value = e.message;
  }
}
</script>

<template>
  <div class="page-head">
    <div>
      <h1>키트</h1>
      <div class="muted small" v-if="loaded && config?.kitCount"><template v-if="filter.build === 'incomplete'">미완성 {{ counts.total }}개 표시 중 · 완성한 키트는 "조립 전체"로</template><template v-else>{{ counts.total }}개 · 미완성 {{ counts.incomplete }}개</template></div>
    </div>
    <span class="spacer"></span>
    <input v-if="config?.kitCount" type="search" v-model="filter.q" placeholder="이름·제조사·작품·태그·메모" style="width: 220px" />
  </div>

  <StartGuide v-if="config && !config.hasResults" :config="config" />

  <div v-if="config?.kitCount" class="row" style="margin-bottom: 12px">
    <select v-model="filter.manufacturer">
      <option value="">모든 제조사</option>
      <option value="none">제조사 미지정</option>
      <option v-for="e in tax.manufacturer" :key="e.id" :value="String(e.id)">{{ e.name }} ({{ e.kit_count }})</option>
    </select>
    <select v-model="filter.series">
      <option value="">모든 작품</option>
      <option value="none">작품 미지정</option>
      <option v-for="e in tax.series" :key="e.id" :value="String(e.id)">{{ e.name }} ({{ e.kit_count }})</option>
    </select>
    <select v-model="filter.tag">
      <option value="">모든 태그</option>
      <option v-for="e in tax.tag" :key="e.id" :value="String(e.id)">{{ e.name }} ({{ e.kit_count }})</option>
    </select>
    <select v-model="filter.build">
      <option value="">조립 전체</option>
      <option value="incomplete">미완성</option>
      <option value="complete">완성</option>
    </select>
    <button v-if="anyFilter" class="small" @click="filter = { ...DEFAULT_FILTER }">필터 처음대로</button>
  </div>

  <div v-if="error" class="notice bad">{{ error }}</div>

  <div v-if="aiNotice" class="notice">{{ aiNotice }} <router-link to="/ai">AI 작업 보기</router-link></div>
  <div v-if="picked.size" class="card bulkbar">
    <div class="row">
      <strong>{{ picked.size }}개 선택</strong>
      <select v-model="bulk.field">
        <option v-for="(f, key) in BULK_FIELDS" :key="key" :value="key">{{ f.label }}</option>
      </select>
      <input type="text" v-model="bulk.value" list="bulk-list" style="min-width: 200px"
        :placeholder="bulk.field.endsWith('Tag') ? '태그 이름' : '비우면 지정 해제'" @keydown.enter="applyBulk" />
      <datalist id="bulk-list"><option v-for="s in BULK_FIELDS[bulk.field].list()" :key="s" :value="s" /></datalist>
      <button class="primary" @click="applyBulk">적용</button>
      <span class="spacer"></span>
      <button v-if="autoAi" class="small" @click="queueAi" title="쪽 종류 판단 → 부품 → 데칼을 설정한 AI로. 이미 결과가 있는 쪽은 건너뜁니다">AI 분석</button>
      <button v-if="picked.size >= 2" class="small" @click="startMerge">하나로 합치기</button>
      <button class="small danger" @click="deletePicked">지우기</button>
      <button class="small" @click="picked = new Set()">선택 해제</button>
    </div>
    <div v-if="merging" class="merge-box">
      <div class="small muted">남길 키트를 고르세요. 나머지 키트의 문서·태그가 그 안으로 들어가고, 나머지는 목록에서 없어집니다.</div>
      <label v-for="k in pickedKits" :key="k.id" class="merge-option" :class="{ keep: k.id === keepId }">
        <input type="radio" name="keep" :value="k.id" v-model="keepId" />
        <strong>{{ k.name }}</strong>
        <span class="muted small">문서 {{ k.document_count }}개 · {{ k.page_count }}쪽</span>
        <span v-if="keepId" class="badge" :class="k.id === keepId ? 'ok' : 'bad'">{{ k.id === keepId ? '남음' : '들어감 → 없어짐' }}</span>
      </label>
      <div class="row" style="margin-top: 8px">
        <button class="primary small" :disabled="!keepKit" @click="runMerge">{{ keepKit ? `"${keepKit.name}"(으)로 합치기` : '남길 키트를 고르세요' }}</button>
        <button class="small" @click="merging = false">취소</button>
      </div>
    </div>
  </div>

  <div v-if="loaded && config?.kitCount" class="card" style="padding: 6px 14px">
    <table>
      <thead>
        <tr>
          <th style="width: 28px"><input type="checkbox" :checked="allPicked" @change="toggleAll" aria-label="모두 선택" /></th>
          <th>이름</th><th class="hide-sm">제조사</th><th class="hide-sm">작품</th><th>조립</th>
          <th class="hide-sm">데칼</th><th class="hide-sm">부품</th><th>쪽</th><th style="width: 56px"></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="k in kits" :key="k.id" class="click" :class="{ picked: picked.has(k.id) }" @click="router.push(`/kits/${k.id}`)">
          <td @click.stop><input type="checkbox" :checked="picked.has(k.id)" @change="toggle(k.id)" /></td>
          <td>
            <strong>{{ k.name }}</strong>
            <span v-if="k.grade" class="muted small"> · {{ k.grade }}</span>
            <span v-if="k.missing_files" class="badge bad" style="margin-left: 6px">원본 없음 {{ k.missing_files }}</span>
            <div v-if="k.tags.length" class="row" style="gap: 4px; margin-top: 2px">
              <span v-for="tg in k.tags" :key="tg" class="chip">{{ tg }}</span>
            </div>
          </td>
          <td class="hide-sm" :class="{ muted: !k.manufacturer }">{{ k.manufacturer || '—' }}</td>
          <td class="hide-sm" :class="{ muted: !k.series }">{{ k.series || '—' }}</td>
          <td><span class="badge" :class="k.build_status === 'complete' ? 'ok' : 'plain'">{{ BUILD_LABEL[k.build_status] }}</span></td>
          <td class="hide-sm small muted">{{ PARSE_LABEL[k.decal_parse_status] }}</td>
          <td class="hide-sm small muted">{{ PARSE_LABEL[k.parts_parse_status] }}</td>
          <td class="small">{{ k.page_count }}<span class="muted" v-if="k.document_count > 1"> · 문서 {{ k.document_count }}</span></td>
          <td @click.stop style="text-align: right">
            <router-link v-if="k.page_count" :to="`/kits/${k.id}/view?${k.step_total ? 'mode=build&' : ''}side=0`" :title="k.step_total ? '조립 화면 열기' : '뷰어 열기'"><button class="small">보기</button></router-link>
          </td>
        </tr>
        <tr v-if="!kits.length"><td colspan="9" class="muted"><template v-if="anyFilter">조건에 맞는 키트가 없습니다.</template><template v-else>미완성 키트가 없습니다. 완성한 키트는 위에서 "조립 전체"를 고르면 나옵니다.</template></td></tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.bulkbar { position: sticky; top: 58px; z-index: 5; border-color: var(--accent); }
.merge-box { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.merge-option { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 8px; cursor: pointer; margin-top: 4px; }
.merge-option.keep { background: var(--ok-soft); }
tr.picked td { background: var(--soft); }
</style>
