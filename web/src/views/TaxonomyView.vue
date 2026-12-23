<script setup>
import { ref, onMounted } from 'vue';
import { api, KIND_LABEL } from '../api.js';

const tax = ref(null);
const error = ref('');
const notice = ref('');

async function load() {
  tax.value = await api.taxonomy();
}
onMounted(load);

async function rename(kind, e) {
  const name = prompt(`${KIND_LABEL[kind]} 이름 바꾸기 (이미 있는 이름을 쓰면 하나로 합쳐집니다)`, e.name);
  if (!name || name === e.name) return;
  error.value = notice.value = '';
  try {
    const r = await api.renameEntity(kind, e.id, name);
    if (r.merged) notice.value = `"${e.name}"을(를) "${name}"에 합쳤습니다.`;
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

async function remove(kind, e) {
  const msg = e.kit_count ? `"${e.name}"을(를) 지울까요? 키트 ${e.kit_count}개에서 이 ${KIND_LABEL[kind]}가 빠집니다(키트는 그대로).` : `"${e.name}"을(를) 지울까요?`;
  if (!confirm(msg)) return;
  error.value = notice.value = '';
  try {
    await api.deleteEntity(kind, e.id);
    await load();
  } catch (err) {
    error.value = err.message;
  }
}
</script>

<template>
  <div class="page-head">
    <div>
      <h1>분류</h1>
      <div class="muted small">제조사·작품·태그의 이름을 고치거나 합치고 지웁니다. 키트에 지정하는 건 키트 목록(여러 개 한꺼번에)이나 키트 상세에서 합니다.</div>
    </div>
  </div>
  <div v-if="notice" class="notice">{{ notice }}</div>
  <div v-if="error" class="notice bad">{{ error }}</div>

  <div v-if="tax" class="tax-grid">
    <div v-for="kind in ['manufacturer', 'series', 'tag']" :key="kind" class="card">
      <h2>{{ KIND_LABEL[kind] }} <span class="muted small">{{ tax[kind].length }}</span></h2>
      <p v-if="!tax[kind].length" class="muted small">아직 없습니다.</p>
      <table v-else>
        <tbody>
          <tr v-for="e in tax[kind]" :key="e.id">
            <td>
              <router-link :to="{ path: '/', query: { [kind]: e.id } }">{{ e.name }}</router-link>
              <span class="muted small"> · {{ e.kit_count }}</span>
            </td>
            <td style="text-align: right; white-space: nowrap">
              <button class="small" @click="rename(kind, e)">이름</button>
              <button class="small danger" @click="remove(kind, e)">지우기</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.tax-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; align-items: start; }
.tax-grid .card { margin: 0; }
</style>
