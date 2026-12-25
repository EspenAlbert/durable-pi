// The signals spike (goal 02, task t21-05): a durable WIPS workflow in a pi-durable fork.
// Every claim the spike makes is checked here, against a real backend and a stub WIPS.
// The t21-18 tests at the bottom add the materialize and collect phases on a git workspace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  /** The plans by turn; the stub adds `turn` when it serves one. */
  readonly plans = new Map<number, Omit<TurnPlan, "turn">>();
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
