// The signals spike (goal 02, task t21-05): a durable WIPS workflow in a pi-durable fork.
// Every claim the spike makes is checked here, against a real backend and a stub WIPS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { DpiClient } from "../../dpi-sdk/src/client.js";
import type { WireEntry } from "../../dpi-sdk/src/api.js";
import type { TurnPlan, TurnReport } from "../src/wips/workflow.js";
import {
  bootServer,
  delay,
  faux,
  newToken,
  tempStore,
  until,
} from "./helpers.js";

// ---------------------------------------------------------------- the stub WIPS

/** A WIPS that serves one turn plan per turn and records the reports it gets. */
class StubWips {
  readonly plans = new Map<number, TurnPlan>();
  readonly reports: TurnReport[] = [];
  /** The turns whose plan was asked for, in order. */
  readonly asked: number[] = [];
  /** When set, a report waits for the hold to be released before it answers. */
  hold = false;
  private server?: Server;
  base = "";

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "127.0.0.1", resolve),
    );
    const address = this.server!.address() as { port: number };
    this.base = `http://127.0.0.1:${address.port}/wf`;
    return this.base;
  }

  async stop() {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const match = url.pathname.match(
      /^\/wf\/sessions\/([^/]+)\/turns\/(\d+)(\/report)?$/,
    );
    if (!match) {
      res.statusCode = 404;
      res.end("no such route");
      return;
    }
    const turn = Number(match[2]);
    if (match[3]) {
      const body = await readBody(req);
      this.reports.push(JSON.parse(body) as TurnReport);
      while (this.hold) await delay(50);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    this.asked.push(turn);
    const plan = this.plans.get(turn) ?? {
      action: "turn" as const,
      prompt: `turn ${turn} please`,
      files: [],
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(plan));
  }

  /** The report of a turn, when it arrived. */
  reportOf(turn: number) {
    return this.reports.find((r) => r.turn === turn);
  }
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });

// ---------------------------------------------------------------- the inspection

type TaskState = {
  status: string;
  checkpoint?: { phase: string; turn: number };
  signals?: { signal: string; key: string }[];
  wake?: { reason: string; signal?: string; key?: string };
};

type Inspection = {
  tasks: {
    record: {
      id: number;
      kind: string;
      conversationId: number;
      state: TaskState;
    };
  }[];
};

/**
 * Where the workflow is. The durable checkpoint names the phase the task runs next, so a parked
 * task with the checkpoint `plan` is the workflow waiting in `await_wake`, and one with the
 * checkpoint `report` is the workflow waiting in `agent`.
 */
type Where = {
  status: string;
  next?: string;
  turn?: number;
  signals?: { signal: string; key: string }[];
};

async function where(
  client: DpiClient,
  session: string,
  taskId: number,
): Promise<Where> {
  const inspection = (await client.session(session).inspect()) as Inspection;
  const task = inspection.tasks.find((t) => t.record.id === taskId);
  assert.ok(task, `task ${taskId} is not in the inspection`);
  const state = task.record.state;
  return {
    status: state.status,
    next: state.checkpoint?.phase,
    turn: state.checkpoint?.turn,
    signals: state.signals,
  };
}

/** The workflow waits in `await_wake`: parked, the next phase is `plan`. */
const parkedInAwaitWake = (w: Where) =>
  w.status === "sleeping" && w.next === "plan";

/** The workflow waits in `agent`: parked on the settlement, the next phase is `report`. */
const parkedInAgent = (w: Where) =>
  w.status === "sleeping" && w.next === "report";

/** The workflow is in `report`: running, the next phase is `report`. */
const runningInReport = (w: Where) =>
  w.status === "running" && w.next === "report";

/** The user entries of a conversation, as their text. */
async function userTexts(main: {
  entries: (o: { scope?: "active" | "all" }) => Promise<{ items: WireEntry[] }>;
}) {
  const page = await main.entries({ scope: "all" });
  return page.items
    .filter((e) => e.kind === "pi.user")
    .map((e) =>
      (e.model ?? [])
        .map((m) => {
          const content = (m as { content?: unknown }).content;
          if (typeof content === "string") return content;
          if (!Array.isArray(content)) return "";
          return content
            .map((b: { type?: string; text?: string }) =>
              b.type === "text" ? (b.text ?? "") : "",
            )
            .join("");
        })
        .join(""),
    );
}

// ---------------------------------------------------------------- Q1, Q2, Q3

