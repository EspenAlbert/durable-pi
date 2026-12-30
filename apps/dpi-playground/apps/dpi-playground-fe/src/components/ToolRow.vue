<script setup lang="ts">
// One tool call as a single line: status, tool, the argument that matters, the entry number.
// A click opens the thinking that led to it, the input, the result, and the one fork point.
import { computed } from "vue";
import { Activity, Brain, Check, ChevronRight, GitFork, Info, Wrench } from "lucide-vue-next";
import type { ToolCallView } from "@sdk/transcript";
import { inputText, toolSubject } from "../client/toolSubject";

const props = defineProps<{
  call: ToolCallView;
  /** The assistant entry that made the call; shown on the row, the fork point before a result. */
  entryId?: number;
  /** The entry's thinking, on its first row only. */
  thinking?: string;
}>();
const emit = defineEmits<{ fork: [entryId: number] }>();

const subject = computed(() => toolSubject(props.call.args));
// After the result is the useful fork point; before it, the assistant entry itself.
const forkAt = computed(() => props.call.resultEntryId ?? props.entryId);
</script>

<template>
  <details class="call-row" :class="[call.status]" :data-call-id="call.callId">
    <summary>
      <ChevronRight :size="14" class="call-row-chevron" />
      <Info v-if="call.status === 'error'" :size="14" class="call-row-icon" />
      <Check v-else-if="call.status === 'done'" :size="14" class="call-row-icon" />
      <Activity v-else-if="call.status === 'running'" :size="14" class="call-row-icon" />
      <Wrench v-else :size="14" class="call-row-icon" />
      <strong>{{ call.name }}</strong>
      <span
        v-if="subject.text"
        :class="['call-row-subject', { path: subject.path }]"
        :title="subject.text"
        ><span dir="ltr">{{ subject.text }}</span></span
      >
      <Brain v-if="thinking" :size="13" class="call-row-thinking" aria-label="has thinking" />
      <span v-if="call.status !== 'done'" class="call-row-status">{{ call.status }}</span>
      <span v-if="entryId !== undefined" class="call-row-id">#{{ entryId }}</span>
    </summary>
    <div class="call-row-body">
      <template v-if="thinking">
        <div class="call-row-label">Thinking</div>
        <div class="call-row-thought">{{ thinking }}</div>
      </template>
      <template v-if="call.args !== undefined">
        <div class="call-row-label">Input</div>
        <pre>{{ inputText(call.args) }}</pre>
      </template>
      <template v-if="call.result !== undefined">
        <div class="call-row-label">Result</div>
        <pre>{{ call.result }}</pre>
      </template>
      <template v-else-if="call.output">
        <div class="call-row-label">Live output</div>
        <pre>{{ call.output }}</pre>
      </template>
      <button
        v-if="forkAt !== undefined"
        class="call-row-fork"
        :title="`Fork from entry ${forkAt}. App State stays shared.`"
        @click="emit('fork', forkAt)"
      >
        <GitFork :size="14" />Fork here
      </button>
    </div>
  </details>
</template>
