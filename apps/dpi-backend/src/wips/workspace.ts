// The workspace side of a WIPS turn: file and git helpers the workflow's `materialize` and `collect`
// phases call. They are plain functions on a directory, so tests can run them without a server.
//
//   materializeTurn  write the plan's files under turns/{N}/in/ and commit "turn N: inbound"
//   runPrek          re-run the workspace hooks between two commits
//   readTurnEvents   read out/events/turn-{N}.json as opaque JSON
//
// Node parses no reply markdown here: the files are written as given, the events read as given.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The combined output of one finished child process. */
export type CommandResult = { ok: boolean; output: string };

/** Run a command in a directory and capture its combined output. A spawn error is `{ok: false, output}`. */
export function runCommand(bin: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    let output = "";
    let child;
    try {
      child = spawn(bin, args, { cwd });
    } catch (e) {
      resolve({ ok: false, output: String(e) });
      return;
    }
    child.stdout?.on("data", (x) => (output += x));
    child.stderr?.on("data", (x) => (output += x));
    child.on("error", (e) => resolve({ ok: false, output: String(e) }));
    child.on("close", (code) => resolve({ ok: code === 0, output }));
  });
}

const git = (dir: string, ...args: string[]) => runCommand("git", ["-C", dir, ...args], dir);

/** Whether `dir` is inside a git work tree. */
export async function isGitRepo(dir: string): Promise<boolean> {
  const r = await git(dir, "rev-parse", "--is-inside-work-tree");
  return r.ok && r.output.trim() === "true";
}

/** The HEAD commit sha, or undefined outside a git repo. */
export async function gitHead(dir: string): Promise<string | undefined> {
  const r = await git(dir, "rev-parse", "HEAD");
  return r.ok ? r.output.trim() : undefined;
}

/** The HEAD commit's subject line, or undefined outside a git repo. */
export async function headSubject(dir: string): Promise<string | undefined> {
  const r = await git(dir, "log", "-1", "--format=%s");
  return r.ok ? r.output.trim() : undefined;
}

/** `path` names a file under `turns/{N}/in/`: relative, no `..`, no absolute or Windows forms. */
export function assertPlanPath(path: string): void {
  if (!path || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:[\\/]/.test(path))
    throw Error(`plan file path must be relative to turns/{N}/in/: ${JSON.stringify(path)}`);
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === ".."))
    throw Error(`plan file path must not escape turns/{N}/in/: ${JSON.stringify(path)}`);
}

/** What `materializeTurn` did. `inbound` is the workspace HEAD after the write, undefined outside a git repo. */
export type MaterializeResult = {
  git: boolean;
  /** Whether an inbound commit was made now (a rerun finds the tree clean and commits nothing). */
  committed: boolean;
  inbound?: string;
};

/**
 * Write the plan's files under `<workspaceDir>/turns/{N}/in/` (mkdir -p, overwrite), then, in a git
 * workspace, commit them as `turn N: inbound` when the tree is dirty. A rerun after a crash finds the
 * tree clean and commits nothing, so the inbound sha is stable. Outside a git repo the files are still
 * written and `inbound` stays undefined.
 */
export async function materializeTurn(
  workspaceDir: string,
  turn: number,
  files: readonly { path: string; content: string }[],
): Promise<MaterializeResult> {
  const inDir = join(workspaceDir, "turns", String(turn), "in");
  for (const file of files) {
    assertPlanPath(file.path);
    const target = join(inDir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }
  if (!(await isGitRepo(workspaceDir))) return { git: false, committed: false, inbound: undefined };
  const status = await git(workspaceDir, "status", "--porcelain");
  let committed = false;
  if (status.output.trim()) {
    await git(workspaceDir, "add", "-A");
    const commit = await git(workspaceDir, "commit", "--no-verify", "-m", `turn ${turn}: inbound`);
    if (!commit.ok) throw Error(`turn ${turn} inbound commit failed: ${commit.output}`);
    committed = true;
  }
  return { git: true, committed, inbound: await gitHead(workspaceDir) };
}

/** A prek run: `ok` is the exit code, `output` the combined output, bounded to its last 4000 chars. */
export type HookRun = { ok: boolean; output: string };

const HOOK_OUTPUT_MAX = 4000;

const bound = (output: string) => (output.length > HOOK_OUTPUT_MAX ? output.slice(-HOOK_OUTPUT_MAX) : output);

/**
 * Re-run the workspace hooks between the inbound commit and HEAD, so a commit made with
 * `--no-verify` is still checked. The binary is `PREK_BIN` when set, `prek` otherwise.
 */
export async function runPrek(workspaceDir: string, fromRef: string, toRef: string): Promise<HookRun> {
  const r = await runCommand(process.env.PREK_BIN ?? "prek", ["run", "--from-ref", fromRef, "--to-ref", toRef], workspaceDir);
  return { ok: r.ok, output: bound(r.output) };
}

/** An events file read: `events` is the parsed JSON, null with a `why` when it is missing or unparsable. */
export type EventsRead = { events: unknown; why?: string };

/** Read `out/events/turn-{N}.json` as opaque JSON. Node inspects nothing. */
export async function readTurnEvents(workspaceDir: string, turn: number): Promise<EventsRead> {
  const path = join(workspaceDir, "out", "events", `turn-${turn}.json`);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    return { events: null, why: `no out/events/turn-${turn}.json (${(e as NodeJS.ErrnoException).code ?? e})` };
  }
  try {
    return { events: JSON.parse(text) };
  } catch (e) {
    return { events: null, why: `out/events/turn-${turn}.json is not JSON: ${String(e).slice(0, 200)}` };
  }
}
