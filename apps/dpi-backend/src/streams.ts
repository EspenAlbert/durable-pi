// Server-Sent Event streams. Three scopes share one frame envelope (see dpi-sdk/src/api.ts):
// device (tree + activity), session (agents, tasks, usage) and agent (pi-durable agent events).
// Streams are viewers only: closing one never aborts work or closes a harness.
import type { Request, Response } from "express";
import type {
  AgentState,
  CompactionStatus,
  Conversation,
  ConversationView,
  EntryRecord,
  Harness,
  InboxItem,
  InboxState,
  JsonObject,
  LiveState,
  ToolSlot,
  UsageState,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import type {
  Activity,
  DeviceTree,
  Frame,
  StreamScope,
  WireAgentEvent,
  WireAgentState,
  WireAssistantBlock,
  WireAssistantMessage,
  WireCompaction,
  WireEntry,
  WireMessageChange,
  WireQueued,
  WireSnapshotEvent,
  WireToolSlot,
  WireUsage,
  WireUsageState,
} from "../../dpi-sdk/src/api.js";
import {
  AGENT_DOC_KINDS,
  DEVICE_DOC_KINDS,
  type SessionRow,
  type Store,
} from "./store.js";
import { invalid } from "./errors.js";

const MAX_BUFFER = 2_000_000;

export interface Sse {
  send(frame: Frame): void;
  readonly closed: boolean;
  onClose(fn: () => void): void;
  sendIfChanged(key: string, frame: Frame): void;
}

export function openSse(res: Response, scope: StreamScope): Sse {
  res.status(200).set({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders();
  res.socket?.setNoDelay(true);
  let seq = 0;
  let closed = false;
  const cleanups: Array<() => void> = [];
  const last = new Map<string, string>();
  const ping = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 15_000);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {}
    }
  };
  res.on("close", close);
  const send = (frame: Frame) => {
    if (closed) return;
    if (res.writableLength > MAX_BUFFER) {
      // A slow viewer reconnects to a fresh snapshot instead of buffering without bound.
      res.end();
      close();
      return;
    }
    res.write(
      `id: ${++seq}\nevent: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
    );
  };
  send({ type: "hello", apiVersion: 1, serverTime: Date.now(), scope });
  return {
    send,
    get closed() {
      return closed;
    },
    onClose(fn) {
      if (closed) fn();
      else cleanups.push(fn);
    },
    sendIfChanged(key, frame) {
      const json = JSON.stringify(frame);
      if (last.get(key) === json) return;
      last.set(key, json);
      send(frame);
    },
  };
}

/** Run `fn` at most once per `ms`, never concurrently, always catching up on the latest trigger. */
export function coalesce(fn: () => Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  const run = async () => {
    timer = undefined;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await fn();
    } catch (e) {
      console.error(
        "[dpi-backend] stream update failed:",
        e instanceof Error ? e.message : e,
      );
    } finally {
      running = false;
      if (again) {
        again = false;
        trigger();
      }
    }
  };
  const trigger = () => {
    if (!timer) timer = setTimeout(() => void run(), ms);
  };
  return Object.assign(trigger, {
    now: run,
    cancel: () => timer && clearTimeout(timer),
  });
}

export function parseDocs(raw: unknown, allowed: readonly string[]): string[] {
  if (raw === undefined || raw === "") return [];
  if (typeof raw !== "string")
    throw invalid("docs must be a comma-separated list");
  const kinds = [
    ...new Set(
      raw
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
    ),
  ];
  for (const kind of kinds)
    if (!allowed.includes(kind))
      throw invalid(`Unknown document ${kind}. Allowed: ${allowed.join(", ")}`);
  return kinds;
}

export function diffActivity(
  prev: DeviceTree | undefined,
  next: DeviceTree,
): Activity[] {
  if (!prev) return [];
  const before = new Map(
    prev.sessions.flatMap((s) =>
      s.agents.map((a) => [`${s.id}/${a.id}`, a.busy] as const),
    ),
  );
  return next.sessions.flatMap((s) =>
    s.agents.flatMap((a): Activity[] => {
      const was = before.get(`${s.id}/${a.id}`) ?? false;
      if (was === a.busy) return [];
      return [
        {
          type: a.busy ? "agent.started" : "agent.finished",
          sessionId: s.id,
          agentId: a.id,
          at: next.at,
        },
      ];
    }),
  );
}

// ---------------------------------------------------------------- device scope

export function deviceStream(store: Store, req: Request, res: Response) {
  const docs = parseDocs(req.query.docs, DEVICE_DOC_KINDS);
  const sse = openSse(res, { kind: "device" });
  let previous: DeviceTree | undefined;
  const push = coalesce(async () => {
    if (sse.closed) return;
    const tree = await store.tree();
    const { at: _at, ...stable } = tree;
    const items = diffActivity(previous, tree);
    previous = tree;
    sse.sendIfChanged("tree", { type: "tree", tree: { ...stable, at: 0 } });
    if (items.length) {
      for (const item of items)
        if (item.type === "agent.finished") {
          const row = store.list().find((r) => r.id === item.sessionId);
          if (row)
            item.preview = await store
              .preview(row, item.agentId)
              .catch(() => undefined);
        }
      sse.send({ type: "activity", items });
    }
    for (const kind of docs) {
      const doc = await store.deviceDoc(kind);
      sse.sendIfChanged(`doc:${kind}`, {
        type: "doc",
        kind,
        value: doc.value,
        revision: doc.revision,
      });
    }
  }, 250);
  sse.onClose(store.subscribe(push));
  sse.onClose(() => push.cancel());
  void push.now();
}

// ---------------------------------------------------------------- session scope

export async function sessionStream(
  store: Store,
  row: SessionRow,
  res: Response,
) {
  const h = store.harness(row);
  const sse = openSse(res, { kind: "session", sessionId: row.id });
  const watch = await h.watchTaskGraph(ctx);
  const tasksOf = (value: { tasks: Readonly<Record<string, unknown>> }) =>
    Object.values(value.tasks).map((t) => store.taskNode(t));
  let tasks = await store.labelTasks(h, tasksOf(watch.value));
  sse.send({
    type: "session",
    agents: await store.agents(row, tasks),
    tasks,
    usage: await store.usage(h),
  });
  watch.start(async (call) => {
    if (call.kind === "failed") return;
    if (sse.closed) return;
    tasks = await store.labelTasks(h, tasksOf(call.value));
    sse.sendIfChanged("tasks", { type: "tasks", tasks });
    push();
  });
  const push = coalesce(async () => {
    if (sse.closed || !store.opened.has(row.id)) return;
    sse.sendIfChanged("agents", {
      type: "agents",
      agents: await store.agents(row, tasks),
    });
    sse.sendIfChanged("usage", { type: "usage", usage: await store.usage(h) });
  }, 250);
  const commits = h.observeCommits({ advance: () => push(), end: () => {} });
  // Agent names live in the device catalog, not the harness: a rename only fires the store's change feed.
  const offCatalog = store.subscribe(() => push());
  sse.onClose(() => {
    commits.detach();
    offCatalog();
    push.cancel();
    void watch.stop();
  });
}

// ---------------------------------------------------------------- agent scope

/** The built-in conversation documents the agent stream reads. */
const DOC_AGENT = "pi.agent";
const DOC_INBOX = "pi.inbox";
const DOC_LIVE = "pi.live";
const DOC_USAGE = "pi.usage";

/** One built-in document of a conversation view, as its typed value. */
function docOf<T>(view: ConversationView, kind: string): T | undefined {
  const value: JsonObject | undefined = view.docs[kind];
  return value === undefined ? undefined : (value as unknown as T);
}

/** The entries of a view, as the wire entries. */
function wireEntries(entries: readonly EntryRecord[]): WireEntry[] {
  return JSON.parse(JSON.stringify(entries)) as WireEntry[];
}

/** One transcript entry, as the wire entry. */
function wireEntry(entry: EntryRecord): WireEntry {
  return JSON.parse(JSON.stringify(entry)) as WireEntry;
}

/** The newest assistant entry of a view, if it has one. */
function newestAssistant(view: ConversationView): WireEntry | undefined {
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i];
    if (entry.kind === "pi.assistant") return wireEntry(entry);
  }
  return undefined;
}

/** The assistant message of a committed entry, as the wire message. */
function assistantMessage(entry: WireEntry): WireAssistantMessage {
  const message = (entry.model ?? []).find(
    (m): m is WireAssistantMessage => m.role === "assistant",
  );
  return (
    message ?? {
      role: "assistant",
      content: [],
      provider: "",
      model: "",
      usage: emptyUsage(),
      stopReason: "",
    }
  );
}

/** An empty usage, for an entry without an assistant message. */
function emptyUsage(): WireUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** The usage of one model or tool, as the wire usage. */
function wireUsage(usage: Usage): WireUsage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: {
      input: usage.cost.input,
      output: usage.cost.output,
      cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite,
      total: usage.cost.total,
    },
  };
}

/** The usage ledger of a conversation, as the wire usage state. */
function wireUsageState(state: UsageState | undefined): WireUsageState {
  const models: Record<string, WireUsage> = {};
  for (const [key, usage] of Object.entries(state?.models ?? {}))
    models[key] = wireUsage(usage);
  const tools: Record<string, WireUsage> = {};
  for (const [key, usage] of Object.entries(state?.tools ?? {}))
    tools[key] = wireUsage(usage);
  return { models, tools };
}

/** The agent state of a conversation, as the wire agent state. */
function wireAgent(agent: AgentState): WireAgentState {
  return {
    model: agent.model,
    thinkingLevel: agent.thinkingLevel,
    extensions: agent.extensions,
    tools: agent.tools,
    instructions: agent.instructions,
    cwd: agent.cwd,
  };
}

/** The queued submissions of a conversation, as the wire queue. */
function wireQueued(items: readonly InboxItem[]): WireQueued[] {
  return items.map((item) => ({ id: item.id, mode: item.mode }));
}

/** One tool call of the live document, as the wire slot. */
function wireTool(slot: ToolSlot): WireToolSlot {
  return {
    callId: slot.callId,
    name: slot.name,
    taskId: slot.taskId,
    status:
      slot.status === "sleeping" || slot.status === "waiting"
        ? "pending"
        : slot.status,
    output: slot.output,
    droppedBytes: slot.droppedBytes,
    droppedLines: slot.droppedLines,
    details: slot.details,
    entry: slot.entry,
  };
}

/** One live compaction task, as the wire compaction. */
function wireCompaction(status: CompactionStatus): WireCompaction {
  return {
    taskId: status.taskId,
    reason: status.trigger,
    blocking: status.blocking,
    attempt: status.attempt,
    retry: status.retry
      ? { at: status.retry.at, error: status.retry.error }
      : undefined,
  };
}

/** One block of an assistant message, as the wire block. */
function wireBlock(
  block: TextContent | ThinkingContent | ToolCall,
): WireAssistantBlock {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "thinking")
    return {
      type: "thinking",
      thinking: block.thinking,
      redacted: block.redacted,
    };
  return {
    type: "toolCall",
    id: block.id,
    name: block.name,
    arguments: block.arguments,
  };
}

/** The partial answer of a live generation, as the wire message. */
function wireMessage(message: AssistantMessage): WireAssistantMessage {
  return {
    role: "assistant",
    content: message.content.map(wireBlock),
    provider: message.provider,
    model: message.model,
    usage: wireUsage(message.usage),
    stopReason: message.stopReason,
    errorMessage: message.errorMessage,
    timestamp: message.timestamp,
  };
}

/** The live generation, as the wire generation. */
function wireGeneration(
  generation: LiveState["generation"],
): WireSnapshotEvent["generation"] {
  if (!generation) return undefined;
  return {
    attempt: generation.attempt,
    message: generation.message ? wireMessage(generation.message) : undefined,
    retry: generation.retry
      ? { at: generation.retry.at, error: generation.retry.error }
      : undefined,
    deferred: generation.deferred
      ? { pollAt: generation.deferred.pollAt }
      : undefined,
  };
}

/** The changes between two partial assistant messages. */
function messageChanges(
  before: WireAssistantMessage,
  after: WireAssistantMessage,
): WireMessageChange[] {
  const changes: WireMessageChange[] = [];
  const beforeBlocks = before.content;
  const afterBlocks = after.content;
  for (let i = 0; i < afterBlocks.length; i++) {
    const previous = beforeBlocks[i];
    const block = afterBlocks[i];
    if (!previous) {
      changes.push({ type: "block", contentIndex: i, block });
      continue;
    }
    if (previous.type === "text" && block.type === "text") {
      if (!block.text.startsWith(previous.text))
        changes.push({ type: "block", contentIndex: i, block });
      else if (block.text.length > previous.text.length)
        changes.push({
          type: "text_delta",
          contentIndex: i,
          delta: block.text.slice(previous.text.length),
        });
      continue;
    }
    if (previous.type === "thinking" && block.type === "thinking") {
      if (!block.thinking.startsWith(previous.thinking))
        changes.push({ type: "block", contentIndex: i, block });
      else if (block.thinking.length > previous.thinking.length)
        changes.push({
          type: "thinking_delta",
          contentIndex: i,
          delta: block.thinking.slice(previous.thinking.length),
        });
      continue;
    }
    if (JSON.stringify(previous) !== JSON.stringify(block))
      changes.push({ type: "block", contentIndex: i, block });
  }
  return changes;
}

/** The arguments of a tool call, from the assistant entry that holds it. */
function toolArgs(view: ConversationView, callId: string): unknown {
  for (const entry of view.entries) {
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      for (const block of message.content) {
        if (block.type === "toolCall" && block.id === callId)
          return block.arguments;
      }
    }
  }
  return undefined;
}

/** The wire events between two revisions of one conversation view. */
class AgentEvents {
  private entryIds = new Set<number>();
  private run?: { inputs: readonly number[] };
  private tools = new Map<string, WireToolSlot>();
  private outputs = new Map<string, string>();
  private ended = new Set<string>();
  private message?: WireAssistantMessage;
  private attempt = 0;
  private endedEntry = 0;
  private compactions = new Map<number, CompactionStatus>();
  private retry?: { at: number; error: string };
  private failure?: { taskId: number; kind: string; message: string };
  private agent = "";
  private usage = "";
  private inbox = "";

  /** The snapshot of the first revision. It seeds the diff, so the revision itself emits nothing. */
  snapshot(view: ConversationView): WireSnapshotEvent {
    const live = docOf<LiveState>(view, DOC_LIVE);
    const agent = docOf<AgentState>(view, DOC_AGENT);
    const usage = docOf<UsageState>(view, DOC_USAGE);
    const inbox = docOf<InboxState>(view, DOC_INBOX);
    const snapshot: WireSnapshotEvent = {
      type: "snapshot",
      entries: wireEntries(view.entries),
      run: live?.run ? { inputs: live.run.inputs } : undefined,
      generation: wireGeneration(live?.generation),
      tools: (live?.tools ?? []).map(wireTool),
      compactions: (live?.compactions ?? []).map(wireCompaction),
      inbox: wireQueued(inbox?.items ?? []),
      agent: wireAgent(agent ?? {}),
      usage: wireUsageState(usage),
    };
    this.seed(view);
    return snapshot;
  }

  /** The events between the last revision and this one. */
  diff(view: ConversationView): WireAgentEvent[] {
    const events: WireAgentEvent[] = [];
    const live = docOf<LiveState>(view, DOC_LIVE);
    const generation = live?.generation;

    // The partial answer of the live generation: it starts, streams, and ends with its entry.
    const attempt = generation?.attempt ?? 0;
    const message = generation?.message
      ? wireMessage(generation.message)
      : undefined;
    const hadMessage = this.message !== undefined;
    let started = false;
    if (message && (!hadMessage || attempt !== this.attempt)) {
      events.push({ type: "message_start", message });
      started = true;
    } else if (message && this.message) {
      const changes = messageChanges(this.message, message);
      if (changes.length)
        events.push({ type: "message_update", usage: message.usage, changes });
    }
    this.message = message;
    this.attempt = attempt;

    // New transcript entries.
    for (const entry of view.entries) {
      if (this.entryIds.has(entry.id)) continue;
      this.entryIds.add(entry.id);
      const wire = wireEntry(entry);
      events.push({ type: "entry_appended", entry: wire });
      if (entry.kind !== "pi.assistant") continue;
      // The committed answer ends the live message. A short answer never streams a partial, so it starts here.
      if (!hadMessage && !started)
        events.push({ type: "message_start", message: assistantMessage(wire) });
      events.push({ type: "message_end", entry: wire });
      this.endedEntry = entry.id;
    }

    // The live message ended without an answer of its own.
    if (hadMessage && !message) {
      const entry = newestAssistant(view);
      if (entry && this.endedEntry !== entry.id) {
        events.push({ type: "message_end", entry });
        this.endedEntry = entry.id;
      }
    }

    // The tool round of the live generation.
    const tools = new Map(
      (live?.tools ?? []).map((slot) => [slot.callId, wireTool(slot)]),
    );
    for (const [callId, slot] of tools) {
      const before = this.tools.get(callId);
      if (!before) {
        // A new call: it starts, and the output it has so far follows.
        this.ended.delete(callId);
        this.outputs.set(callId, "");
        const args = toolArgs(view, callId);
        events.push({
          type: "tool_execution_start",
          toolCallId: callId,
          toolName: slot.name,
          args,
        });
        if (slot.output) {
          events.push({
            type: "tool_execution_update",
            toolCallId: callId,
            toolName: slot.name,
            output: { set: slot.output },
          });
          this.outputs.set(callId, slot.output);
        }
        continue;
      }
      const sent = this.outputs.get(callId) ?? "";
      if (slot.output !== undefined && slot.output !== sent) {
        // The output grew: the client appends what is new, or takes it whole when it was cut.
        const output = slot.output.startsWith(sent)
          ? { append: slot.output.slice(sent.length) }
          : { set: slot.output };
        events.push({
          type: "tool_execution_update",
          toolCallId: callId,
          toolName: slot.name,
          output,
          details: slot.details,
        });
        this.outputs.set(callId, slot.output);
      } else if (before.details !== slot.details)
        events.push({
          type: "tool_execution_update",
          toolCallId: callId,
          toolName: slot.name,
          details: slot.details,
        });
      if (slot.status === "done" && !this.ended.has(callId)) {
        this.ended.add(callId);
        events.push({
          type: "tool_execution_end",
          toolCallId: callId,
          toolName: slot.name,
        });
      }
    }
    for (const [callId, slot] of this.tools) {
      if (tools.has(callId) || this.ended.has(callId)) continue;
      this.ended.add(callId);
      events.push({
        type: "tool_execution_end",
        toolCallId: callId,
        toolName: slot.name,
      });
    }
    this.tools = tools;

    // The run: it starts with its inputs and ends when the live document drops it.
    const run = live?.run ? { inputs: live.run.inputs } : undefined;
    if (run && !this.run)
      events.push({ type: "run_start", inputs: run.inputs });
    if (!run && this.run)
      events.push({ type: "run_end", inputs: this.run.inputs });
    this.run = run;

    // The live compaction tasks.
    const compactions = new Map<number, CompactionStatus>(
      (live?.compactions ?? []).map(
        (status) => [status.taskId, status] as const,
      ),
    );
    for (const [taskId, status] of compactions) {
      if (this.compactions.has(taskId)) continue;
      events.push({
        type: "compaction_start",
        taskId,
        reason: status.trigger,
        blocking: status.blocking,
      });
    }
    for (const [taskId, status] of this.compactions) {
      if (compactions.has(taskId)) continue;
      events.push({ type: "compaction_end", taskId, reason: status.trigger });
    }
    this.compactions = compactions;

    // The durable backoff of the generation.
    const retry = generation?.retry
      ? { at: generation.retry.at, error: generation.retry.error }
      : undefined;
    if (retry && !this.retry)
      events.push({
        type: "auto_retry_start",
        attempt: generation?.attempt ?? 0,
        at: retry.at,
        errorMessage: retry.error,
      });
    if (!retry && this.retry)
      events.push({ type: "auto_retry_end", attempt: this.attempt });
    this.retry = retry;

    // Why the last run ended without an answer.
    const failure = live?.runFailure
      ? {
          taskId: live.runFailure.taskId,
          kind: live.runFailure.reason,
          message: live.runFailure.detail ?? "",
        }
      : undefined;
    if (failure && !this.failure)
      events.push({ type: "task_failed", ...failure });
    this.failure = failure;

    // The agent, the usage and the inbox of the conversation.
    const agent = docOf<AgentState>(view, DOC_AGENT);
    const agentJson = JSON.stringify(agent ?? {});
    if (agentJson !== this.agent) {
      this.agent = agentJson;
      events.push({ type: "agent_changed", agent: wireAgent(agent ?? {}) });
    }
    const usage = docOf<UsageState>(view, DOC_USAGE);
    const usageJson = JSON.stringify(usage ?? {});
    if (usageJson !== this.usage) {
      this.usage = usageJson;
      events.push({ type: "usage_changed", usage: wireUsageState(usage) });
    }
    const inbox = docOf<InboxState>(view, DOC_INBOX);
    const inboxJson = JSON.stringify(inbox ?? {});
    if (inboxJson !== this.inbox) {
      this.inbox = inboxJson;
      events.push({
        type: "inbox_update",
        items: wireQueued(inbox?.items ?? []),
      });
    }

    return events;
  }

  /** Remember the first revision, so the diff starts from it. */
  private seed(view: ConversationView): void {
    const live = docOf<LiveState>(view, DOC_LIVE);
    for (const entry of view.entries) this.entryIds.add(entry.id);
    this.run = live?.run ? { inputs: live.run.inputs } : undefined;
    this.tools = new Map(
      (live?.tools ?? []).map((slot) => [slot.callId, wireTool(slot)]),
    );
    for (const [callId, slot] of this.tools)
      this.outputs.set(callId, slot.output ?? "");
    this.message = live?.generation?.message
      ? wireMessage(live.generation.message)
      : undefined;
    this.attempt = live?.generation?.attempt ?? 0;
    this.endedEntry = newestAssistant(view)?.id ?? 0;
    this.compactions = new Map<number, CompactionStatus>(
      (live?.compactions ?? []).map(
        (status) => [status.taskId, status] as const,
      ),
    );
    this.retry = live?.generation?.retry
      ? { at: live.generation.retry.at, error: live.generation.retry.error }
      : undefined;
    this.failure = live?.runFailure
      ? {
          taskId: live.runFailure.taskId,
          kind: live.runFailure.reason,
          message: live.runFailure.detail ?? "",
        }
      : undefined;
    this.agent = JSON.stringify(docOf<AgentState>(view, DOC_AGENT) ?? {});
    this.usage = JSON.stringify(docOf<UsageState>(view, DOC_USAGE) ?? {});
    this.inbox = JSON.stringify(docOf<InboxState>(view, DOC_INBOX) ?? {});
  }
}

export async function agentStream(
  store: Store,
  target: { row: SessionRow; h: Harness; c: Conversation },
  req: Request,
  res: Response,
) {
  const { row, h, c } = target;
  const docs = parseDocs(req.query.docs, AGENT_DOC_KINDS);
  const events = new AgentEvents();
  let latest: ConversationView | undefined;
  let pending: WireAgentEvent[] = [];
  let seeded = false;

  // Every revision is diffed as it arrives; the frames go out in one batch per flush.
  const flush = coalesce(async () => {
    if (!seeded || !pending.length) return;
    if (sse.closed) return;
    const batch = pending;
    pending = [];
    sse.send({ type: "batch", events: batch });
    if (batch.some((e) => e.type === "inbox_update"))
      sse.send({ type: "inbox", items: await store.inbox(h, c) });
  }, 50);

  const observation = await h.observeConversation(
    c.id,
    {
      advance(call) {
        if (call.kind !== "value") return;
        latest = call.value;
        if (!seeded) return;
        pending.push(...events.diff(call.value));
        flush();
      },
      end() {},
    },
    ctx,
  );
  const sse = openSse(res, {
    kind: "agent",
    sessionId: row.id,
    agentId: c.id as number,
  });
  const inbox = await store.inbox(h, c);
  const initial = observation.value;
  latest = initial;
  sse.send({ type: "snapshot", snapshot: events.snapshot(initial), inbox });
  seeded = true;
  // A revision that arrived while the snapshot was sent still has to be reported.
  if (latest !== initial) pending.push(...events.diff(latest));
  await flush.now();

  const pushDocs = coalesce(async () => {
    for (const kind of docs)
      sse.sendIfChanged(`doc:${kind}`, {
        type: "doc",
        kind,
        value: await store.agentDoc(h, c, kind),
      });
  }, 150);
  await pushDocs.now();
  const docCommits = docs.length
    ? h.observeCommits({ advance: () => pushDocs(), end: () => {} })
    : undefined;
  sse.onClose(() => {
    docCommits?.detach();
    pushDocs.cancel();
    flush.cancel();
    observation.detach();
  });
}
