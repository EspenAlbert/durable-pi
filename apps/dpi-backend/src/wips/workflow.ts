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
//   checks        for a plan with a PR clone: re-runs setup when a setup path changed since the last
//                 successful setup (retried, and a final failure skips the checks), runs each planned
//                 check unless its scope hash is green, and records the resolved binary versions. One
//                 unit per run of the phase, so a restart repeats at most one check
//   report        sends the turn's outcome back to WIPS and waits for the next turn
//
// The turn number is part of the signal key, so a wake for a turn that is already reserved is a
// duplicate and a wake that arrives early waits for the next `await_wake` instead of being lost.
import {
  configure,
  defineExtension,
  defineTask,
  SubmissionSettled,
  UsageDoc,
  type ConversationId,
  type Extension,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { join } from "node:path";
import { messageText } from "../../../dpi-sdk/src/transcript.js";
import {
  WipsClient,
  type CheckResult,
  type CommandResult,
  type SetupResult,
  type RepoPlan,
  type RepoResult,
  type TurnPlan,
  type TurnReport,
} from "./contract.js";
import {
  currentBinaries,
  listTree,
  logName,
  recordSetup,
  runMiseTask,
  runSetup,
  scopeHash,
  setupBase,
  setupNeeded,
} from "./repo-checks.js";
import { Wake } from "./signals.js";
import { snapshotUsage, usageDelta, type TurnUsage, type UsageSnapshot } from "./usage.js";
import { type ToolPolicy, writeToolPolicy } from "./turn-hooks.js";
import {
  isGitRepo,
  gitHead,
  materializeTurn,
  readTurnEvents,
  runPrek,
  type HookRun,
} from "./workspace.js";

/** What the workflow needs to reach its WIPS session and its workspace. */
export type WorkflowInput = {
  wipsUrl: string;
  session: string;
  /** The session's cwd, set by `startWipsJob`. WIPS never sends a path. Undefined only in v1 records. */
  workspaceDir?: string;
  /**
   * The turn the workflow starts on, set by `startWipsJob` when WIPS recreates the job: the
   * ledger's next turn, so the recreated job's counter matches the wake signals it will get.
   * Default 1 for a fresh session.
   */
  startTurn?: number;
};

/** The model a plan asks for, in the contract's wire shape. */
type TurnModel = NonNullable<TurnPlan["model"]>;
/** The thinking level a plan asks for. */
type TurnThinking = NonNullable<TurnPlan["thinking_level"]>;

/** The model and thinking level the agent step ran with, and what it spent. */
type AgentRun = {
  model?: TurnModel;
  thinkingLevel?: TurnThinking;
  usage?: TurnUsage;
};

/** The thinking levels the WIPS contract knows; a level outside it is not reported. */
const WIPS_THINKING: readonly TurnThinking[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** What `collect` decided, stored so `report` only posts it. */
type Collected = AgentRun & {
  status: "answered" | "unanswered" | "uncommitted";
  answer?: string;
  answerEntry?: number;
  hooks?: HookRun;
  events: unknown;
  commit?: string;
  summary: string;
  repo?: RepoResult;
};

/** What the `checks` phase has done so far. `setup` is undefined until decided, null when not needed. */
type RepoProgress = {
  head: string;
  /** Run checks: the turn was answered and moved the clone's HEAD. */
  run: boolean;
  hashes: Record<string, string>;
  setup?: SetupResult | null;
  services?: CommandResult;
  checks: CheckResult[];
};

/** The PR clone context a turn carries from `plan` to `checks`. Absent for sessions without a clone. */
type RepoContext = { repo?: RepoPlan; cloneInbound?: string };

type Checkpoint =
  | { phase: "await_wake"; turn: number }
  | { phase: "plan"; turn: number }
  | ({
      phase: "materialize";
      turn: number;
      prompt: string;
      files: { path: string; content: string }[];
      /** Absent in checkpoints from before the policy: `any`. */
      toolPolicy?: ToolPolicy;
      /** The model and thinking level to switch to; absent keeps the conversation's own. */
      model?: TurnModel;
      thinkingLevel?: TurnThinking;
    } & RepoContext)
  | ({
      phase: "agent";
      turn: number;
      prompt: string;
      inbound?: string;
      /** The usage ledger before the submit; absent in checkpoints from before the usage report. */
      usageBefore?: UsageSnapshot;
    } & RepoContext)
  | ({ phase: "collect"; turn: number; inbound?: string; usageBefore?: UsageSnapshot } & RepoContext)
  | ({ phase: "checks"; turn: number; inbound?: string; collected: Collected; progress?: RepoProgress } & RepoContext)
  | { phase: "report"; turn: number; inbound?: string; collected: Collected };

type WorkflowResult = { turns: number; lastTurn: number };

/** The key of the wake signal for a turn, and of the settlement signal for its submission. */
export const wakeKey = (turn: number) => `turn-${turn}`;
export const settledKey = (turn: number) => `settled-${turn}`;

/**
 * The transcript entry kind that shows one step of the workflow. The entry carries no model
 * messages, so it is display only: the agent never sees it, and a client renders it as an event
 * line in the conversation (the hub's transcript, for one).
 */
const STEP = "wips.step";

/** Append one step line to the workflow's conversation, so the steps show while the turn runs. */
async function step(tx: Tx, conversationId: ConversationId, text: string): Promise<void> {
  await tx.appendEntry(conversationId, { kind: STEP, data: { text } });
}

/** Whether the device prices a model: false when pi-ai has no price for it, undefined when it is unknown. */
const priceLookup = (models: Models) => (provider: string, modelId: string) => {
  const model = models.getModel(provider, modelId);
  return model ? model.cost.input > 0 || model.cost.output > 0 : undefined;
};

/** The conversation's usage ledger, as plain counters. */
async function readUsage(tx: Tx, conversationId: ConversationId): Promise<UsageSnapshot> {
  return snapshotUsage(JSON.parse(JSON.stringify(await tx.doc(UsageDoc, conversationId))));
}

/** A short commit sha, or the empty string. */
const shortSha = (sha: string | undefined) => (sha ? sha.slice(0, 7) : "");

export const AgentWorkflow = defineTask<
  WorkflowInput,
  Checkpoint,
  WorkflowResult,
  object
>({
  name: "wips.agent-workflow",
  version: 2,
  initial: (input: WorkflowInput) => ({ phase: "await_wake", turn: input.startTurn ?? 1 }),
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
        async (tx) => {
          await step(tx, runtime.conversationId, `Turn ${turn}: waiting for WIPS to reserve the turn.`);
          return {
            status: "sleeping",
            signals: [Wake.key(wakeKey(turn))],
            checkpoint: { phase: "plan", turn },
          };
        },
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
          async (tx) => {
            await step(tx, runtime.conversationId, `Turn ${turn}: the plan says stop.`);
            return {
              status: "terminal",
              outcome: {
                status: "completed",
                result: { turns: turn - 1, lastTurn: turn },
              },
            };
          },
          ctx,
        );
        return;
      }
      if (plan.action === "skip") {
        await runtime.commit(
          async (tx) => {
            await step(tx, runtime.conversationId, `Turn ${turn}: the plan says skip.`);
            return {
              status: "running",
              checkpoint: { phase: "await_wake", turn: turn + 1 },
            };
          },
          ctx,
        );
        return;
      }
      await runtime.commit(
        async (tx) => {
          const paths = plan.files.map((f) => f.path).join(", ");
          await step(
            tx,
            runtime.conversationId,
            `Turn ${turn}: the plan writes ${plan.files.length} file(s)${paths ? `: ${paths}` : ""}.`,
          );
          return {
            status: "running",
            checkpoint: {
              phase: "materialize",
              turn,
              prompt: plan.prompt,
              files: plan.files,
              repo: plan.repo ?? undefined,
              toolPolicy: plan.tool_policy ?? "any",
              model: plan.model ?? undefined,
              thinkingLevel: plan.thinking_level ?? undefined,
            },
          };
        },
        ctx,
      );
    },

    // Write the plan's files into the workspace and commit them as the turn's inbound base.
    materialize: async (task, runtime, ctx) => {
      const { turn, prompt, files, repo, toolPolicy, model, thinkingLevel } = task.state.checkpoint;
      let inbound: string | undefined;
      let cloneInbound: string | undefined;
      if (task.input.workspaceDir) {
        const result = await materializeTurn(task.input.workspaceDir, turn, files);
        // Every turn writes its policy, so a review turn's `review` never leaks into a later turn.
        await writeToolPolicy(task.input.workspaceDir, toolPolicy ?? "any");
        inbound = result.inbound;
        // The clone's HEAD before the agent runs: checks run only when the turn moved it.
        if (repo) cloneInbound = await gitHead(join(task.input.workspaceDir, repo.clone));
        // The spawner's prepare installed dependencies at the clone's first HEAD: the first base for setup.
        if (cloneInbound && !(await setupBase(task.input.workspaceDir)))
          await recordSetup(task.input.workspaceDir, cloneInbound);
      }
      // The plan's model and thinking level apply from this turn on: the conversation keeps them for
      // later turns until a plan asks for others. A model the device does not serve is not applied.
      const current = await runtime.agent(ctx);
      const wanted = model ? runtime.models.getModel(model.provider, model.model_id) : undefined;
      const change = {
        ...(wanted &&
        (current.model?.provider !== wanted.provider || current.model?.modelId !== wanted.id)
          ? { model: { provider: wanted.provider, modelId: wanted.id } }
          : {}),
        ...(thinkingLevel && thinkingLevel !== current.thinkingLevel ? { thinkingLevel } : {}),
      };
      await runtime.commit(
        async (tx) => {
          // Rerunning the phase applies the same change again, which changes nothing.
          if (change.model || change.thinkingLevel) await configure(tx, runtime.conversationId, change);
          // The ledger before the submit: the turn's usage is what it grows by until the settlement.
          const usageBefore = await readUsage(tx, runtime.conversationId);
          const wrote = `Turn ${turn}: wrote ${files.length} file(s) under turns/${turn}/in/`;
          await step(
            tx,
            runtime.conversationId,
            inbound ? `${wrote} and committed ${shortSha(inbound)}.` : `${wrote}.`,
          );
          if (model && !wanted)
            await step(
              tx,
              runtime.conversationId,
              `Turn ${turn}: model ${model.provider}/${model.model_id} is not served here; keeping ${current.model?.provider}/${current.model?.modelId}.`,
            );
          if (change.model || change.thinkingLevel) {
            const parts = [
              change.model ? `model ${change.model.provider}/${change.model.modelId}` : "",
              change.thinkingLevel ? `thinking ${change.thinkingLevel}` : "",
            ].filter(Boolean);
            await step(tx, runtime.conversationId, `Turn ${turn}: switched to ${parts.join(", ")}.`);
          }
          return {
            status: "running",
            checkpoint: { phase: "agent", turn, prompt, inbound, repo, cloneInbound, usageBefore },
          };
        },
        ctx,
      );
    },

    // Run the turn's prompt in the workflow's own conversation, then park until it is answered.
    agent: async (task, runtime, ctx) => {
      const { turn, prompt, repo, cloneInbound, usageBefore } = task.state.checkpoint;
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
        async (tx) => {
          await step(tx, runtime.conversationId, `Turn ${turn}: the agent is answering.`);
          return {
            status: "sleeping",
            signals: [SubmissionSettled.key(settledKey(turn))],
            checkpoint: {
              phase: "collect",
              turn,
              inbound: task.state.checkpoint.inbound,
              repo,
              cloneInbound,
              usageBefore,
            },
          };
        },
        ctx,
      );
    },

    // After the settlement: decide the turn's status, re-run the workspace hooks, read the events.
    collect: async (task, runtime, ctx) => {
      const { turn, inbound, repo, cloneInbound, usageBefore } = task.state.checkpoint;
      const workspaceDir = task.input.workspaceDir;
      // The agent the step ran with: the materialize phase applied the plan's model before the submit.
      const agent = await runtime.agent(ctx);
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
        async (tx) => {
          const parts = [summary];
          if (head) parts.push(`Head is ${shortSha(head)}.`);
          if (hooks && !hooks.ok) parts.push("The workspace hooks failed.");
          await step(tx, runtime.conversationId, parts.join(" "));
          // Old checkpoints have no baseline: their usage is unknown rather than the whole ledger.
          const usage = usageBefore
            ? usageDelta(usageBefore, await readUsage(tx, runtime.conversationId), priceLookup(runtime.models))
            : undefined;
          const collected: Collected = {
            model: agent.model ? { provider: agent.model.provider, model_id: agent.model.modelId } : undefined,
            thinkingLevel: WIPS_THINKING.find((level) => level === agent.thinkingLevel),
            usage,
            status,
            answer: answered ? answer : undefined,
            answerEntry: answered ? record!.answer : undefined,
            hooks,
            events,
            commit: head,
            summary,
          };
          return {
            status: "running",
            checkpoint:
              repo && workspaceDir
                ? { phase: "checks", turn, inbound, collected, repo, cloneInbound }
                : { phase: "report", turn, inbound, collected },
          };
        },
        ctx,
      );
    },

    // The PR clone: one unit of work per run, checkpointed, then the result goes into the report.
    checks: async (task, runtime, ctx) => {
      const { turn, inbound, collected, repo, cloneInbound, progress } = task.state.checkpoint;
      const workspaceDir = task.input.workspaceDir!;
      const cloneDir = join(workspaceDir, repo!.clone);
      const next = (p: RepoProgress | undefined, text: string, done?: RepoResult) =>
        runtime.commit(
          async (tx) => {
            if (text) await step(tx, runtime.conversationId, text);
            return {
              status: "running",
              checkpoint: done || !p
                ? { phase: "report", turn, inbound, collected: { ...collected, repo: done } }
                : { phase: "checks", turn, inbound, collected, repo, cloneInbound, progress: p },
            };
          },
          ctx,
        );

      if (!progress) {
        const head = (await isGitRepo(cloneDir)) ? await gitHead(cloneDir) : undefined;
        if (!head) {
          await next(undefined, `Turn ${turn}: no clone at ${repo!.clone}/, so no checks.`);
          return;
        }
        const run = collected.status === "answered" && head !== cloneInbound;
        const hashes: Record<string, string> = {};
        if (run) {
          // One tree listing per turn, shared by every check.
          const entries = await listTree(cloneDir);
          for (const check of repo!.checks) hashes[check.id] = scopeHash(entries, check);
        }
        const text = run
          ? `Turn ${turn}: the clone moved to ${shortSha(head)}; ${repo!.checks.length} check(s) planned.`
          : `Turn ${turn}: the clone did not move; no checks.`;
        await next({ head, run, hashes, checks: [] }, text);
        return;
      }

      if (progress.setup === undefined) {
        let setup: SetupResult | null = null;
        // Diff from the last successful setup, not from this turn's start, so a failed setup runs again
        // next turn even when that turn does not touch the lockfile.
        const base = (await setupBase(workspaceDir)) ?? cloneInbound;
        if (progress.run && repo!.setup && base && (await setupNeeded(cloneDir, base, progress.head, repo!.setup.paths))) {
          setup = await runSetup({
            workspaceDir,
            task: repo!.setup.task,
            timeoutS: repo!.setup.timeout_s,
            log: logName(turn, "setup"),
          });
          if (setup.status === "passed") await recordSetup(workspaceDir, progress.head);
        }
        let text = "";
        if (setup?.status === "passed") text = `Turn ${turn}: setup passed in ${setup.duration_s}s.`;
        else if (setup)
          text = `Turn ${turn}: setup ${setup.status} after ${setup.attempts} attempt(s); the checks do not run.`;
        await next({ ...progress, setup }, text);
        return;
      }

      // A failed setup leaves stale dependencies: checks could pass on them, so none run.
      const setupFailed = progress.setup !== null && progress.setup.status !== "passed";
      const pending = progress.run && !setupFailed ? repo!.checks[progress.checks.length] : undefined;
      if (pending) {
        const hash = progress.hashes[pending.id];
        let services = progress.services;
        let result: CheckResult;
        if (pending.green.includes(hash)) {
          result = { id: pending.id, scope_hash: hash, status: "skipped", duration_s: 0, log: "", tail: "" };
        } else {
          // Services are safe to repeat, but once per turn is enough.
          if (pending.needs_services && !services)
            services = await runMiseTask({
              workspaceDir,
              task: "wips:services",
              timeoutS: pending.timeout_s,
              log: logName(turn, "services"),
            });
          const ran = await runMiseTask({
            workspaceDir,
            task: pending.task,
            timeoutS: pending.timeout_s,
            log: logName(turn, pending.id),
          });
          result = { id: pending.id, scope_hash: hash, ...ran };
        }
        const text =
          result.status === "skipped"
            ? `Turn ${turn}: check ${pending.id} is green at this code; skipped.`
            : `Turn ${turn}: check ${pending.id} ${result.status} in ${result.duration_s}s.`;
        await next({ ...progress, services, checks: [...progress.checks, result] }, text);
        return;
      }

      const binaries = await currentBinaries(cloneDir);
      await next(progress, "", {
        head: progress.head,
        setup: progress.setup,
        checks: progress.checks,
        binaries,
      });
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
          // Node passes out/events/turn-N.json through unparsed; WIPS validates it.
          events: collected.events as TurnReport["events"],
          hooks: collected.hooks,
          commit: collected.commit,
          inbound,
          repo: collected.repo,
          model: collected.model,
          thinking_level: collected.thinkingLevel,
          usage: collected.usage,
        },
      );
      await runtime.commit(
        async (tx) => {
          await step(tx, runtime.conversationId, `Turn ${turn}: reported to WIPS: ${collected.status}.`);
          return {
            status: "running",
            checkpoint: { phase: "await_wake", turn: turn + 1 },
          };
        },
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
