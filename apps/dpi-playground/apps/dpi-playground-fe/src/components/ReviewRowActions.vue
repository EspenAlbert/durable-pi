<script setup lang="ts">
// A review row's turn actions: Reset (delete, then start again) and Done (no more turns). A closed
// review (done, merged, closed, or ignored) shows how it closed and offers neither.
import { CircleCheck, RotateCcw } from "lucide-vue-next";

defineProps<{
  review: { session: string; pr: string; closed_reason?: string };
  busy: Record<string, string | undefined>;
}>();
defineEmits<{ reset: []; done: [] }>();
</script>

<template>
  <span
    v-if="review.closed_reason"
    class="wips-badge"
    :title="`This review is ${review.closed_reason}`"
    >{{ review.closed_reason }}</span
  >
  <template v-else>
    <button
      class="secondary"
      :disabled="!!busy[review.session]"
      title="Delete the review and start it again from turn 1 with the chosen model and effort"
      @click="$emit('reset')"
    >
      <RotateCcw :size="15" />{{ busy[review.session] === "reset" ? "Resetting…" : "Reset" }}
    </button>
    <button
      class="secondary"
      :disabled="!!busy[review.session]"
      title="No more turns: archive the durable-pi session and the workspace, keep findings and labels"
      @click="$emit('done')"
    >
      <CircleCheck :size="15" />{{ busy[review.session] === "done" ? "Finishing…" : "Done" }}
    </button>
  </template>
</template>
