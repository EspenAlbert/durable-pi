<script setup lang="ts">
// The reviews with open findings, one side of the queue: my own PRs or others'. The page owns the
// delete (`useReviewActions`) and the refresh.
import { computed, onBeforeUnmount, ref } from "vue";
import { RefreshCw, Trash2 } from "lucide-vue-next";
import { SEVERITIES, type QueueItem } from "../wips/api";
import { age } from "../wips/format";
import { reviewRoute } from "../wips/links";
import { queueError, queueLoaded } from "../wips/queue";

const props = defineProps<{
  items: QueueItem[];
  deleting: Record<string, boolean>;
  refreshing: boolean;
}>();
defineEmits<{ refresh: []; remove: [item: QueueItem] }>();

const now = ref(Date.now());
const ticker = setInterval(() => (now.value = Date.now()), 60_000);
onBeforeUnmount(() => clearInterval(ticker));

const counted = computed(() =>
  props.items.map((item) => ({
    ...item,
    severities: SEVERITIES.filter((s) => item.counts[s]).map((s) => ({ s, n: item.counts[s] })),
  })),
);
</script>

<template>
  <section class="wips-section">
    <header class="wips-section-head">
      <h1>Needs me</h1>
      <button class="icon-button" title="Refresh" :disabled="refreshing" @click="$emit('refresh')">
        <RefreshCw :size="17" />
      </button>
    </header>
    <p v-if="queueError" class="wips-error">{{ queueError }}</p>
    <p v-else-if="queueLoaded && !items.length" class="muted">No session has open findings.</p>
    <ul class="wips-rows">
      <li v-for="item in counted" :key="item.session" class="wips-row">
        <RouterLink :to="reviewRoute(item.session)" class="wips-row-main">
          <strong>{{ item.title || item.pr }}</strong>
          <span class="muted"
            >{{ item.pr }} · {{ item.author }} · {{ age(item.oldest_open_at, now) }}</span
          >
        </RouterLink>
        <span v-if="item.followup" class="wips-badge">follow-up</span>
        <span class="wips-counts">
          <span v-for="c in item.severities" :key="c.s" :class="['wips-sev', `sev-${c.s}`]"
            >{{ c.n }} {{ c.s }}</span
          >
        </span>
        <button
          class="secondary danger"
          :disabled="deleting[item.session]"
          title="Archive the durable-pi session and remove the review and its workspace"
          @click="$emit('remove', item)"
        >
          <Trash2 :size="15" />{{ deleting[item.session] ? "Deleting…" : "Delete" }}
        </button>
      </li>
    </ul>
  </section>
</template>
