<script setup lang="ts">
// The links between the views, in the top bar of the hub and of the review pages.
import { ClipboardCheck, GitPullRequest, Network, Tags } from "lucide-vue-next";
import { useRoute } from "vue-router";
import { myQueue, peerQueue, useQueue } from "../wips/queue";

const route = useRoute();
useQueue();
</script>

<template>
  <nav class="page-nav" aria-label="Pages">
    <RouterLink
      to="/"
      title="Hub"
      :class="{ active: route.name === 'hub' || route.name === 'conversation' }"
      ><Network :size="17" /><span class="page-label">Hub</span></RouterLink
    >
    <RouterLink
      to="/peer-review"
      title="Peer review"
      :class="{ active: route.path.startsWith('/peer-review') }"
      ><ClipboardCheck :size="17" /><span class="page-label">Peer review</span
      ><span v-if="peerQueue.length" class="wips-count">{{ peerQueue.length }}</span></RouterLink
    >
    <RouterLink to="/my-prs" title="My PRs"
      ><GitPullRequest :size="17" /><span class="page-label">My PRs</span
      ><span v-if="myQueue.length" class="wips-count">{{ myQueue.length }}</span></RouterLink
    >
    <RouterLink to="/eval/cases" title="Eval cases"
      ><Tags :size="17" /><span class="page-label">Eval cases</span></RouterLink
    >
  </nav>
</template>
