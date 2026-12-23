<script setup>
// Share file for one kit: save the checked data as a file, or fill this kit from someone else's file.
// The file is previewed first (does it fit this manual? what would be replaced?) and saved on a second click.
import { ref, computed } from 'vue';
import { api, mb } from '../api.js';
import { download, safeName } from '../exporter.js';
import { readShareFile } from '../sharefile.js';

const props = defineProps({ kit: { type: Object, required: true } });
const emit = defineEmits(['saved']);

const error = ref('');
const done = ref('');
const busy = ref(false);
const share = ref(null);
const preview = ref(null);
const picker = ref(null);
const withManual = ref(true);
const fileBytes = computed(() => props.kit.documents.flatMap((d) => d.files).reduce((n, f) => n + f.size, 0));

const hasData = computed(() => props.kit.step_total > 0 || props.kit.decal_total > 0);
const unreviewed = computed(() => [
  props.kit.step_total && props.kit.parts_parse_status !== 'reviewed' && '부품',
  props.kit.decal_total && props.kit.decal_parse_status !== 'reviewed' && '데칼',
].filter(Boolean));

async function run(fn) {
  error.value = '';
  done.value = '';
  busy.value = true;
  try {
    await fn();
  } catch (e) {
    error.value = [e.message, ...(e.data?.errors ?? []).slice(0, 3).map((x) => `${x.path} ${x.msg}`)].join(' · ');
  } finally {
    busy.value = false;
  }
}
const save = () =>
  run(async () => {
    if (withManual.value) {
      const info = await api.shareZipInfo(props.kit.id); // missing originals show up here, not as a broken download
      const a = document.createElement('a');
      a.href = api.shareZipUrl(props.kit.id);
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      done.value = `공유 파일(${mb(info.bytes)})을 내려받습니다. 브라우저의 다운로드가 끝날 때까지 Kitlog를 끄지 마세요.`;
      return;
    }
    const data = await api.exportShare(props.kit.id);
    download(new Blob([JSON.stringify(data)], { type: 'application/json' }), `${safeName(props.kit.name)}.kitlog.json`);
    done.value = '공유 파일을 저장했습니다. 브라우저의 다운로드 폴더에 있습니다.';
  });
const cancel = () => { share.value = null; preview.value = null; };
const pick = (ev) => {
  const file = ev.target.files[0];
  ev.target.value = ''; // the same file can be picked again
  if (!file) return;
  cancel();
  run(async () => {
    const { share: data } = await readShareFile(file);
    preview.value = await api.previewShare(props.kit.id, data);
    share.value = data;
  });
};
const apply = () =>
  run(async () => {
    const r = await api.importShare(props.kit.id, share.value);
    const lost = (r.parts?.lostDone ?? 0) + (r.decals?.lostDone ?? 0);
    cancel();
    done.value = `가져왔습니다. 단계 ${r.parts?.steps ?? 0}개 · 데칼 ${(r.decals?.added ?? 0) + (r.decals?.kept ?? 0)}곳 · 부품 위치 ${r.spots}곳.`
      + (lost ? ` 파일에 짝이 없는 완료 표시 ${lost}개는 사라졌습니다.` : '')
      + (r.backup ? ` 이전 상태는 데이터 폴더의 backup/${r.backup}에 있습니다.` : '');
    emit('saved');
  });
const replaces = computed(() => preview.value && (preview.value.current.steps || preview.value.current.decals));
const different = computed(() => preview.value?.documents.some((d) => d.match?.quality === 'similar'));
</script>

