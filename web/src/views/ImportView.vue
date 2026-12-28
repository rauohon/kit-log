<script setup>
import { ref, computed, onMounted } from 'vue';
import { api, BUILD_LABEL, mb } from '../api.js';
import NewFromShare from '../components/NewFromShare.vue';
import FolderPicker from '../components/FolderPicker.vue';

const config = ref(null);
const rootInput = ref('');
const editingRoot = ref(false);
const dirInput = ref(''); // folder to scan, inside the root; empty = whole root
const scan = ref(null);
const loading = ref(false);
const error = ref('');
const running = ref(false);
const done = ref(0);
const total = ref(0);
const results = ref([]);

const FLAG_LABEL = {
  pdf_and_images: 'PDF와 이미지가 함께 있음 — 같은 내용이면 하나만 고르세요',
  multiple_pdfs: 'PDF 여러 개 — 설명서가 아닌 파일(설정집 등)은 빼세요',
};

onMounted(async () => {
  config.value = await api.config();
  rootInput.value = config.value.manualRoot || '';
  editingRoot.value = !config.value.rootExists;
});

const picking = ref(null); // 'root' | 'dir': our own folder list, when there is no Windows one
const waiting = ref(false); // the Windows folder window is open
async function pickFolder(what) {
  if (!config.value.nativePicker) return (picking.value = what);
  error.value = '';
  waiting.value = true;
  try {
    const { path } = await api.pickFolder((what === 'dir' && dirInput.value) || config.value.manualRoot || '');
    if (path) await picked(path, what);
  } catch (e) {
    error.value = e.message;
  } finally {
    waiting.value = false;
  }
}
async function picked(path, what = picking.value) {
  picking.value = null;
  if (what === 'dir') {
    dirInput.value = path;
    return runScan();
  }
  rootInput.value = path;
  if (path !== config.value.manualRoot || !config.value.rootExists) return saveRoot();
  editingRoot.value = false;
}

async function saveRoot() {
  error.value = '';
  try {
    await api.setRoot(rootInput.value);
  } catch (e) {
    if (!e.data?.needsForce) return (error.value = e.message);
    const msg = `${e.message}\n\n새 폴더 안에 원본이 그대로 있으면(예: 상위 폴더로 옮김) 자동으로 다시 찾습니다. 그래도 바꿀까요?`;
    if (!confirm(msg)) return;
    try {
      await api.setRoot(rootInput.value, true);
    } catch (e2) {
      return (error.value = e2.message);
    }
  }
  config.value = await api.config();
  rootInput.value = config.value.manualRoot;
  editingRoot.value = false;
  scan.value = null;
  dirInput.value = '';
  await runScan(); // the next step anyway
}

