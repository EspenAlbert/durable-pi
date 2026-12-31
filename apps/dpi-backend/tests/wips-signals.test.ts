// The signals spike (goal 02, task t21-05): a durable WIPS workflow in a pi-durable fork.
// Every claim the spike makes is checked here, against a real backend and a stub WIPS.
// The t21-18 tests at the bottom add the materialize and collect phases on a git workspace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { DpiClient } from "../../dpi-sdk/src/client.js";
import type { WireEntry } from "../../dpi-sdk/src/api.js";
import type { TurnPlan, TurnReport } from "../src/wips/contract.js";
import { materializeTurn } from "../src/wips/workspace.js";
import { listTree, scopeHash } from "../src/wips/repo-checks.js";
import { blockedBash } from "../src/wips/turn-hooks.js";
import {
  bootServer,
  delay,
  faux,
  newToken,
  tempStore,
  until,
} from "./helpers.js";

const shell = promisify(execFile);

// ---------------------------------------------------------------- the stub WIPS

/** A WIPS that serves one turn plan per turn and records the reports it gets. */
class StubWips {
  /** The plans by turn; the stub adds `turn` when it serves one. A plan without `tool_policy` is an older WIPS's. */
  readonly plans = new Map<number, Omit<TurnPlan, "turn" | "tool_policy"> & Partial<Pick<TurnPlan, "tool_policy">>>();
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
      res.end(JSON.stringify({ status: "accepted", turn }));
      return;
    }
    this.asked.push(turn);
    const plan = this.plans.get(turn) ?? {
      action: "turn" as const,
      prompt: `turn ${turn} please`,
      files: [],
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ turn, ...plan }));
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

/** The workflow waits in `agent`: parked on the settlement, the next phase is `collect`. */
const parkedInAgent = (w: Where) =>
  w.status === "sleeping" && w.next === "collect";

/** The workflow is in `report`: running, the next phase is `report`. */
const runningInReport = (w: Where) =>
  w.status === "running" && w.next === "report";

/** The user entries of a conversation, as their text. */
async function userTexts(main: {
  entries: (o: { scope?: "active" | "all" }) => Promise<{ items: WireEntry[] }>;
}) {
  return textsOfKind(main, "pi.user");
}

