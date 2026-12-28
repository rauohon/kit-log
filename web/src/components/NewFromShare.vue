<script setup>
// A share file that holds the manual → a new kit, in one go.
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { api, mb } from '../api.js';
import { readShareFile } from '../sharefile.js';

// defaultRoot: where the manual goes when no manual folder is set (the server decides, this only shows it)
const props = defineProps({ ready: Boolean, defaultRoot: { type: String, default: '' } });
const router = useRouter();
const picker = ref(null);
const file = ref(null);
const share = ref(null);
const error = ref('');
const busy = ref(false);

const pages = computed(() => share.value.documents.flatMap((d) => d.pages ?? []));
const count = (k) => pages.value.reduce((n, p) => n + (p[k]?.length ?? 0), 0);

async function pick(ev) {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  error.value = '';
  share.value = null;
  try {
    const r = await readShareFile(f);
    if (!r.zip) throw new Error('매뉴얼 그림이 없는 공유 파일입니다. 내 매뉴얼로 키트를 먼저 등록한 뒤, 그 키트 화면의 "공유 파일 가져오기"를 쓰세요.');
    file.value = f;
    share.value = r.share;
  } catch (e) {
    error.value = e.message;
  }
}
async function make() {
  busy.value = true;
  error.value = '';
  try {
    const r = await api.newFromShare(file.value);
    router.push(`/kits/${r.kitId}`);
  } catch (e) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="card">
    <h2>공유 파일로 새 키트 만들기</h2>
    <p class="muted small" style="margin: 0 0 10px">다른 사람에게 받은 <code>.kitlog.zip</code> 파일로 매뉴얼과 분석 결과를 한 번에 등록합니다. <template v-if="defaultRoot">매뉴얼 폴더를 정하지 않아도 됩니다. 받은 매뉴얼은 <code>{{ defaultRoot }}</code>에 저장됩니다.</template><template v-else>매뉴얼은 매뉴얼 폴더 안의 "Kitlog 받은 키트"에 저장됩니다.</template></p>
    <button :disabled="busy || !ready" @click="picker.click()">공유 파일 고르기</button>
    <span v-if="!ready" class="muted small" style="margin-left: 10px">매뉴얼 폴더를 찾을 수 없습니다. 위에서 확인하세요.</span>
    <input ref="picker" type="file" accept=".zip,.json" hidden @change="pick" />
    <div v-if="share" class="small" style="margin-top: 12px">
      <strong>{{ share.kit?.name }}</strong> · {{ pages.length }}쪽 · {{ mb(file.size) }}
      <div>단계 {{ count('steps') }}개 · 데칼 {{ count('decals') }}곳 · 부품 위치 {{ count('spots') }}곳</div>
      <div class="row" style="margin-top: 10px">
        <button class="primary" :disabled="busy" @click="make">{{ busy ? '만드는 중…' : '새 키트 만들기' }}</button>
        <button :disabled="busy" @click="share = null">취소</button>
      </div>
    </div>
    <div v-if="error" class="notice bad small" style="margin-top: 10px">{{ error }}</div>
  </div>
</template>
