// The WIPS agent workflow: one durable task per WIPS session. Its phases are the steps of one turn,
// and it parks on a signal between turns, so a parked workflow holds no process.
//
//   await_wake    parks on `wips.wake` key `turn-N`, the turn WIPS reserved for this session
//   plan          reads the turn plan from WIPS
//   materialize   writes the plan's files under turns/{N}/in/ and commits `turn N: inbound`
//   agent         submits the plan's prompt to the workflow's own conversation and parks on the
//                 submission's `SubmissionSettled` signal
//   collect       re-runs the workspace hooks from the inbound commit, reads out/events/turn-{N}.json
//                 and decides the turn's status
//   report        sends the turn's outcome back to WIPS and waits for the next turn
//
// The turn number is part of the signal key, so a wake for a turn that is already reserved is a
// duplicate and a wake that arrives early waits for the next `await_wake` instead of being lost.
import {
  defineExtension,
  defineTask,
  SubmissionSettled,
  type Extension,
} from "@earendil-works/pi-durable";
import { messageText } from "../../../dpi-sdk/src/transcript.js";
import { Wake } from "./signals.js";
import {
  isGitRepo,
  gitHead,
  materializeTurn,
  readTurnEvents,
  runPrek,
  type HookRun,
} from "./workspace.js";

/** The plan WIPS returns for a turn. */
export type TurnPlan = {
  action: "turn" | "skip" | "stop";
  prompt: string;
  /** Files to write under `turns/{N}/in/`, path relative to that directory. */
  files: { path: string; content: string }[];
};

/** The outcome the workflow sends back after a turn. */
export type TurnReport = {
  turn: number;
  status: "answered" | "unanswered" | "uncommitted" | "skipped" | "stopped" | "aborted";
  answer?: string;
  /** The transcript entry that answered the turn, so WIPS can link the turn to the conversation. */
  answerEntry?: number;
  summary: string;
  /** The `out/events/turn-{N}.json` the workspace hooks wrote, passed through unparsed; null when absent. */
  events?: unknown;
  /** The `prek run --from-ref <inbound> --to-ref HEAD` result, skipped outside a git workspace. */
  hooks?: HookRun;
  /** The workspace HEAD sha at collect time. */
  commit?: string;
  /** The inbound commit `materialize` recorded, the base of the turn's diff. */
  inbound?: string;
};

/** The WIPS routes the workflow calls: a turn plan in, a report out. */
export class WipsClient {
  constructor(
    readonly base: string,
    readonly session: string,
  ) {}

  private url(path: string) {
    // WIPS session ids contain `:` and may contain other URL-hostile characters.
    return `${this.base.replace(/\/+$/, "")}/sessions/${encodeURIComponent(this.session)}${path}`;
  }

  /** The plan for a turn: what to do, the prompt to run, and the files to write. */
  async plan(turn: number): Promise<TurnPlan> {
    const response = await fetch(this.url(`/turns/${turn}`));
    if (!response.ok)
      throw Error(
        `WIPS turn plan ${turn}: ${response.status} ${await response.text()}`,
      );
    return (await response.json()) as TurnPlan;
  }

  /** The outcome of a turn. */
  async report(turn: number, report: TurnReport): Promise<void> {
    const response = await fetch(this.url(`/turns/${turn}/report`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
    });
    if (!response.ok)
      throw Error(
        `WIPS report ${turn}: ${response.status} ${await response.text()}`,
      );
  }
}

/** What the workflow needs to reach its WIPS session and its workspace. */
export type WorkflowInput = {
  wipsUrl: string;
  session: string;
  /** The session's cwd, set by `startWipsJob`. WIPS never sends a path. Undefined only in v1 records. */
  workspaceDir?: string;
};

/** What `collect` decided, stored so `report` only posts it. */
type Collected = {
  status: "answered" | "unanswered" | "uncommitted";
  answer?: string;
  answerEntry?: number;
  hooks?: HookRun;
  events: unknown;
  commit?: string;
  summary: string;
};

