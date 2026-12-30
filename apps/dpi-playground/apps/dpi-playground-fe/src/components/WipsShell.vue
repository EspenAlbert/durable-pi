<script setup lang="ts">
// The frame of the review pages: the hub brand, links between the views, and the page's content.
import { ClipboardCheck, Network, Tags } from "lucide-vue-next";
import { queue } from "../wips/queue";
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
      <nav class="wips-nav">
        <RouterLink to="/"><Network :size="17" />Hub</RouterLink>
        <RouterLink to="/peer-review" :class="{ active: $route.path.startsWith('/peer-review') }"
          ><ClipboardCheck :size="17" />Peer review<span v-if="queue.length" class="wips-count">{{
            queue.length
          }}</span></RouterLink
        >
        <RouterLink to="/eval/cases"><Tags :size="17" />Eval cases</RouterLink>
      </nav>
    </header>
    <main class="wips-main"><slot /></main>
  </div>
</template>
