<script setup>
import { ref, watch, computed, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { api, BUILD_LABEL, SCAN_LABEL, PARSE_LABEL, mb } from '../api.js';
import { ROLE_LABEL } from '../roles.js';
import TagInput from '../components/TagInput.vue';
import AiPanel from '../components/AiPanel.vue';
import SharePanel from '../components/SharePanel.vue';
import MarkDone from '../components/MarkDone.vue';

const props = defineProps({ id: Number });
const router = useRouter();
const kit = ref(null);
const form = ref({});
const error = ref('');
const saved = ref(false);

const FIELDS = ['name', 'series', 'manufacturer', 'grade', 'note', 'build_status', 'scan_status', 'tags'];
const NULLABLE = ['series', 'manufacturer', 'grade', 'note'];
const tax = ref({ manufacturer: [], series: [], tag: [], grade: [] });

const resetForm = () => (form.value = Object.fromEntries(FIELDS.map((f) => [f, f === 'tags' ? [...kit.value.tags] : kit.value[f] ?? ''])));
const same = (f) => (f === 'tags' ? JSON.stringify(form.value.tags) === JSON.stringify(kit.value.tags) : (form.value[f] ?? '') === (kit.value[f] ?? ''));

async function load() {
  error.value = '';
  try {
    [kit.value, tax.value] = await Promise.all([api.kit(props.id), api.taxonomy()]);
    resetForm();
    api.opened(props.id);
  } catch (e) {
    error.value = e.message;
  }
}
watch(() => props.id, load, { immediate: true });

// "모두 완료로 표시": offered when a finished kit still has steps or decals open
const markDone = ref(null);
const left = computed(() => kit.value.step_total - kit.value.step_done + kit.value.decal_total - kit.value.decal_done);
async function askMarkDone(why) {
  await nextTick(); // the panel reads the counts from the kit just loaded
  markDone.value?.ask(why);
}
async function imported() {
  await load();
  if (!error.value && kit.value.build_status === 'complete') askMarkDone('import');
}

const dirty = () => FIELDS.some((f) => !same(f));

async function save() {
  const patch = {};
  for (const f of FIELDS) {
    if (same(f)) continue;
    patch[f] = NULLABLE.includes(f) && form.value[f].trim() === '' ? null : form.value[f];
  }
  try {
    kit.value = await api.updateKit(props.id, patch);
    resetForm();
    tax.value = await api.taxonomy();
    saved.value = true;
    setTimeout(() => (saved.value = false), 1500);
    if (patch.build_status === 'complete') askMarkDone('complete');
  } catch (e) {
    error.value = e.message;
  }
}

async function remove() {
  if (!confirm(`"${kit.value.name}"을(를) Kitlog에서 지울까요?\n데칼·부품 기록도 함께 지워집니다. 원본 매뉴얼 파일은 그대로 남습니다.`)) return;
  await api.deleteKit(props.id);
  router.push('/');
}

watch(() => props.id, () => (flash.value = ''));

// ---- document operations ----
const otherKits = ref([]);
const moveTarget = ref({});
async function loadOtherKits() {
  if (!otherKits.value.length) otherKits.value = (await api.kits()).filter((k) => k.id !== props.id);
}
async function act(fn) {
  error.value = '';
  try {
    await fn();
  } catch (e) {
    error.value = e.message;
  }
}
const moveDoc = (i, delta) =>
  act(async () => {
    const ids = kit.value.documents.map((d) => d.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    kit.value = await api.reorderDocuments(props.id, ids);
  });
const renameDoc = (d) =>
  act(async () => {
    const title = prompt('문서 이름', d.title);
    if (!title || title === d.title) return;
    await api.updateDocument(d.id, { title });
    await load();
  });
const splitDoc = (d) =>
  act(async () => {
    const name = prompt(`"${d.title}"을(를) 새 키트로 분리합니다. 새 키트 이름:`, d.title);
    if (!name) return;
    const { kitId } = await api.splitKit(props.id, [d.id], name);
    otherKits.value = [];
    if (confirm('분리했습니다. 새 키트로 이동할까요?')) router.push(`/kits/${kitId}`);
    else await load();
  });
const moveToKit = (d) =>
  act(async () => {
    const target = otherKits.value.find((k) => k.id === moveTarget.value[d.id]);
    if (!target || !confirm(`"${d.title}"을(를) "${target.name}"(으)로 옮길까요?`)) return;
    const wasLast = kit.value.documents.length === 1;
    await api.updateDocument(d.id, { kitId: target.id });
    otherKits.value = [];
    // moving the last document leaves an empty kit behind — offer to remove it
    if (wasLast && confirm(`옮겼습니다. "${kit.value.name}"에는 이제 문서가 없습니다. 빈 키트를 지우고 "${target.name}"(으)로 갈까요?`)) {
      await api.deleteKit(props.id);
      return router.push(`/kits/${target.id}`);
    }
    flash.value = `"${d.title}"을(를) "${target.name}"(으)로 옮겼습니다.`;
    await load();
  });

// Pull another kit INTO this one: this kit stays, the other one's documents + tags move here
// and the other kit disappears. (The direction is always "into the kit you are looking at".)
const absorbId = ref(undefined);
const absorbKit = computed(() => otherKits.value.find((k) => k.id === absorbId.value));
const doAbsorb = () =>
  act(async () => {
    const src = absorbKit.value;
    if (!src) return;
    const msg = `"${src.name}"의 문서 ${src.document_count}개(${src.page_count}쪽)를 이 키트 "${kit.value.name}"(으)로 가져옵니다.
"${src.name}"은(는) 키트 목록에서 없어집니다. 원본 파일은 그대로입니다.`;
    if (!confirm(msg)) return;
    await api.mergeKit(src.id, props.id);
    flash.value = `"${src.name}"을(를) 이 키트로 가져왔습니다.`;
    absorbId.value = undefined;
    otherKits.value = [];
    await load();
  });
const flash = ref('');
</script>

<template>
  <div v-if="error" class="notice bad">{{ error }}</div>
  <div v-if="flash" class="notice">{{ flash }}</div>
  <template v-if="kit">
    <div class="page-head">
      <div>
        <div class="muted small"><router-link to="/">키트</router-link><template v-if="kit.manufacturer"> / {{ kit.manufacturer }}</template><template v-if="kit.series"> / {{ kit.series }}</template></div>
        <h1>{{ kit.name }}</h1>
        <div class="row small">
          <span class="badge" :class="kit.build_status === 'complete' ? 'ok' : 'plain'">{{ BUILD_LABEL[kit.build_status] }}</span>
          <span class="badge plain">{{ SCAN_LABEL[kit.scan_status] }}</span>
          <span class="badge plain">데칼 {{ PARSE_LABEL[kit.decal_parse_status] }}<template v-if="kit.decal_total"> · {{ kit.decal_done }}/{{ kit.decal_total }}장</template></span>
          <span class="badge plain">부품 {{ PARSE_LABEL[kit.parts_parse_status] }}<template v-if="kit.step_total"> · 조립 {{ kit.step_done }}/{{ kit.step_total }}단계</template></span>
          <span v-for="t in kit.tags" :key="t" class="chip">{{ t }}</span>
        </div>
      </div>
      <span class="spacer"></span>
      <router-link v-if="kit.documents.length" :to="`/kits/${kit.id}/view`"><button>뷰어 열기</button></router-link>
      <router-link v-if="kit.decal_total" :to="`/kits/${kit.id}/view?mode=${kit.decal_parse_status === 'reviewed' ? 'work' : 'review'}`"><button class="primary">{{ kit.decal_parse_status === 'reviewed' ? '데칼 작업' : '데칼 검수' }}</button></router-link>
      <router-link v-if="kit.step_total" :to="`/kits/${kit.id}/view?mode=build`"><button class="primary">조립</button></router-link>
      <button v-if="left > 0" @click="askMarkDone('button')">모두 완료로 표시</button>
    </div>
    <MarkDone ref="markDone" :key="kit.id" :kit="kit" @update="kit = $event" />

    <div class="card">
      <h2>기본 정보</h2>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px">
        <label class="field">이름 <input type="text" v-model="form.name" /></label>
        <label class="field">제조사 <input type="text" v-model="form.manufacturer" list="dl-manufacturer" /></label>
        <label class="field">작품 <input type="text" v-model="form.series" list="dl-series" /></label>
        <label class="field">등급·스케일 <input type="text" v-model="form.grade" list="dl-grade" /></label>
        <label class="field">조립 상태
          <select v-model="form.build_status"><option v-for="(l, v) in BUILD_LABEL" :key="v" :value="v">{{ l }}</option></select>
        </label>
        <label class="field">스캔 상태
          <select v-model="form.scan_status"><option v-for="(l, v) in SCAN_LABEL" :key="v" :value="v">{{ l }}</option></select>
        </label>
      </div>
      <label class="field" style="margin-top: 12px">태그 <TagInput v-model="form.tags" :suggestions="tax.tag.map((t) => t.name)" /></label>
      <label class="field" style="margin-top: 12px">메모 <textarea v-model="form.note" rows="2"></textarea></label>
      <datalist id="dl-manufacturer"><option v-for="e in tax.manufacturer" :key="e.id" :value="e.name" /></datalist>
      <datalist id="dl-series"><option v-for="e in tax.series" :key="e.id" :value="e.name" /></datalist>
      <datalist id="dl-grade"><option v-for="g in tax.grade" :key="g" :value="g" /></datalist>
      <div class="row" style="margin-top: 12px">
        <button class="primary" :disabled="!dirty()" @click="save">저장</button>
        <span v-if="saved" class="badge ok">저장됨</span>
        <span class="spacer"></span>
        <button class="danger" @click="remove">Kitlog에서 지우기</button>
      </div>
      <details class="merge" @toggle="(e) => e.target.open && loadOtherKits()">
        <summary class="muted small">다른 키트를 이 키트로 가져오기 (합치기)</summary>
        <div class="row" style="margin-top: 8px">
          <select v-model="absorbId" style="min-width: 240px">
            <option :value="undefined" disabled>가져올 키트 선택</option>
            <option v-for="k in otherKits" :key="k.id" :value="k.id">{{ k.name }}{{ k.manufacturer ? ` (${k.manufacturer})` : '' }}</option>
          </select>
          <button class="small" :disabled="!absorbKit" @click="doAbsorb">가져오기</button>
        </div>
        <div class="merge-preview small">
          <template v-if="absorbKit">
            <span class="badge bad">없어짐</span> <strong>{{ absorbKit.name }}</strong> (문서 {{ absorbKit.document_count }}개 · {{ absorbKit.page_count }}쪽)
            <span class="arrow">→</span>
            <span class="badge ok">남음</span> <strong>{{ kit.name }}</strong> (이 키트)
          </template>
          <span v-else class="muted">고른 키트의 문서와 태그가 이 키트로 들어오고, 고른 키트는 목록에서 없어집니다. 이 키트는 그대로 남습니다.</span>
        </div>
      </details>
    </div>

    <SharePanel v-if="kit.documents.length" :key="kit.id" :kit="kit" @saved="imported" />
    <AiPanel v-if="kit.documents.length" :kit="kit" @saved="imported" />

    <div v-for="(d, i) in kit.documents" :key="d.id" class="card">
      <div class="row">
        <h2 style="margin: 0">{{ d.title }}</h2>
        <span class="badge plain">{{ d.kind === 'pdf' ? 'PDF' : '이미지 묶음' }}</span>
        <span class="muted small">{{ d.pages.length }}쪽 · {{ mb(d.files.reduce((s, f) => s + f.size, 0)) }}</span>
        <span class="spacer"></span>
        <template v-if="kit.documents.length > 1">
          <button class="small" title="위로" :disabled="i === 0" @click="moveDoc(i, -1)">▲</button>
          <button class="small" title="아래로" :disabled="i === kit.documents.length - 1" @click="moveDoc(i, 1)">▼</button>
        </template>
        <button class="small" @click="renameDoc(d)">이름 바꾸기</button>
        <button v-if="kit.documents.length > 1" class="small" @click="splitDoc(d)">새 키트로 분리</button>
      </div>
      <details style="margin-top: 8px" @toggle="(e) => e.target.open && loadOtherKits()">
        <summary class="muted small" style="cursor: pointer">다른 키트로 옮기기</summary>
        <div class="row" style="margin-top: 8px">
          <select v-model="moveTarget[d.id]" style="min-width: 220px">
            <option :value="undefined" disabled>옮길 키트 선택</option>
            <option v-for="k in otherKits" :key="k.id" :value="k.id">{{ k.name }}{{ k.manufacturer ? ` (${k.manufacturer})` : '' }}</option>
          </select>
          <button class="small" :disabled="!moveTarget[d.id]" @click="moveToKit(d)">옮기기</button>
        </div>
      </details>
      <div v-for="f in d.files.filter((f) => f.missing)" :key="f.id" class="notice bad small" style="margin-top: 8px">원본 없음: {{ f.rel_path }}</div>
      <div class="muted small" style="margin-top: 6px">{{ d.files.length === 1 ? d.files[0].rel_path : `${d.files[0].rel_path} 외 ${d.files.length - 1}개` }}</div>
      <div class="row small" style="margin-top: 10px; gap: 6px">
        <router-link v-for="p in d.pages" :key="p.id" class="badge plain" :title="p.printed_no ? `인쇄 쪽 ${p.printed_no}` : ''"
          :to="{ path: `/kits/${kit.id}/view`, query: { doc: d.id, page: p.page_no } }">
          {{ p.page_no }}<template v-if="ROLE_LABEL[p.role]"> · {{ ROLE_LABEL[p.role] }}</template>
        </router-link>
      </div>

    </div>
  </template>
</template>