test("a WIPS workflow task signals, submits to its own conversation and reports the turn", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({
    home: join(t.root, "home"),
    startDirs: t.work,
    token,
  });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");

    // The workflow parks on its first wake.
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-1" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );
    const parked = await where(client, session.id, taskId);
    assert.deepEqual(
      parked.signals,
      [{ signal: "wips.wake", key: "turn-1" }],
      "parks on the wake signal",
    );

    // Q1: the workflow submits to its own conversation and parks on the settlement.
    // The prompt runs a command, so the run lasts long enough to see the parked state.
    wips.plans.set(1, {
      action: "turn",
      prompt: "!sleep 2; echo done",
      files: [],
    });
    const wake = await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "spike", eventRefs: [] },
    });
    assert.equal(wake.result, "delivered");
    await until(
      async () => parkedInAgent(await where(client, session.id, taskId)),
      10000,
      "the agent phase",
    );
    const submitting = await where(client, session.id, taskId);
    assert.deepEqual(
      submitting.signals,
      [{ signal: "pi.submission-settled", key: "settled-1" }],
      "parks on SubmissionSettled",
    );
    const inspection = (await client
      .session(session.id)
      .inspect()) as Inspection;
    const task = inspection.tasks.find((x) => x.record.id === taskId)!;
    assert.equal(task.record.kind, "wips.agent-workflow");
    assert.equal(
      task.record.conversationId,
      (await main.get()).id,
      "the task is owned by its own conversation",
    );
    assert.deepEqual(
      await userTexts(main),
      ["!sleep 2; echo done"],
      "the conversation got the prompt",
    );

    // The run answers, the settlement fires and the workflow reports the turn. The
    // stub holds the report, so the workflow stays in `report` while the next wake arrives.
    wips.hold = true;
    wips.plans.set(2, {
      action: "turn",
      prompt: "Do the second thing",
      files: [],
    });
    await until(
      async () => runningInReport(await where(client, session.id, taskId)),
      20000,
      "the report phase",
    );
    assert.equal(wips.reportOf(1)!.status, "answered");
    assert.ok(wips.reportOf(1)!.answer, "the report holds the answer");
    assert.ok(
      wips.reportOf(1)!.answerEntry,
      "the report names the answer entry",
    );

    // Q2: a wake for the next turn that arrives while the workflow is still in `report`
    // waits for the next `await_wake` instead of being lost.
    const early = await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-2",
      value: { reason: "early", eventRefs: [] },
    });
    assert.equal(
      early.result,
      "delivered",
      "the wake for the next turn is kept while the workflow reports",
    );
    wips.hold = false;
    // The workflow reaches `await_wake`, finds the wake waiting for it and runs the turn at once.
    await until(
      async () => wips.asked.includes(2),
      10000,
      "the plan of turn 2",
    );
    assert.deepEqual(wips.asked, [1, 2], "turn 2 ran without another wake");

    // Q3: a second wake for the same turn is a duplicate.
    const second = await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-2",
      value: { reason: "again", eventRefs: [] },
    });
    assert.equal(
      second.result,
      "duplicate",
      "Q3: the second wake for the same turn is a duplicate",
    );
    const late = await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "late", eventRefs: [] },
    });
    assert.equal(
      late.result,
      "duplicate",
      "Q3: a wake for a turn that already ran is a duplicate too",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

// ---------------------------------------------------------------- Q5

test("a custom message during a turn joins the run or runs outside it", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({
    home: join(t.root, "home"),
    startDirs: t.work,
    token,
  });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS messages",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-2" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    // An input while the workflow waits in `await_wake` starts a run outside the job.
    const outside = await main.send(
      "a question outside the job",
      "followUp",
      "q-outside",
      20000,
    );
    assert.equal(outside.status, "done");
    const outsideEntry = (outside as { answer: { entryId: number } }).answer
      .entryId;

    // The workflow runs turn 1 and reports its own answer.
    wips.plans.set(1, { action: "turn", prompt: "turn 1 please", files: [] });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "spike", eventRefs: [] },
    });
    await until(
      async () => wips.reportOf(1) !== undefined,
      20000,
      "the turn 1 report",
    );
    assert.notEqual(
      wips.reportOf(1)!.answerEntry,
      outsideEntry,
      "the input outside the job is not the turn's answer",
    );

    // A steer while the workflow is in `agent` joins the job's run.
    wips.plans.set(2, {
      action: "turn",
      prompt: "!sleep 1; echo done",
      files: [],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-2",
      value: { reason: "spike", eventRefs: [] },
    });
    await until(
      async () => parkedInAgent(await where(client, session.id, taskId)),
      10000,
      "the agent phase",
    );
    await until(
      async () =>
        (await userTexts(main)).some((text) => text.includes("sleep 1")),
      10000,
      "the tool call",
    );
    const steer = await main.send(
      "and check the tests too",
      "steer",
      "q-steer",
    );
    await until(
      async () => wips.reportOf(2) !== undefined,
      20000,
      "the turn 2 report",
    );
    const steerRecord = await client
      .session(session.id)
      .submission(steer.submissionId, 5000);
    assert.equal(steerRecord.status, "done");
    const steerEntry = (steerRecord as { answer: { entryId: number } }).answer
      .entryId;
    assert.equal(
      steerEntry,
      wips.reportOf(2)!.answerEntry,
      "Q5: the steer is covered by the turn",
    );

    // A follow-up while the workflow is in `agent` runs after the job's run.
    wips.plans.set(3, {
      action: "turn",
      prompt: "!sleep 1; echo done",
      files: [],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-3",
      value: { reason: "spike", eventRefs: [] },
    });
    await until(
      async () => parkedInAgent(await where(client, session.id, taskId)),
      10000,
      "the agent phase",
    );
    await until(
      async () =>
        (await userTexts(main)).filter((text) => text.includes("sleep 1"))
          .length >= 2,
      10000,
      "the tool call",
    );
    const followUp = await main.send(
      "a follow-up after the job",
      "followUp",
      "q-follow",
    );
    await until(
      async () => wips.reportOf(3) !== undefined,
      20000,
      "the turn 3 report",
    );
    const followRecord = await client
      .session(session.id)
      .submission(followUp.submissionId, 20000);
    assert.equal(followRecord.status, "done");
    const followEntry = (followRecord as { answer: { entryId: number } }).answer
      .entryId;
    assert.notEqual(
      followEntry,
      wips.reportOf(3)!.answerEntry,
      "Q5: the follow-up is not covered by the turn",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

// ---------------------------------------------------------------- Q4

test("a restart in every phase resumes the workflow without a second submission", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({
    home: join(t.root, "home"),
    startDirs: t.work,
    token,
  });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS restart",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-3" });

    // Restart while the workflow waits in `await_wake`.
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );
    await server.stop("SIGKILL");
    await server.start();
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      10000,
      "await_wake after restart",
    );
    wips.plans.set(1, { action: "turn", prompt: "turn 1 please", files: [] });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "spike", eventRefs: [] },
    });
    await until(
      async () => wips.reportOf(1) !== undefined,
      20000,
      "the turn 1 report",
    );
    assert.equal(
      (await userTexts(main)).filter((text) => text === "turn 1 please").length,
      1,
    );

    // Restart while the workflow waits in `agent`, on the settlement of its own submission.
    wips.plans.set(2, {
      action: "turn",
      prompt: "!sleep 3; echo done",
      files: [],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-2",
      value: { reason: "spike", eventRefs: [] },
    });
    await until(
      async () => parkedInAgent(await where(client, session.id, taskId)),
      10000,
      "the agent phase",
    );
    await server.stop("SIGKILL");
    await server.start();
    await until(
      async () => wips.reportOf(2) !== undefined,
      30000,
      "the turn 2 report",
    );
    assert.equal(
      (await userTexts(main)).filter((text) => text.includes("sleep 3")).length,
      1,
      "no second submission",
    );

    // Restart while the workflow is in `report`.
    wips.plans.set(3, { action: "turn", prompt: "turn 3 please", files: [] });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-3",
      value: { reason: "spike", eventRefs: [] },
    });
    wips.hold = true;
    await until(
      async () => runningInReport(await where(client, session.id, taskId)),
      20000,
      "the report phase",
    );
    await server.stop("SIGKILL");
    await server.start();
    wips.hold = false;
    await until(
      async () => wips.reports.filter((r) => r.turn === 3).length >= 2,
      20000,
      "the report after the restart",
    );
    assert.equal(
      (await userTexts(main)).filter((text) => text === "turn 3 please").length,
      1,
      "no second submission",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

// ---------------------------------------------------------------- Q6

test("aborting the workflow runs its abort handler and leaves the conversation idle", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({
    home: join(t.root, "home"),
    startDirs: t.work,
    token,
  });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS abort",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-4" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    const aborted = await client.session(session.id).abortTask(taskId);
    assert.equal(aborted.status, "marked");
    await until(
      async () => wips.reportOf(1) !== undefined,
      10000,
      "the abort report",
    );
    assert.equal(wips.reportOf(1)!.status, "aborted", "the abort handler ran");
    await until(
      async () => {
        const terminal = await client.session(session.id).tasks("terminal");
        return terminal.some(
          (task) => task.id === taskId && task.state.status === "terminal",
        );
      },
      10000,
      "the terminal task",
    );
    const terminal = await client.session(session.id).tasks("terminal");
    const abortedTask = terminal.find((task) => task.id === taskId)!;
    assert.equal(
      (abortedTask.state as { outcome?: { status?: string } }).outcome?.status,
      "aborted",
      "the task ended as aborted",
    );
    const agents = await main.get();
    assert.equal(agents.busy, false, "the conversation is idle");
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});