type Checkpoint =
  | { phase: "await_wake"; turn: number }
  | { phase: "plan"; turn: number }
  | { phase: "materialize"; turn: number; prompt: string; files: { path: string; content: string }[] }
  | { phase: "agent"; turn: number; prompt: string; inbound?: string }
  | { phase: "collect"; turn: number; inbound?: string }
  | { phase: "report"; turn: number; inbound?: string; collected: Collected };

type WorkflowResult = { turns: number; lastTurn: number };

/** The key of the wake signal for a turn, and of the settlement signal for its submission. */
export const wakeKey = (turn: number) => `turn-${turn}`;
export const settledKey = (turn: number) => `settled-${turn}`;

export const AgentWorkflow = defineTask<
  WorkflowInput,
  Checkpoint,
  WorkflowResult,
  object
>({
  name: "wips.agent-workflow",
  version: 2,
  initial: () => ({ phase: "await_wake", turn: 1 }),
  // v1 records have no `workspaceDir` in their input and older checkpoints: a v1 `agent` record had not
  // yet submitted, a v1 `report` record had submitted and parked on its settlement, which v2 recomputes
  // in `collect` first. Their workspace is undefined, so materialize and collect treat the turn as
  // workspace-less (no git, no events), like a plain directory.
  migrate: (input, checkpoint) => {
    const c = checkpoint as { phase: string; turn: number; prompt?: string };
    if (c.phase === "report")
      return {
        input: input as WorkflowInput,
        checkpoint: { phase: "collect", turn: c.turn, inbound: undefined },
      };
    if (c.phase === "agent")
      return {
        input: input as WorkflowInput,
        checkpoint: { phase: "agent", turn: c.turn, prompt: c.prompt ?? "", inbound: undefined },
      };
    return { input: input as WorkflowInput, checkpoint: checkpoint as Checkpoint };
  },
  phases: {
    // Park until WIPS reserves a turn. A wake that arrived earlier is kept, so this wakes at once.
    await_wake: async (task, runtime, ctx) => {
      const { turn } = task.state.checkpoint;
      await runtime.commit(
        () => ({
          status: "sleeping",
          signals: [Wake.key(wakeKey(turn))],
          checkpoint: { phase: "plan", turn },
        }),
        ctx,
      );
    },

    // Ask WIPS what to do with this turn.
    plan: async (task, runtime, ctx) => {
      const { turn } = task.state.checkpoint;
      const plan = await new WipsClient(
        task.input.wipsUrl,
        task.input.session,
      ).plan(turn);
      if (plan.action === "stop") {
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: { turns: turn - 1, lastTurn: turn },
            },
          }),
          ctx,
        );
        return;
      }
      if (plan.action === "skip") {
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: { phase: "await_wake", turn: turn + 1 },
          }),
          ctx,
        );
        return;
      }
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: { phase: "materialize", turn, prompt: plan.prompt, files: plan.files },
        }),
        ctx,
      );
    },

    // Write the plan's files into the workspace and commit them as the turn's inbound base.
    materialize: async (task, runtime, ctx) => {
      const { turn, prompt, files } = task.state.checkpoint;
      let inbound: string | undefined;
      if (task.input.workspaceDir) {
        const result = await materializeTurn(task.input.workspaceDir, turn, files);
        inbound = result.inbound;
      }
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: { phase: "agent", turn, prompt, inbound },
        }),
        ctx,
      );
    },

    // Run the turn's prompt in the workflow's own conversation, then park until it is answered.
    agent: async (task, runtime, ctx) => {
      const { turn, prompt } = task.state.checkpoint;
      const handle = await runtime.conversation(runtime.conversationId, ctx);
      if (!handle)
        throw Error(
          `The workflow's conversation ${runtime.conversationId} is gone`,
        );
      // The request id makes a rerun of this phase submit once, not twice.
      await handle.submit(
        {
          type: "input",
          content: prompt,
          requestId: wakeKey(turn),
          notify: { taskId: runtime.taskId, key: settledKey(turn) },
        },
        ctx,
      );
      await runtime.commit(
        () => ({
          status: "sleeping",
          signals: [SubmissionSettled.key(settledKey(turn))],
          checkpoint: { phase: "collect", turn, inbound: task.state.checkpoint.inbound },
        }),
        ctx,
      );
    },

    // After the settlement: decide the turn's status, re-run the workspace hooks, read the events.
    collect: async (task, runtime, ctx) => {
      const { turn, inbound } = task.state.checkpoint;
      const workspaceDir = task.input.workspaceDir;
      const settled = await runtime.readSignal(
        SubmissionSettled,
        settledKey(turn),
        ctx,
      );
      const record = settled?.kind === "value" ? settled.value : undefined;
      const answered = record?.status === "done" && record.type === "input";
      const entry = answered
        ? await runtime.entry(record.answer, ctx)
        : undefined;
      const answer = entry
        ? (entry.model ?? []).map(messageText).join("").trim()
        : undefined;

      const git = workspaceDir ? await isGitRepo(workspaceDir) : false;
      const head = git ? await gitHead(workspaceDir!) : undefined;
      let status: Collected["status"];
      let hooks: HookRun | undefined;
      let events: unknown = null;
      let why = "";
      if (!answered) {
        status = "unanswered";
        why = "the turn was not answered";
      } else if (git && head === inbound) {
        // The `wips-turn` onYield hook nudged twice and the agent still did not commit.
        status = "uncommitted";
        why = "the agent did not commit the workspace";
      } else if (!git) {
        // A workspace that is no git repo (spike tests): no hooks, no events, the settlement decides.
        status = "answered";
      } else {
        status = "answered";
        hooks = await runPrek(workspaceDir!, inbound!, head!);
        const read = await readTurnEvents(workspaceDir!, turn);
        events = read.events;
        if (read.why) why = read.why;
        if (!hooks.ok) why = `prek failed: ${why || "see the hooks output"}`.trim();
      }

      const summary = [
        status === "answered"
          ? `Turn ${turn} answered.`
          : status === "uncommitted"
            ? `Turn ${turn} answered but was not committed.`
            : `Turn ${turn} did not answer.`,
        why,
      ]
        .filter(Boolean)
        .join(" ");
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: {
            phase: "report",
            turn,
            inbound,
            collected: {
              status,
              answer: answered ? answer : undefined,
              answerEntry: answered ? record!.answer : undefined,
              hooks,
              events,
              commit: head,
              summary,
            },
          },
        }),
        ctx,
      );
    },

    // Send the outcome back and wait for the next turn.
    report: async (task, runtime, ctx) => {
      const { turn, inbound, collected } = task.state.checkpoint;
      await new WipsClient(task.input.wipsUrl, task.input.session).report(
        turn,
        {
          turn,
          status: collected.status,
          answer: collected.answer,
          answerEntry: collected.answerEntry,
          summary: collected.summary,
          events: collected.events,
          hooks: collected.hooks,
          commit: collected.commit,
          inbound,
        },
      );
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: { phase: "await_wake", turn: turn + 1 },
        }),
        ctx,
      );
    },
  },

  // Terminating the workflow tells WIPS, then ends the task. A WIPS that is down must not keep it alive.
  abort: async (task, runtime, ctx) => {
    const turn = task.state.checkpoint.turn;
    await new WipsClient(task.input.wipsUrl, task.input.session)
      .report(turn, {
        turn,
        status: "aborted",
        summary: `Turn ${turn} aborted.`,
      })
      .catch(() => {});
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      ctx,
    );
  },
});

/** The extension that brings the workflow task to a registry. */
export function createWipsExtension(): Extension {
  return defineExtension({ name: "wips", tasks: [AgentWorkflow] });
}
