// Compile-time proof that the values pi-durable's built-in documents and entries still fit the
// SDK's wire contract. If a pi-durable upgrade changes these shapes, `npm run check` fails here.
import type {
  AgentState,
  CompactionStatus,
  EntryRecord,
  InboxItem,
  ToolSlot,
  UsageState,
} from "@earendil-works/pi-durable";
import type {
  WireAgentEvent,
  WireAgentState,
  WireCompaction,
  WireEntry,
  WireQueued,
  WireSnapshotEvent,
  WireToolSlot,
  WireUsageState,
} from "../../dpi-sdk/src/api.js";

/** The transcript entries of a conversation view, as the wire entries. */
export const entriesFit = (entries: readonly EntryRecord[]): readonly WireEntry[] => entries;

/** The agent document of a conversation, as the wire agent state. */
export const agentFits = (agent: AgentState): WireAgentState => agent;

/** The usage ledger of a conversation, as the wire usage state. */
export const usageFits = (usage: UsageState): WireUsageState => usage;

/** One queued submission, as the wire queue item. */
export const queuedFits = (item: InboxItem): WireQueued => ({ id: item.id, mode: item.mode });

/** One tool call of the live document, as the wire tool slot. */
export const toolFits = (slot: ToolSlot): WireToolSlot => ({
  callId: slot.callId,
  name: slot.name,
  taskId: slot.taskId,
  status: slot.status === "sleeping" || slot.status === "waiting" ? "pending" : slot.status,
  output: slot.output,
  droppedBytes: slot.droppedBytes,
  droppedLines: slot.droppedLines,
  details: slot.details,
  entry: slot.entry,
});

/** One live compaction task, as the wire compaction. */
export const compactionFits = (status: CompactionStatus): WireCompaction => ({
  taskId: status.taskId,
  reason: status.trigger,
  blocking: status.blocking,
  attempt: status.attempt,
  retry: status.retry ? { at: status.retry.at, error: status.retry.error } : undefined,
});

/** The snapshot the agent stream opens with, as the wire snapshot. */
export const snapshotFits = (
  entries: readonly EntryRecord[],
  agent: AgentState,
  usage: UsageState,
): WireSnapshotEvent => ({
  type: "snapshot",
  entries: entriesFit(entries),
  tools: [],
  compactions: [],
  inbox: [],
  agent: agentFits(agent),
  usage: usageFits(usage),
});

/** The events the agent stream derives from a view, as the wire events. */
export const entryEventFits = (entry: EntryRecord): WireAgentEvent => ({ type: "entry_appended", entry });
export const runEventFits = (inputs: readonly number[]): WireAgentEvent => ({ type: "run_start", inputs });
export const agentEventFits = (agent: AgentState): WireAgentEvent => ({ type: "agent_changed", agent });
export const usageEventFits = (usage: UsageState): WireAgentEvent => ({ type: "usage_changed", usage });
export const queuedEventFits = (item: InboxItem): WireAgentEvent => ({
  type: "inbox_update",
  items: [queuedFits(item)],
});
export const toolEventFits = (slot: ToolSlot): WireAgentEvent => ({
  type: "tool_execution_start",
  toolCallId: slot.callId,
  toolName: slot.name,
  args: {},
});
export const compactionEventFits = (status: CompactionStatus): WireAgentEvent => ({
  type: "compaction_start",
  taskId: status.taskId,
  reason: status.trigger,
  blocking: status.blocking,
});