/** The entries of one kind, as their text. */
async function textsOfKind(
  main: {
    entries: (o: { scope?: "active" | "all" }) => Promise<{ items: WireEntry[] }>;
  },
  kind: string,
) {
  const page = await main.entries({ scope: "all" });
  return page.items
    .filter((e) => e.kind === kind)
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

/** The display entries of one kind, as their `data.text`, oldest first. */
async function stepTexts(
  main: {
    entries: (o: { scope?: "active" | "all" }) => Promise<{ items: WireEntry[] }>;
  },
  kind: string,
) {
  const page = await main.entries({ scope: "all" });
  return page.items
    .filter((e) => e.kind === kind)
    .sort((a, b) => a.id - b.id)
    .map((e) => String((e.data as { text?: unknown } | undefined)?.text ?? ""));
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

// ---------------------------------------------------------------- startTurn

test("a recreated job starts at its `startTurn`, so WIPS's wake matches", async () => {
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
      name: "WIPS recreated",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-1", startTurn: 3 });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );
    const parked = await where(client, session.id, taskId);
    assert.deepEqual(
      parked.signals,
      [{ signal: "wips.wake", key: "turn-3" }],
      "parks on the recreated turn's wake signal",
    );

    wips.plans.set(3, { action: "turn", prompt: "!echo recreated", files: [] });
    const wake = await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-3",
      value: { reason: "spike", eventRefs: [] },
    });
    assert.equal(wake.result, "delivered");
    await until(() => Promise.resolve(wips.asked.includes(3)), 10000, "plan turn 3");
    assert.deepEqual(wips.asked, [3], "the job asked for the recreated turn");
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

// ---------------------------------------------------------------- t21-18: materialize and collect

const PREK_DEFAULT =
  "/Users/espen.albert/.local/share/mise/installs/pipx-prek/0.6.1/bin/prek";

/** prek is not on PATH in every shell; the tests point PREK_BIN at the mise install when it exists. */
const prekAvailable = existsSync(process.env.PREK_BIN ?? PREK_DEFAULT);
if (prekAvailable && !process.env.PREK_BIN)
  process.env.PREK_BIN = PREK_DEFAULT;

/** A workflow-owned pre-commit config whose one hook always passes (goal 04, t21-17's shape). */
const PRE_COMMIT_CONFIG = `repos:
  - repo: local
    hooks:
      - id: trivial
        name: trivial
        entry: "true"
        language: system
`;

/** A minimal git workspace: a first commit, `out/` gitignored, a trivial prek config. */
async function gitWorkspace(root: string) {
  const dir = join(root, "workspace");
  await mkdir(dir, { recursive: true });
  const g = async (...args: string[]) => shell("git", ["-C", dir, ...args]);
  await shell("git", ["init", "-b", "main", dir]);
  await g("config", "user.email", "test@example.com");
  await g("config", "user.name", "Test");
  await writeFile(join(dir, ".gitignore"), "out/\n");
  await writeFile(join(dir, ".pre-commit-config.yaml"), PRE_COMMIT_CONFIG);
  await g("add", "-A");
  await g("commit", "-m", "first");
  return dir;
}

const gitSubjects = async (dir: string) =>
  (await shell("git", ["-C", dir, "log", "--format=%s"])).stdout.trim().split("\n");

const gitHeadSha = async (dir: string) =>
  (await shell("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();

const QUESTION = `---
key: 3f9a1c2b7d10
line: 4
---

What is the default port of dpi-backend?

<reply_here>
</reply_here>
`;

test("materialize writes the plan's files and commits the inbound once", async () => {
  const root = await mkdtemp(join(tmpdir(), "dpi-ws-"));
  try {
    const dir = await gitWorkspace(root);
    const files = [{ path: "questions/3f9a1c2b7d10.md", content: QUESTION }];
    const first = await materializeTurn(dir, 1, files);
    assert.equal(first.git, true);
    assert.equal(first.committed, true, "a dirty tree is committed");
    assert.ok(first.inbound, "the inbound sha is recorded");
    assert.equal(await gitHeadSha(dir), first.inbound);
    assert.ok(
      (await readFile(join(dir, "turns/1/in/questions/3f9a1c2b7d10.md"), "utf8")).includes("reply_here"),
      "the file landed under turns/1/in/",
    );
    assert.deepEqual(await gitSubjects(dir), ["turn 1: inbound", "first"]);

    // A rerun after a crash finds the tree clean: no second inbound commit, the same inbound sha.
    const second = await materializeTurn(dir, 1, files);
    assert.equal(second.committed, false);
    assert.equal(second.inbound, first.inbound, "the inbound sha is stable");
    assert.deepEqual(await gitSubjects(dir), ["turn 1: inbound", "first"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("materialize rejects plan paths that leave the turn directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "dpi-ws-"));
  try {
    const dir = await gitWorkspace(root);
    await assert.rejects(
      () => materializeTurn(dir, 1, [{ path: "../escaped.md", content: "x" }]),
      /must not escape/,
    );
    await assert.rejects(
      () => materializeTurn(dir, 1, [{ path: "/etc/escaped.md", content: "x" }]),
      /must be relative/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the bash guard blocks hook-skipping commits, pushes and gh writes", () => {
  assert.ok(blockedBash("git push origin main"), "push is blocked");
  assert.ok(blockedBash("git add -A && git commit --no-verify -m x"), "no-verify is blocked");
  assert.ok(blockedBash("git commit -n -m x"), "the short flag is blocked too");
  assert.ok(blockedBash("gh pr merge 12 --squash"));
  assert.ok(blockedBash("gh issue comment 3 --body x"));
  assert.ok(blockedBash("gh release create v1"));
  assert.ok(blockedBash("gh api repos/x/y -f title=t"));
  assert.ok(blockedBash("gh api repos/x/y --method POST"));
  assert.equal(blockedBash("git add -A && git commit -m 'turn 1: replies'"), undefined, "a plain commit runs");
  assert.equal(blockedBash("git status"), undefined);
  assert.equal(blockedBash("gh pr view 12"), undefined);
  assert.equal(blockedBash("gh api repos/x/y"), undefined, "a read-only gh api runs");
  assert.equal(blockedBash("echo hi"), undefined);
});

test("the bash guard blocks finds over the disk, home, or module cache, and builds on review turns", () => {
  const home = "/Users/dev";
  // The commands peer-review turns ran in the Goal 12 smoke runs (minutes each).
  assert.ok(blockedBash('find ~/go/pkg/mod -path "*v2025*VPCPeering*" 2>/dev/null | head -5', "any", home));
  assert.ok(blockedBash("find /Users/dev/go/pkg/mod -type d -name 'mongodbatlas'", "any", home));
  assert.ok(blockedBash('find / -name "go" -type f -path "*bin*"', "any", home));
  assert.ok(blockedBash("find $HOME -name x", "any", home));
  assert.ok(blockedBash("find /Users/dev/ -name x", "any", home));
  assert.equal(
    blockedBash("find /Users/dev/go/pkg/mod/github.com/hashicorp -name string_value.go", "any", home),
    undefined,
    "a narrower directory runs",
  );
  assert.equal(blockedBash("find internal/service -name '*.go'", "any", home), undefined);
  // Recursive greps and rg count too; a plain grep on named files does not.
  assert.ok(blockedBash('grep -rn "func new(" /private/var/folders 2>/dev/null', "any", home));
  assert.ok(blockedBash("rg -n StringValue /Users/dev", "any", home));
  assert.equal(blockedBash('grep -rn "/v1/" internal/', "any", home), undefined, "a slash in the pattern is no root");
  assert.equal(
    blockedBash('grep -A 15 "VPC struct" /Users/dev/go/pkg/mod/go.mongodb.org/atlas-sdk/v1@v1/admin/model.go', "any", home),
    undefined,
  );
  const ws = "/Users/dev/agentws/cache/wips/pr";
  assert.equal(blockedBash(`find ${ws}/repo -name x`, "any", home, ws), undefined, "the workspace is searchable");
  assert.ok(blockedBash("find /Users/dev/agentws -name x", "any", home, ws), "above the workspace is not");

  const review = (command: string) => blockedBash(command, "review", home);
  assert.ok(review("cd terraform-provider-mongodbatlas && go vet ./internal/service/networkpeering/"));
  assert.ok(review("go test -count=1 -run X ./internal/service/networkpeering/ 2>&1 | head -30"));
  assert.ok(review("GOFLAGS=-mod=mod timeout 60 go build ./..."));
  assert.ok(review("make lint"));
  assert.equal(review("grep -n make Makefile"), undefined, "a search for the word is not a build");
  assert.equal(review("go doc github.com/hashicorp/terraform-plugin-framework/types.StringValue"), undefined);
  assert.equal(review("git -C repo diff a..b -- internal/x.go"), undefined);
  assert.equal(blockedBash("go test ./...", "any", home), undefined, "other workflows still test");
});

test("collect re-runs the hooks and reports the events of a committed turn", { skip: prekAvailable ? false : "prek not found" }, async () => {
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
    const workspace = await gitWorkspace(t.root);
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS events",
      cwd: workspace,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-events" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    // The agent writes the events file, edits a turn file and commits; the trivial prek hook passes.
    const events = {
      turn: 1,
      events: [{ type: "question_reply", key: "3f9a1c2b7d10", text: "4780" }],
    };
    wips.plans.set(1, {
      action: "turn",
      prompt: `!mkdir -p out/events && printf '${JSON.stringify(events)}' > out/events/turn-1.json && echo more >> turns/1/in/questions/a.md && git add -A && git commit -m "turn 1: replies"`,
      files: [{ path: "questions/a.md", content: QUESTION }],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "t21-18", eventRefs: [] },
    });
    await until(
      async () => wips.reportOf(1) !== undefined,
      30000,
      "the turn 1 report",
    );
    const report = wips.reportOf(1)!;
    assert.equal(report.status, "answered");
    assert.deepEqual(
      report.events,
      events,
      "the events file reached the report unparsed",
    );
    assert.equal(report.hooks?.ok, true, "prek ran clean from the inbound to HEAD");
    assert.equal(report.commit, await gitHeadSha(workspace), "the report names the new HEAD");
    assert.ok(report.inbound, "the report names the inbound commit");
    assert.notEqual(report.inbound, report.commit, "the agent's commit is the inbound's child");
    const subjects = await gitSubjects(workspace);
    assert.ok(subjects.includes("turn 1: inbound"), "materialize committed");
    assert.equal(subjects[0], "turn 1: replies", "the agent committed");
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

test("an agent that does not commit is nudged twice and reports uncommitted", async () => {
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
    const workspace = await gitWorkspace(t.root);
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS no-commit",
      cwd: workspace,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-nocommit" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    // The faux model echoes the continuation and never commits, so the nudge hits its cap.
    wips.plans.set(1, {
      action: "turn",
      prompt: "!echo hi",
      files: [{ path: "questions/a.md", content: QUESTION }],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "t21-18", eventRefs: [] },
    });
    await until(
      async () => wips.reportOf(1) !== undefined,
      30000,
      "the turn 1 report",
    );
    const report = wips.reportOf(1)!;
    assert.equal(report.status, "uncommitted", "the uncommitted turn is reported");
    assert.equal(report.hooks, undefined, "prek is skipped for an uncommitted turn");
    assert.equal(report.events, null, "no events were collected");
    assert.equal(report.inbound, report.commit, "HEAD is still the inbound commit");
    assert.equal(
      (await userTexts(main)).filter((x) => x === "Commit the workspace to finish turn 1").length,
      2,
      "the nudge fired exactly twice",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

test("the turn guard blocks git push and git commit --no-verify in the agent's bash", async () => {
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
    const workspace = await gitWorkspace(t.root);
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({
      name: "WIPS guard",
      cwd: workspace,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-guard" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    const wake = (turn: number) =>
      client.session(session.id).signal(taskId, {
        kind: "wips.wake",
        key: `turn-${turn}`,
        value: { reason: "t21-18", eventRefs: [] },
      });

    wips.plans.set(1, { action: "turn", prompt: "!git push origin main", files: [] });
    await wake(1);
    await until(
      async () => wips.reportOf(1) !== undefined,
      30000,
      "the turn 1 report",
    );
    assert.match(wips.reportOf(1)!.answer ?? "", /blocked/, "the push was blocked");

    wips.plans.set(2, {
      action: "turn",
      prompt: '!git add -A && git commit --no-verify -m "turn 2: evil"',
      files: [],
    });
    await wake(2);
    await until(
      async () => wips.reportOf(2) !== undefined,
      30000,
      "the turn 2 report",
    );
    assert.match(
      wips.reportOf(2)!.answer ?? "",
      /blocked/,
      "the hook-skipping commit was blocked",
    );

    wips.plans.set(3, { action: "turn", prompt: "!go vet ./...", files: [], tool_policy: "review" });
    await wake(3);
    await until(async () => wips.reportOf(3) !== undefined, 30000, "the turn 3 report");
    assert.match(wips.reportOf(3)!.answer ?? "", /review turn/, "a review turn leaves vet to CI");
    assert.equal(await readFile(join(workspace, "out", "tool-policy"), "utf8"), "review");
    assert.deepEqual(
      await gitSubjects(workspace),
      ["first"],
      "nothing was pushed or committed behind the hooks",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

test("a WIPS conversation runs the wips-turn system prompt, not the playground's", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({ home: join(t.root, "home"), startDirs: t.work, token });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({ name: "WIPS prompt", cwd: t.work, model: faux });
    const main = client.agent(session.id, "main");
    assert.ok((await main.get()).extensions.includes("playground"), "an ordinary conversation has the playground");
    await main.startWipsJob({ wipsUrl, session: "wip-prompt-1" });
    await main.startWipsJob({ wipsUrl, session: "wip-prompt-2" });
    const extensions = (await main.get()).extensions;
    assert.ok(!extensions.includes("playground"), "the playground prompt and tools are dropped");
    assert.equal(extensions.filter((name) => name === "wips-turn").length, 1, "one wips-turn copy");
    assert.ok(extensions.includes("coding-tools"), "the coding tools stay");
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

test("the workflow writes a step entry for every phase of a turn", async () => {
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
      name: "WIPS steps",
      cwd: t.work,
      model: faux,
    });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-steps" });
    await until(
      async () => parkedInAwaitWake(await where(client, session.id, taskId)),
      5000,
      "await_wake",
    );

    wips.plans.set(1, {
      action: "turn",
      prompt: "!echo answered",
      files: [{ path: "questions/a.md", content: QUESTION }],
    });
    await client.session(session.id).signal(taskId, {
      kind: "wips.wake",
      key: "turn-1",
      value: { reason: "steps", eventRefs: [] },
    });
    await until(
      async () => wips.reportOf(1) !== undefined,
      30000,
      "the turn 1 report",
    );

    const steps = await stepTexts(main, "wips.step");
    assert.deepEqual(
      steps.slice(0, 6),
      [
        "Turn 1: waiting for WIPS to reserve the turn.",
        "Turn 1: the plan writes 1 file(s): questions/a.md.",
        "Turn 1: wrote 1 file(s) under turns/1/in/.",
        "Turn 1: the agent is answering.",
        "Turn 1 answered.",
        "Turn 1: reported to WIPS: answered.",
      ],
      "every phase of the turn left a step in the conversation",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});

// ---------------------------------------------------------------- goal 07: repo checks in the clone

/** A fake mise for the backend: records every call, answers `run <task>` by task name and `ls`. */
const FAKE_MISE_FOR_CHECKS = (calls: string, failSetup: string) => `#!/bin/sh
echo "$*" >> "${calls}"
if [ "$3" = "ls" ]; then
  echo '{"go":[{"version":"1.26.4","requested_version":"1.26","source":{"path":"/w/mise.toml"}}]}'
  exit 0
fi
case "$4" in
  wips:setup) [ -f "${failSetup}" ] && { echo "error: 500 Internal Server Error"; exit 1; }; echo "synced" ;;
  wips:services) echo "services up" ;;
  wips:check:test) echo "1 passed" ;;
  wips:check:lint) echo "E501 line too long"; exit 1 ;;
  wips:check:slow) sleep 3; echo "slow passed" ;;
  *) echo "unexpected task $4"; exit 9 ;;
esac
`;

/**
 * A workspace with a nested clone `demo/` (docs/, src/, uv.lock), a backend whose `MISE_BIN` is the
 * fake above, and a stub WIPS. `ran(task)` counts the fake's `run <task>` calls. Setup fails while
 * the file `failSetup` exists; the backend waits no time between setup attempts.
 */
async function checksFixture() {
  const t = await tempStore();
  const bin = join(t.root, "bin", "mise");
  const calls = join(t.root, "mise-calls.txt");
  const failSetup = join(t.root, "fail-setup");
  await mkdir(dirname(bin), { recursive: true });
  await writeFile(bin, FAKE_MISE_FOR_CHECKS(calls, failSetup));
  await chmod(bin, 0o755);
  const previous = process.env.MISE_BIN;
  const previousDelay = process.env.WIPS_SETUP_RETRY_DELAY_MS;
  process.env.MISE_BIN = bin; // the backend child inherits both
  process.env.WIPS_SETUP_RETRY_DELAY_MS = "0";
  const token = newToken();
  const server = await bootServer({ home: join(t.root, "home"), startDirs: t.work, token });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  const workspace = await gitWorkspace(t.root);
  await writeFile(join(workspace, ".gitignore"), "out/\ndemo/\n");
  await shell("git", ["-C", workspace, "commit", "-qam", "ignore the clone"]);
  const clone = join(workspace, "demo");
  const cg = (...args: string[]) => shell("git", ["-C", clone, ...args]);
  await mkdir(join(clone, "docs"), { recursive: true });
  await mkdir(join(clone, "src"), { recursive: true });
  await shell("git", ["init", "-q", "-b", "main", clone]);
  await cg("config", "user.email", "t@example.com");
  await cg("config", "user.name", "T");
  await writeFile(join(clone, "docs", "a.md"), "# docs\n");
  await writeFile(join(clone, "src", "a.py"), "x = 1\n");
  await writeFile(join(clone, "uv.lock"), "1\n");
  await cg("add", "-A");
  await cg("commit", "-qm", "base");
  const client = new DpiClient(server.base, token);
  const ran = async (task: string) => {
    const text = existsSync(calls) ? await readFile(calls, "utf8") : "";
    return text.split("\n").filter((c) => c.endsWith(`run ${task}`)).length;
  };
  const cleanup = async () => {
    if (previous === undefined) delete process.env.MISE_BIN;
    else process.env.MISE_BIN = previous;
    if (previousDelay === undefined) delete process.env.WIPS_SETUP_RETRY_DELAY_MS;
    else process.env.WIPS_SETUP_RETRY_DELAY_MS = previousDelay;
    await wips.stop();
    await server.stop();
    await t.cleanup();
  };
  return { server, wips, wipsUrl, workspace, clone, cg, client, ran, failSetup, cleanup };
}

/** The agent's command that changes code and the lockfile in the clone, then commits both repos. */
const CODE_TURN = (turn: number) =>
  `!cd demo && echo "x = ${turn + 1}" > src/a.py && echo ${turn + 1} > uv.lock && git add -A && git commit -qm code && cd .. && echo more >> turns/${turn}/in/note.md && git add -A && git commit -qm "turn ${turn}: replies"`;

test("a turn that moves the clone runs its checks, skips green ones and records binary versions", async () => {
  const f = await checksFixture();
  const { wips, wipsUrl, workspace, clone, cg, client } = f;
  try {
    const docs = { paths: ["docs/**"], globs: [], command: "just docs" };
    const greenDocs = scopeHash(await listTree(clone), docs);
    const repo = {
      clone: "demo",
      kit_version: "sha256:test",
      setup: { task: "wips:setup", paths: ["uv.lock"], timeout_s: 30 },
      checks: [
        { id: "docs", task: "wips:check:docs", ...docs, timeout_s: 30, needs_services: false, green: [greenDocs] },
        { id: "test", task: "wips:check:test", command: "just test", paths: ["**"], globs: ["**/*.py"], timeout_s: 30, needs_services: true, green: [] },
        { id: "lint", task: "wips:check:lint", command: "just lint", paths: ["**"], globs: [], timeout_s: 30, needs_services: true, green: [] },
      ],
    };

    const session = await client.createSession({ name: "WIPS checks", cwd: workspace, model: faux });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-checks" });
    await until(async () => parkedInAwaitWake(await where(client, session.id, taskId)), 5000, "await_wake");

    // Turn 1: the agent changes code and the lockfile in the clone, then commits both repos.
    wips.plans.set(1, {
      action: "turn",
      prompt: CODE_TURN(1),
      files: [{ path: "note.md", content: "n\n" }],
      repo,
    });
    await client.session(session.id).signal(taskId, { kind: "wips.wake", key: "turn-1", value: { reason: "checks", eventRefs: [] } });
    await until(async () => wips.reportOf(1) !== undefined, 30000, "the turn 1 report");

    const result = wips.reportOf(1)!.repo!;
    assert.equal(result.head, (await cg("rev-parse", "HEAD")).stdout.trim(), "the clone's new HEAD");
    assert.equal(result.setup?.status, "passed", "uv.lock changed, so setup ran");
    assert.deepEqual(
      result.checks.map((c) => [c.id, c.status]),
      [["docs", "skipped"], ["test", "passed"], ["lint", "failed"]],
    );
    const lint = result.checks[2];
    assert.equal(lint.exit_code, 1);
    assert.match(lint.tail, /E501/);
    assert.match(await readFile(join(workspace, lint.log), "utf8"), /E501/, "the full log is in out/checks/");
    const testCheck = repo.checks[1];
    assert.equal(result.checks[1].scope_hash, scopeHash(await listTree(clone), testCheck), "the job hashed HEAD");
    assert.deepEqual(result.binaries, [{ binary: "go", version: "1.26.4", requested: "1.26", source: "/w/mise.toml" }]);
    assert.equal(await f.ran("wips:services"), 1, "services run once per turn");
    assert.equal(await f.ran("wips:check:docs"), 0, "the green check did not run");

    // Turn 2: only the workspace changes, so the clone did not move: no setup, no checks, still the binaries.
    wips.plans.set(2, {
      action: "turn",
      prompt: `!echo again >> turns/2/in/note.md && git add -A && git commit -qm "turn 2: replies"`,
      files: [{ path: "note.md", content: "n\n" }],
      repo,
    });
    await client.session(session.id).signal(taskId, { kind: "wips.wake", key: "turn-2", value: { reason: "checks", eventRefs: [] } });
    await until(async () => wips.reportOf(2) !== undefined, 30000, "the turn 2 report");
    const second = wips.reportOf(2)!.repo!;
    assert.equal(second.head, result.head);
    assert.equal(second.setup, null);
    assert.deepEqual(second.checks, []);
    assert.equal(second.binaries.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("a restart during the checks phase repeats only the check that was running", async () => {
  const f = await checksFixture();
  const { server, wips, wipsUrl, workspace, client } = f;
  try {
    const session = await client.createSession({ name: "WIPS checks restart", cwd: workspace, model: faux });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-checks-restart" });
    await until(async () => parkedInAwaitWake(await where(client, session.id, taskId)), 5000, "await_wake");
    const check = (id: string) => ({
      id,
      task: `wips:check:${id}`,
      command: `just ${id}`,
      paths: ["**"],
      globs: [],
      timeout_s: 30,
      needs_services: false,
      green: [],
    });
    wips.plans.set(1, {
      action: "turn",
      prompt: CODE_TURN(1),
      files: [{ path: "note.md", content: "n\n" }],
      repo: { clone: "demo", kit_version: "sha256:test", checks: [check("test"), check("slow")] },
    });
    await client.session(session.id).signal(taskId, { kind: "wips.wake", key: "turn-1", value: { reason: "restart", eventRefs: [] } });
    await until(async () => (await f.ran("wips:check:slow")) === 1, 30000, "the slow check started");
    await server.stop("SIGKILL");
    await server.start();
    await until(async () => wips.reportOf(1) !== undefined, 30000, "the turn 1 report after the restart");

    const result = wips.reportOf(1)!.repo!;
    assert.deepEqual(result.checks.map((c) => [c.id, c.status]), [["test", "passed"], ["slow", "passed"]]);
    assert.equal(await f.ran("wips:check:test"), 1, "the finished check was checkpointed");
    assert.equal(await f.ran("wips:check:slow"), 2, "the interrupted check ran again");
  } finally {
    await f.cleanup();
  }
});

test("a failed setup skips the checks, and the next turn retries it without a lockfile change", async () => {
  const f = await checksFixture();
  const { wips, wipsUrl, workspace, client } = f;
  try {
    const session = await client.createSession({ name: "WIPS setup", cwd: workspace, model: faux });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-setup" });
    await until(async () => parkedInAwaitWake(await where(client, session.id, taskId)), 5000, "await_wake");
    const repo = {
      clone: "demo",
      kit_version: "sha256:test",
      setup: { task: "wips:setup", paths: ["uv.lock"], timeout_s: 30 },
      checks: [
        { id: "test", task: "wips:check:test", command: "just test", paths: ["**"], globs: [], timeout_s: 30, needs_services: false, green: [] },
      ],
    };
    const srcOnly = (turn: number) =>
      `!cd demo && echo "y = ${turn}" >> src/a.py && git add -A && git commit -qm more && cd .. && echo more >> turns/${turn}/in/note.md && git add -A && git commit -qm "turn ${turn}: replies"`;
    const runTurn = async (turn: number, prompt: string) => {
      wips.plans.set(turn, { action: "turn", prompt, files: [{ path: "note.md", content: "n\n" }], repo });
      await client.session(session.id).signal(taskId, { kind: "wips.wake", key: `turn-${turn}`, value: { reason: "setup", eventRefs: [] } });
      await until(async () => wips.reportOf(turn) !== undefined, 30000, `the turn ${turn} report`);
      return wips.reportOf(turn)!.repo!;
    };

    // Turn 1 changes uv.lock while the registry answers 500: three attempts, then no checks.
    await writeFile(f.failSetup, "");
    const first = await runTurn(1, CODE_TURN(1));
    assert.equal(first.setup?.status, "failed");
    assert.equal(first.setup?.attempts, 3);
    assert.match(first.setup?.tail ?? "", /500 Internal Server Error/);
    assert.deepEqual(first.checks, [], "no check runs on stale dependencies");
    assert.equal(await f.ran("wips:check:test"), 0);

    // Turn 2 touches only src/, yet setup runs again: its base is still the last successful setup.
    await rm(f.failSetup);
    const second = await runTurn(2, srcOnly(2));
    assert.equal(second.setup?.status, "passed");
    assert.equal(second.setup?.attempts, 1);
    assert.deepEqual(second.checks.map((c) => c.status), ["passed"]);

    // Turn 3 touches only src/ again, and setup is now up to date.
    const third = await runTurn(3, srcOnly(3));
    assert.equal(third.setup, null);
    assert.equal(await f.ran("wips:setup"), 4, "three failed attempts and one success");
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------- t21-95, t21-102: model, thinking level, usage

test("a plan's model and thinking level apply from its turn on, and each report carries the turn's usage", async () => {
  const t = await tempStore();
  const token = newToken();
  const server = await bootServer({ home: join(t.root, "home"), startDirs: t.work, token });
  const wips = new StubWips();
  const wipsUrl = await wips.start();
  try {
    const client = new DpiClient(server.base, token);
    const session = await client.createSession({ name: "WIPS model", cwd: t.work, model: faux });
    const main = client.agent(session.id, "main");
    const { taskId } = await main.startWipsJob({ wipsUrl, session: "wip-model" });
    await until(async () => parkedInAwaitWake(await where(client, session.id, taskId)), 5000, "await_wake");
    const wake = (turn: number) =>
      client.session(session.id).signal(taskId, {
        kind: "wips.wake",
        key: `turn-${turn}`,
        value: { reason: "t21-95", eventRefs: [] },
      });
    const run = async (turn: number) => {
      await wake(turn);
      await until(async () => wips.reportOf(turn) !== undefined, 30000, `the turn ${turn} report`);
      return wips.reportOf(turn)!;
    };

    // Turn 1 switches the conversation to the second model and a high thinking level (a session starts low).
    wips.plans.set(1, {
      action: "turn",
      prompt: "first turn",
      files: [],
      model: { provider: "faux", model_id: "mirror" },
      thinking_level: "high",
    });
    const first = await run(1);
    assert.deepEqual(first.model, { provider: "faux", model_id: "mirror" }, "the turn ran on the planned model");
    assert.equal(first.thinking_level, "high");
    assert.equal((await main.get()).config.model?.modelId, "mirror", "the conversation keeps the switch");
    assert.ok(first.usage, "the report carries the usage");
    assert.ok(first.usage!.output > 0 && first.usage!.total_tokens > 0, "the turn spent tokens");
    assert.equal(first.usage!.cost, null, "the faux model has no price");

    // Turn 2 names no model: the conversation keeps the first switch, and the usage is this turn's only.
    wips.plans.set(2, { action: "turn", prompt: "second turn", files: [] });
    const second = await run(2);
    assert.deepEqual(second.model, { provider: "faux", model_id: "mirror" });
    assert.equal(second.thinking_level, "high");
    // Both turns echo a prompt of about the same length: a ledger total would be about twice the first.
    assert.ok(second.usage!.output > 0);
    assert.ok(
      second.usage!.output < first.usage!.output * 1.5,
      `the second report is a delta, not the ledger total: ${JSON.stringify([first.usage, second.usage])}`,
    );

    // Turn 3 asks for a model the device does not serve: the conversation keeps its model and says so.
    wips.plans.set(3, {
      action: "turn",
      prompt: "third turn",
      files: [],
      model: { provider: "fireworks", model_id: "accounts/fireworks/models/nope" },
    });
    const third = await run(3);
    assert.deepEqual(third.model, { provider: "faux", model_id: "mirror" });
    const steps = await stepTexts(main, "wips.step");
    assert.ok(steps.includes("Turn 1: switched to model faux/mirror, thinking high."), steps.join("\n"));
    assert.ok(
      steps.some((s) => s.startsWith("Turn 3: model fireworks/accounts/fireworks/models/nope is not served here")),
      "the unknown model is reported as a step",
    );
  } finally {
    await wips.stop();
    await server.stop();
    await t.cleanup();
  }
});
