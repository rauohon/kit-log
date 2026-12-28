<script setup>
// First screen until the first analysis result exists: what to do, in order, with what is already done.
import { computed } from 'vue';
import { autoAi } from '../useAi.js';

const props = defineProps({ config: { type: Object, required: true } });
const now = computed(() => (!props.config.rootExists ? 1 : !props.config.kitCount ? 2 : 3));
const cls = (n) => ({ done: n < now.value, now: n === now.value });
</script>

<template>
  <div class="card">
    <h2>시작하기</h2>
    <p class="muted" style="margin: 0 0 14px">가지고 있는 프라모델 매뉴얼을 보면서, 붙인 데칼과 조립한 단계를 기록합니다.</p>
    <ol class="steps">
      <li :class="cls(1)">
        <span class="no">{{ now > 1 ? '✓' : 1 }}</span>
        <div>
          <strong>매뉴얼 폴더 정하기</strong>
          <div class="muted small">매뉴얼(PDF · 사진)을 모아 둔 폴더를 고릅니다. 원본은 수정하지 않습니다. 공유 파일(<code>.kitlog.zip</code>)을 받았다면 폴더를 정하지 않고 바로 열 수 있습니다.</div>
          <router-link v-if="now === 1" to="/import"><button class="primary">시작하기</button></router-link>
        </div>
      </li>
      <li :class="cls(2)">
        <span class="no">{{ now > 2 ? '✓' : 2 }}</span>
        <div>
          <strong>키트 추가하기</strong>
          <div class="muted small">폴더에서 매뉴얼을 찾아 등록하거나, 다른 사람에게 받은 공유 파일(<code>.kitlog.zip</code>)로 한 번에 만듭니다.</div>
          <router-link v-if="now === 2" to="/import"><button class="primary">키트 추가</button></router-link>
        </div>
      </li>
      <li :class="cls(3)">
        <span class="no">3</span>
        <div>
          <strong>분석 결과 넣기</strong>
          <div class="muted small">조립 단계, 부품, 데칼 위치를 넣습니다. 공유 파일로 만든 키트에는 이미 들어 있습니다.</div>
          <ul class="small">
            <li><strong>공유 파일</strong> — 같은 키트를 분석한 사람에게 받아 가져옵니다. 가장 쉽습니다.</li>
            <li v-if="autoAi"><strong>자동 분석</strong> — 이 PC에 준비된 AI가 매뉴얼을 읽습니다.</li>
            <li><strong>채팅 AI</strong> — ChatGPT, Claude, Gemini 같은 채팅 AI에 쪽 이미지를 올리고 답을 붙여넣습니다.</li>
          </ul>
          <div v-if="now === 3" class="small">아래 목록에서 키트 이름을 누르면 할 수 있습니다.</div>
        </div>
      </li>
      <li>
        <span class="no">4</span>
        <div>
          <strong>검수하고 조립하기</strong>
          <div class="muted small">AI가 읽은 결과에는 틀린 곳이 있을 수 있습니다. 매뉴얼과 비교해 고치고, 런너를 버리기 전에는 실물을 꼭 확인하세요.</div>
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 16px; }
.steps > li { display: flex; gap: 12px; }
.no { flex: none; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-weight: 700; font-size: 14px; background: var(--soft); color: var(--muted); }
.now .no { background: var(--accent); color: var(--accent-ink); }
.done .no { background: var(--ok-soft); color: var(--ok); }
.steps ul { margin: 6px 0; padding-left: 18px; }
.steps button { margin-top: 8px; }
</style>
