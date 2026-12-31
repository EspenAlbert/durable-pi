<script setup lang="ts">
// The PRs I ignored: left out of the review requests and my PRs until un-ignored.
import { Eye } from "lucide-vue-next";
import type { IgnoredPr } from "../wips/api";
import { prUrl } from "../wips/links";

defineProps<{ items: IgnoredPr[]; busy: Record<string, string | undefined> }>();
defineEmits<{ unignore: [item: IgnoredPr] }>();
</script>

<template>
  <details v-if="items.length" class="wips-details wips-section">
    <summary>Ignored PRs · {{ items.length }}</summary>
    <ul class="wips-rows">
      <li v-for="item in items" :key="item._id" class="wips-row">
        <a
          class="wips-row-main"
          :href="prUrl(item.repo, item.pr_number)"
          target="_blank"
          rel="noopener"
          >{{ item.repo }}#{{ item.pr_number }}</a
        >
        <button class="secondary" :disabled="!!busy[item._id]" @click="$emit('unignore', item)">
          <Eye :size="15" />Un-ignore
        </button>
      </li>
    </ul>
  </details>
</template>
