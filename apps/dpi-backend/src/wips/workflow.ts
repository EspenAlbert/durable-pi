// The WIPS agent workflow: one durable task per WIPS session. Its phases are the steps of one turn,
// and it parks on a signal between turns, so a parked workflow holds no process.
//
//   await_wake  parks on `wips.wake` key `turn-N`, the turn WIPS reserved for this session
//   plan        reads the turn plan from WIPS
//   agent       submits the plan's prompt to the workflow's own conversation and parks on the
//               submission's `SubmissionSettled` signal
//   report      sends the turn's outcome back to WIPS and waits for the next turn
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

/** The plan WIPS returns for a turn. */
export type TurnPlan = {
  action: "turn" | "skip" | "stop";
  prompt: string;
  files: { path: string; content: string }[];
};

/** The outcome the workflow sends back after a turn. */
export type TurnReport = {
  turn: number;
  status: "answered" | "unanswered" | "skipped" | "stopped" | "aborted";
  answer?: string;
  /** The transcript entry that answered the turn, so WIPS can link the turn to the conversation. */
  answerEntry?: number;
  summary: string;
};

/** The WIPS routes the workflow calls: a turn plan in, a report out. */
export class WipsClient {
  constructor(
    readonly base: string,
    readonly session: string,
  ) {}

  private url(path: string) {
    return `${this.base.replace(/\/+$/, "")}/sessions/${this.session}${path}`;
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

/** What the workflow needs to reach its WIPS session. */
export type WorkflowInput = { wipsUrl: string; session: string };

type Checkpoint =
  | { phase: "await_wake"; turn: number }
  | { phase: "plan"; turn: number }
  | { phase: "agent"; turn: number; prompt: string }
  | { phase: "report"; turn: number };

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
  version: 1,
  initial: () => ({ phase: "await_wake", turn: 1 }),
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
          checkpoint: { phase: "agent", turn, prompt: plan.prompt },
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
          checkpoint: { phase: "report", turn },
        }),
        ctx,
      );
    },

    // Send the outcome back and wait for the next turn.
    report: async (task, runtime, ctx) => {
      const { turn } = task.state.checkpoint;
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
      await new WipsClient(task.input.wipsUrl, task.input.session).report(
        turn,
        {
          turn,
          status: answered ? "answered" : "unanswered",
          answer,
          answerEntry: answered ? record.answer : undefined,
          summary: answered
            ? `Turn ${turn} answered.`
            : `Turn ${turn} did not answer.`,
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
