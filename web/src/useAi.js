// Is there an AI that Kitlog can run by itself (Ollama on this PC, or the user's own API key)?
// Most people have neither: the automatic-analysis parts of the UI appear only when `autoAi` is true.
// The server says available = reachable, or set up, or used before (a stopped Ollama stays visible).
import { ref, computed } from 'vue';
import { api } from './api.js';

export const aiStatus = ref(null); // null = not known yet
export const autoAi = computed(() => !!aiStatus.value?.available);
export async function checkAi() {
  try {
    aiStatus.value = await api.aiStatus();
  } catch (e) {
    aiStatus.value = { ok: false, available: autoAi.value, msg: e.message };
  }
}
