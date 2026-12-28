<script setup>
import { onMounted } from 'vue';
import { autoAi, checkAi } from './useAi.js';
import UpdateButton from './components/UpdateButton.vue';
onMounted(checkAi);
</script>

<template>
  <header class="topbar">
    <router-link to="/" class="brand"><span class="brand-mark"></span>Kitlog</router-link>
    <nav class="nav">
      <router-link to="/">키트</router-link>
      <router-link to="/taxonomy">분류</router-link>
      <router-link to="/import">키트 추가</router-link>
      <router-link v-if="autoAi" to="/ai">AI 작업</router-link>
    </nav>
    <UpdateButton />
  </header>
  <main :class="{ wide: $route.meta.wide }">
    <!-- key by path: /kits/9 → /kits/12 must not reuse the old kit page state (open panels, selections) -->
    <router-view :key="$route.path" />
  </main>
</template>
