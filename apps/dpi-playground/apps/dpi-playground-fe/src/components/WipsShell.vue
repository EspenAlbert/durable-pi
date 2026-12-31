<script setup lang="ts">
// The frame of the review pages: the hub brand, links between the views, and the page's content.
import PageNav from "./PageNav.vue";
defineProps<{ title?: string }>();
</script>

<template>
  <div class="wips-shell">
    <header class="topbar wips-topbar">
      <div class="brand">
        <RouterLink to="/" class="wips-home" title="Hub"
          ><img class="brandmark" src="/icons/durable-pi.svg" alt="Durable Pi" /><strong
            >Durable Pi</strong
          ></RouterLink
        >
        <span v-if="title" class="brand-separator">/</span><span v-if="title">{{ title }}</span>
      </div>
      <PageNav />
    </header>
    <main class="wips-main"><slot /></main>
  </div>
</template>