async function runScan() {
  loading.value = true;
  error.value = '';
  results.value = [];
  try {
    const s = await api.scan(dirInput.value.trim());
    for (const k of s.kits) {
      k.selected = k.registered === 'none';
      for (const d of k.documents) d.selected = !d.registered;
    }
    scan.value = s;
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

const groups = computed(() => {
  if (!scan.value) return [];
  const map = new Map();
  for (const k of scan.value.kits) {
    const g = k.folder || '(루트 폴더)';
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(k);
  }
  return [...map.entries()];
});

const selected = computed(() =>
  (scan.value?.kits ?? []).filter((k) => k.selected && k.documents.some((d) => d.selected && !d.registered)),
);

// Before import: one candidate per document (e.g. two kits' manuals in one folder).
function splitCandidate(k) {
  const parts = k.documents.map((d) => ({
    key: d.kind === 'pdf' ? d.files[0].rel : `${k.key}#images`,
    name: d.kind === 'pdf' ? d.title : k.name,
    folder: k.folder,
    buildStatus: k.buildStatus,
    documents: [{ ...d, selected: !d.registered }],
    flags: [],
    registered: d.registered ? 'all' : 'none',
    selected: !d.registered,
  }));
  scan.value.kits.splice(scan.value.kits.indexOf(k), 1, ...parts);
}

function pageHint(d) {
  return d.kind === 'pdf' ? 'PDF' : `이미지 ${d.files.length}장`;
}

async function runImport() {
  running.value = true;
  done.value = 0;
  results.value = [];
  const queue = [...selected.value];
  total.value = queue.length;
  for (const k of queue) {
    const cand = {
      key: k.key,
      name: k.name,
      buildStatus: k.buildStatus,
      documents: k.documents.filter((d) => d.selected && !d.registered).map(({ kind, title, files }) => ({ kind, title, files })),
    };
    try {
      const r = await api.importKit(cand);
      const where = r.addedToExisting ? '기존 키트에 추가 · ' : '';
      results.value.push({ name: k.name, ok: true, text: `${where}문서 ${r.documents}개 · ${r.pages}쪽`, kitId: r.kitId });
      k.registered = 'all';
      k.selected = false;
    } catch (e) {
      results.value.push({ name: k.name, ok: false, text: e.message });
    }
    done.value++;
  }
  running.value = false;
}
</script>

<template>
  <div class="page-head">
    <div>
      <h1>키트 추가</h1>
      <div class="muted small">폴더에서 매뉴얼을 찾아 등록하거나, 받은 공유 파일로 새 키트를 만듭니다. 원본 매뉴얼은 수정하지 않습니다.</div>
    </div>
  </div>

  <div class="card">
    <h2>매뉴얼 폴더</h2>
    <p class="muted small" style="margin-top: 0">매뉴얼을 모아 둔 폴더입니다. 키트를 등록한 뒤에는 바꾸지 않는 것이 좋으니, 옮기지 않을 폴더로 정하세요.</p>
    <div v-if="!editingRoot" class="row">
      <code style="flex: 1; min-width: 260px">{{ config?.manualRoot }}</code>
      <button class="small" @click="editingRoot = true">폴더 바꾸기</button>
    </div>
    <div v-else class="row">
      <button class="primary" :disabled="waiting" @click="pickFolder('root')">폴더 고르기</button>
      <input type="text" v-model="rootInput" style="flex: 1; min-width: 260px" placeholder="또는 탐색기에서 복사한 경로를 붙여넣고 Enter" @keydown.enter="rootInput.trim() && saveRoot()" />
      <button @click="saveRoot" :disabled="!rootInput.trim() || rootInput === config?.manualRoot">저장</button>
      <button v-if="config?.rootExists" @click="editingRoot = false; rootInput = config.manualRoot">취소</button>
    </div>
    <div v-if="editingRoot && config?.ownKitCount" class="notice warn small" style="margin-top: 10px">
      내 매뉴얼로 등록한 키트 {{ config.ownKitCount }}개의 원본 경로가 이 폴더 기준입니다. 일부 폴더만 등록하려면 바꾸지 말고 아래 "폴더에서 찾기"를 쓰세요.
    </div>
    <div v-if="config && !config.rootExists" class="notice warn" style="margin-top: 12px">{{ config.manualRoot ? '정해 둔 폴더를 찾을 수 없습니다. 드라이브가 연결되어 있는지 확인하거나 다시 고르세요.' : '아직 정하지 않았습니다. 폴더 고르기를 눌러 시작하세요.' + (config.nativePicker ? ' 새 폴더도 그 창에서 만들 수 있습니다.' : '') }}</div>
    <div v-if="waiting" class="notice" style="margin-top: 12px">폴더 창이 열렸습니다. 안 보이면 작업 표시줄이나 브라우저 뒤를 확인하세요.</div>
  </div>

  <div class="card" v-if="config?.rootExists && !editingRoot">
    <h2>폴더에서 찾기</h2>
    <div class="row">
      <input type="text" v-model="dirInput" style="flex: 1; min-width: 260px" placeholder="비워 두면 매뉴얼 폴더 전체에서 찾습니다" @keydown.enter="runScan" />
      <button :disabled="waiting" @click="pickFolder('dir')">폴더 고르기</button>
      <button class="primary" @click="runScan" :disabled="loading">{{ loading ? '찾는 중…' : '매뉴얼 찾기' }}</button>
    </div>
    <p class="muted small" style="margin-bottom: 0">매뉴얼이 든 폴더 하나가 키트 하나가 됩니다. 이미 등록된 파일은 "등록됨"으로 표시되고 다시 가져오지 않습니다.</p>
  </div>

  <NewFromShare v-if="config" :ready="config.rootExists || !config.manualRoot" :default-root="config.manualRoot ? '' : config.defaultRoot" />

  <FolderPicker v-if="picking" :start="picking === 'root' ? rootInput : dirInput" :within="picking === 'dir' ? config.manualRoot : ''"
    :title="picking === 'root' ? '매뉴얼을 모아 둔 폴더 고르기' : '찾을 폴더 고르기'" @pick="picked" @close="picking = null" />

  <div v-if="error" class="notice bad">{{ error }}</div>

  <template v-if="scan">
    <div v-if="scan.relocation.moved.length" class="notice">
      위치가 바뀐 파일 {{ scan.relocation.moved.length }}개의 경로를 새로 찾아 갱신했습니다.
    </div>
    <div v-if="scan.relocation.missing.length" class="notice warn">
      찾을 수 없는 원본 파일 {{ scan.relocation.missing.length }}개: {{ scan.relocation.missing.map((m) => m.rel_path).join(', ') }}
    </div>
    <div v-for="w in scan.warnings" :key="w" class="notice warn">{{ w }}</div>

    <div class="card" style="position: sticky; top: 58px; z-index: 5">
      <div class="row">
        <strong>키트 후보 {{ scan.kits.length }}개</strong>
        <span class="muted small">· 새로 가져올 것 {{ selected.length }}개</span>
        <span class="spacer"></span>
        <button class="primary" :disabled="running || !selected.length" @click="runImport">
          {{ running ? `가져오는 중… ${done}/${total}` : `선택한 ${selected.length}개 가져오기` }}
        </button>
      </div>
      <div v-if="running || results.length" style="margin-top: 10px">
        <div class="progress"><i :style="{ width: `${(done / Math.max(1, total)) * 100}%` }"></i></div>
      </div>
      <ul v-if="results.length" class="small" style="margin: 10px 0 0; padding-left: 18px">
        <li v-for="r in results" :key="r.name">
          <router-link v-if="r.ok" :to="`/kits/${r.kitId}`">{{ r.name }}</router-link>
          <span v-else>{{ r.name }}</span>
          — <span :class="r.ok ? '' : 'badge bad'">{{ r.text }}</span>
        </li>
      </ul>
      <div v-if="!running && results.some((r) => r.ok)" class="small" style="margin-top: 8px">다음은 분석 결과를 넣을 차례입니다. 위에서 키트 이름을 누르세요.</div>
    </div>

    <div v-for="[folder, kits] in groups" :key="folder" class="card">
      <h2 class="muted">{{ folder }}</h2>
      <table>
        <thead>
          <tr><th style="width: 32px"></th><th>키트 이름</th><th style="width: 110px">조립</th><th>문서</th></tr>
        </thead>
        <tbody>
          <tr v-for="k in kits" :key="k.key">
            <td><input type="checkbox" v-model="k.selected" :disabled="k.registered === 'all'" /></td>
            <td>
              <input type="text" v-model="k.name" :disabled="k.registered === 'all'" style="width: 100%" />
              <div class="muted small">{{ k.key }}</div>
              <div v-for="f in k.flags" :key="f"><span class="badge warn">{{ FLAG_LABEL[f] }}</span></div>
              <button v-if="k.documents.length > 1 && k.registered === 'none'" class="small" style="margin-top: 6px" @click="splitCandidate(k)">
                문서마다 키트로 나누기
              </button>
            </td>
            <td>
              <span v-if="k.registered === 'all'" class="badge ok">등록됨</span>
              <span v-else-if="k.registered === 'partial'" class="badge warn" title="이 폴더로 등록된 키트가 있어, 새 문서는 그 키트에 추가됩니다">기존 키트에 추가</span>
              <select v-if="k.registered === 'none'" v-model="k.buildStatus">
                <option value="incomplete">{{ BUILD_LABEL.incomplete }}</option>
                <option value="complete">{{ BUILD_LABEL.complete }}</option>
              </select>
            </td>
            <td>
              <div v-for="d in k.documents" :key="d.title + d.kind" class="row small" style="gap: 6px">
                <input type="checkbox" v-model="d.selected" :disabled="d.registered || k.registered === 'all'" />
                <span class="badge plain">{{ pageHint(d) }}</span>
                <span>{{ d.title }}</span>
                <span class="muted">{{ mb(d.files.reduce((s, f) => s + f.size, 0)) }}</span>
                <span v-if="d.registered" class="badge ok">등록됨</span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </template>
</template>
