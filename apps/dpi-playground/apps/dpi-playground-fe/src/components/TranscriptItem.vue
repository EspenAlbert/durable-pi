<script setup lang="ts">
import { computed } from "vue";
import { Braces, GitFork, Layers } from "lucide-vue-next";
import type { TranscriptItem, ToolCallView } from "@sdk/transcript";
import { markdown } from "../client/markdown";
import { runByCall, runById } from "../client/jobs";
import JobCard from "./JobCard.vue";
import ToolRow from "./ToolRow.vue";

const props = defineProps<{ item: TranscriptItem }>();
const emit = defineEmits<{ fork: [entryId: number] }>();

type Blocks = Extract<TranscriptItem, { kind: "assistant" }>["blocks"];
const toolCalls = (blocks: Blocks) => blocks.flatMap((b) => (b.type === "tool" ? [b.call] : []));
const thoughts = (blocks: Blocks) =>
  blocks
    .flatMap((b) => (b.type === "thinking" ? [b.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");

/**
 * A step: an assistant entry that only thought and called tools. It renders as its tool rows,
 * without a header; the thinking rides on the first row. Entries with text keep their header.
 */
const step = computed(() => {
  const item = props.item;
  if (item.kind !== "assistant" || item.streaming || item.error) return undefined;
  if (item.blocks.some((b) => b.type === "text" && b.text.trim())) return undefined;
  const calls = toolCalls(item.blocks);
  return calls.length ? { calls, thinking: thoughts(item.blocks) } : undefined;
});
const entryId = (item: TranscriptItem) => (typeof item.id === "number" ? item.id : undefined);
/** An orphan tool result (its call is not in the transcript) as a finished call. */
const resultCall = (item: Extract<TranscriptItem, { kind: "tool-result" }>): ToolCallView => ({
  callId: `result-${item.id}`,
  name: item.name,
  args: undefined,
  status: item.isError ? "error" : "done",
  result: item.text,
  resultEntryId: item.id,
});
const entryClass = (item: TranscriptItem) =>
  item.kind === "user"
    ? "pi-user"
    : item.kind === "assistant"
      ? item.streaming
        ? "live-generation"
        : "pi-assistant"
      : item.kind === "tool-result"
        ? "pi-tool-result"
        : item.kind === "tool"
          ? "live-tool-entry"
          : item.entryKind.replaceAll(".", "-");
</script>

<template>
  <article
    class="entry"
    :class="[
      entryClass(item),
      { compact: !!step || item.kind === 'tool-result' || item.kind === 'tool' },
    ]"
  >
    <template v-if="item.kind === 'user'"
      ><div class="message-label">
        YOU <span>#{{ item.id }}</span>
      </div>
      <div class="user-message">{{ item.text }}</div></template
    >
    <template v-else-if="step"
      ><template v-for="(call, j) in step.calls" :key="call.callId"
        ><ToolRow
          :call="call"
          :entry-id="entryId(item)"
          :thinking="j === 0 ? step.thinking : undefined"
          @fork="emit('fork', $event)" /><JobCard
          v-if="call.name === 'run_durable_job' && runByCall(call.callId)"
          :run="runByCall(call.callId)!" /></template
    ></template>
    <template v-else-if="item.kind === 'assistant'"
      ><div class="message-label">
        AGENT
        <span v-if="item.streaming" class="streaming">Working</span
        ><span v-else>#{{ item.id }}</span
        ><button
          v-if="!item.streaming"
          class="fork-button"
          :aria-label="`Fork at entry ${item.id}`"
          title="Fork from this entry. App State stays shared."
          @click="emit('fork', item.id as number)"
        >
          <GitFork :size="14" />
        </button>
      </div>
      <template v-for="(b, j) in item.blocks" :key="j"
        ><div v-if="b.type === 'text'" class="markdown" v-html="markdown(b.text)" />
        <details v-else-if="b.type === 'thinking'" class="thinking">
          <summary>thinking</summary>
          <div>{{ b.text }}</div>
        </details>
        <template v-else
          ><ToolRow :call="b.call" @fork="emit('fork', $event)" /><JobCard
            v-if="b.call.name === 'run_durable_job' && runByCall(b.call.callId)"
            :run="runByCall(b.call.callId)!"
        /></template>
      </template>
      <div v-if="item.streaming && !item.blocks.length" class="typing"><i /><i /><i /></div>
      <div v-if="item.error" class="message-error">{{ item.error }}</div></template
    >
    <ToolRow
      v-else-if="item.kind === 'tool-result'"
      :call="resultCall(item)"
      @fork="emit('fork', $event)"
    />
    <template v-else-if="item.kind === 'tool'"
      ><ToolRow :call="item.call" /><JobCard
        v-if="item.call.name === 'run_durable_job' && runByCall(item.call.callId)"
        :run="runByCall(item.call.callId)!"
    /></template>
    <JobCard
      v-else-if="item.entryKind === 'demo.job' && runById((item.data as { taskId: number }).taskId)"
      :run="runById((item.data as { taskId: number }).taskId)!"
    />
    <template v-else
      ><div class="event-line">
        <Braces v-if="item.entryKind === 'demo.state-change'" :size="18" /><Layers
          v-else
          :size="18"
        /><span>{{ item.text }}</span
        ><button
          class="fork-button"
          :aria-label="`Fork at entry ${item.id}`"
          @click="emit('fork', item.id)"
        >
          <GitFork :size="14" />
        </button>
      </div>
      <details v-if="item.note" class="raw">
        <summary>Context note</summary>
        <pre>{{ item.note }}</pre>
      </details></template
    >
  </article>
</template>
