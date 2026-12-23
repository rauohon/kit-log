<script setup>
import { ref } from 'vue';

const props = defineProps({ modelValue: { type: Array, default: () => [] }, suggestions: { type: Array, default: () => [] } });
const emit = defineEmits(['update:modelValue']);
const text = ref('');
const listId = `tags-${Math.random().toString(36).slice(2, 8)}`;

function add() {
  const name = text.value.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  text.value = '';
  if (!name || props.modelValue.some((t) => t.toLowerCase() === name.toLowerCase())) return;
  emit('update:modelValue', [...props.modelValue, name]);
}
function remove(name) {
  emit('update:modelValue', props.modelValue.filter((t) => t !== name));
}
function onKey(e) {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    add();
  } else if (e.key === 'Backspace' && !text.value && props.modelValue.length) {
    remove(props.modelValue.at(-1));
  }
}
</script>

<template>
  <div class="tag-input">
    <span v-for="t in modelValue" :key="t" class="chip">
      {{ t }}<button type="button" :aria-label="`${t} 지우기`" @click="remove(t)">×</button>
    </span>
    <input v-model="text" :list="listId" placeholder="태그 입력 후 Enter" @keydown="onKey" @blur="add" />
    <datalist :id="listId">
      <option v-for="s in suggestions.filter((s) => !modelValue.includes(s))" :key="s" :value="s" />
    </datalist>
  </div>
</template>

<style scoped>
.tag-input {
  display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
  border: 1px solid var(--line); border-radius: 8px; padding: 5px 8px; background: var(--paper);
}
.tag-input:focus-within { outline: 2px solid var(--accent); outline-offset: -1px; }
.tag-input input { border: 0; outline: 0; flex: 1; min-width: 120px; padding: 2px; background: transparent; }
.chip button { border: 0; background: transparent; padding: 0 0 0 4px; color: inherit; cursor: pointer; font-size: 14px; line-height: 1; }
</style>