<template>
  <div class="card">
    <h2>공유 파일</h2>
    <p class="muted small" style="margin: 0 0 10px">분석 결과(단계 · 부품 · 데칼 위치)를 다른 사람과 주고받습니다. 내 진행 기록과 메모는 들어가지 않습니다.</p>
    <div class="row">
      <button :disabled="busy || !hasData" @click="save">공유 파일로 저장</button>
      <button :disabled="busy" @click="picker.click()">공유 파일 가져오기</button>
      <input ref="picker" type="file" accept=".zip,.json" hidden @change="pick" />
      <span v-if="!hasData" class="muted small">저장하려면 먼저 부품이나 데칼 결과가 있어야 합니다.</span>
      <span v-else-if="unreviewed.length" class="small" style="color: var(--warn)">{{ unreviewed.join(' · ') }} 검수를 마치지 않았습니다. 받는 사람에게도 검수 전으로 표시됩니다.</span>
    </div>
    <label v-if="hasData" class="small" style="display: block; margin-top: 10px">
      <input type="checkbox" v-model="withManual" /> 매뉴얼 그림도 넣기 (원본 파일 그대로, 약 {{ mb(fileBytes) }})
    </label>
    <div v-if="hasData" class="muted small">
      <template v-if="withManual">받는 사람은 이 파일 하나로 새 키트를 만들 수 있습니다. 매뉴얼은 제조사의 저작물이니 누구나 받을 수 있는 곳에는 올리지 마세요.</template>
      <template v-else>받는 사람이 같은 매뉴얼을 가지고 있어야 합니다.</template>
    </div>
    <div v-if="error" class="notice bad small" style="margin-top: 10px">{{ error }}</div>
    <div v-if="done" class="notice small" style="margin-top: 10px">{{ done }}</div>

    <div v-if="preview" class="preview small">
      <strong>{{ preview.kit.name }}</strong><template v-if="preview.kit.manufacturer"> · {{ preview.kit.manufacturer }}</template><template v-if="preview.kit.grade"> · {{ preview.kit.grade }}</template>
      → 이 키트 <strong>{{ kit.name }}</strong>
      <ul>
        <li v-for="(d, i) in preview.documents" :key="i">
          문서 {{ i + 1 }} ({{ d.pages }}쪽):
          <template v-if="!d.match"><span class="badge bad">맞는 문서 없음</span> 쪽 수가 같은 내 문서가 없어 건너뜁니다.</template>
          <template v-else-if="d.match.quality === 'same'"><span class="badge ok">같은 파일</span> {{ d.match.title }}</template>
          <template v-else><span class="badge plain">쪽 수만 같음</span> {{ d.match.title }}<template v-if="d.match.offShape"> · {{ d.match.offShape }}쪽은 모양(가로세로 비율)이 다릅니다</template></template>
        </li>
      </ul>
      <template v-if="preview.canImport">
        <div>들어오는 것: 단계 {{ preview.incoming.steps }}개 · 데칼 {{ preview.incoming.decals }}곳 · 부품 위치 {{ preview.incoming.spots }}곳
          (보낸 사람 검수: 부품 {{ preview.reviewed.parts ? '완료' : '안 함' }} · 데칼 {{ preview.reviewed.decals ? '완료' : '안 함' }})</div>
        <div v-if="different" class="notice" style="margin-top: 8px">다른 파일로 스캔한 매뉴얼입니다. <strong>같은 키트가 맞는지 확인하세요.</strong> 맞더라도 위치가 조금 어긋날 수 있습니다.</div>
        <div v-if="replaces" class="notice bad" style="margin-top: 8px">이 키트에 있던 결과(단계 {{ preview.current.steps }}개 · 데칼 {{ preview.current.decals }}장)는 파일 내용으로 바뀝니다. 완료 표시는 같은 단계 · 같은 데칼이면 이어집니다. 바꾸기 전에 자동으로 백업합니다.</div>
        <div class="muted" style="margin-top: 8px">가져온 뒤에는 "결과 등록" 상태가 됩니다. 런너를 버리기 전에 실물을 꼭 확인하세요.</div>
        <div class="row" style="margin-top: 10px">
          <button class="primary" :disabled="busy" @click="apply">{{ replaces ? '바꾸고 가져오기' : '가져오기' }}</button>
          <button :disabled="busy" @click="cancel">취소</button>
        </div>
      </template>
      <template v-else>
        <div class="notice bad" style="margin-top: 8px">가져올 수 없습니다. 이 키트의 문서: {{ preview.myPages.map((d) => `${d.title} ${d.pages}쪽`).join(' · ') }}</div>
        <button style="margin-top: 10px" @click="cancel">닫기</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.preview { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.preview ul { margin: 6px 0; padding-left: 20px; }
</style>
