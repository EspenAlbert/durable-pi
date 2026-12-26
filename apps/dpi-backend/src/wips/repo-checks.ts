// The repo checks of a WIPS turn: plain functions on the PR clone the workflow's `checks` phase calls.
// Every rule arrives in the plan (`RepoPlan`); nothing here knows a repo, a language, or a binary.
//
//   listTree      `git ls-tree -r HEAD` once per turn: path and object sha, sorted by path bytes
//   scopeHash     sha256 over the entries a check covers, plus its command
//   changedPaths  the paths a turn changed in the clone, for the setup trigger
//   runMiseTask   `mise -C <workspace> run <task>` with a timeout, the full output in a log file
//   runSetup      runMiseTask for the dependency install, retried on failure (flaky downloads)
//   setupBase     the clone sha of the last successful setup, kept in out/checks/setup-head
//   currentBinaries  `mise ls --current --json` in the clone
//
// The scope hash is specified in WIPS's CONTRIBUTING ("Repo checks in the contract"); the glob
// semantics match Python's `PurePosixPath.full_match`, which the spawner uses for the same globs.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { BinaryVersion, CommandResult, PlannedCheck, SetupResult } from "./contract.js";
import { runCommand } from "./workspace.js";

const execFileAsync = promisify(execFile);

/** How much of a log's end the report carries. */
export const TAIL_MAX = 4000;
/** How long a timed-out task gets after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

const escapeRegExp = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/**
 * A glob as a whole-path matcher: `*` and `?` stay in one segment, a `**` segment spans zero or
 * more segments (one or more when it is the last segment), and brace sets are not supported.
 */
export function globToRegExp(glob: string): RegExp {
  const segments = glob.split("/");
  let source = "";
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === "**") {
      source += last ? "[^/]+(?:/[^/]+)*" : "(?:[^/]+/)*";
      return;
    }
    source += segment
      .split("")
      .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeRegExp(c)))
      .join("");
    if (!last) source += "/";
  });
  return new RegExp(`^${source}$`);
}

const matchers = (globs: readonly string[]) => globs.map(globToRegExp);
const matchesAny = (path: string, res: readonly RegExp[]) => res.some((re) => re.test(path));

/** One `git ls-tree -r` entry. */
export type TreeEntry = { path: string; sha: string };

const byPathBytes = (a: TreeEntry, b: TreeEntry) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/** Every entry of a commit's tree, sorted by path bytes. Reads tree objects only, never file contents. */
export async function listTree(cloneDir: string, ref = "HEAD"): Promise<TreeEntry[]> {
  const r = await runCommand("git", ["-C", cloneDir, "ls-tree", "-r", "-z", "--full-tree", ref], cloneDir);
  if (!r.ok) throw Error(`git ls-tree ${ref} failed in ${cloneDir}: ${r.output.slice(-500)}`);
  return r.output
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [, , sha] = line.slice(0, tab).split(" ");
      return { path: line.slice(tab + 1), sha };
    })
    .sort(byPathBytes);
}

/** The scope hash of one check over a tree listing: `sha256:<hex>`. */
export function scopeHash(
  entries: readonly TreeEntry[],
  check: Pick<PlannedCheck, "paths" | "globs" | "command">,
): string {
  const paths = matchers(check.paths);
  const globs = matchers(check.globs);
  const digest = createHash("sha256");
  for (const entry of entries) {
    if (!matchesAny(entry.path, paths)) continue;
    if (globs.length && !matchesAny(entry.path, globs)) continue;
    digest.update(`${entry.path}\t${entry.sha}\n`);
  }
  digest.update(`command\t${check.command}\n`);
  return `sha256:${digest.digest("hex")}`;
}

/** The paths that differ between two commits of the clone. */
export async function changedPaths(cloneDir: string, from: string, to: string): Promise<string[]> {
  const r = await runCommand("git", ["-C", cloneDir, "diff", "--name-only", "-z", from, to], cloneDir);
  if (!r.ok) throw Error(`git diff ${from} ${to} failed in ${cloneDir}: ${r.output.slice(-500)}`);
  return r.output.split("\0").filter(Boolean);
}

/** Whether any changed path matches one of the globs. */
export const anyMatch = (changed: readonly string[], globs: readonly string[]) => {
  const res = matchers(globs);
  return changed.some((path) => matchesAny(path, res));
};

/** The mise binary: `MISE_BIN` when set, else `mise` on `PATH` (the agent environment links it). */
const miseBin = () => process.env.MISE_BIN ?? "mise";

/** One task run: where it runs, how long it may take, and where its log goes. */
export type TaskRun = {
  workspaceDir: string;
  task: string;
  timeoutS: number;
  /** Workspace-relative, reported as is. */
  log: string;
  /** Append to the log instead of replacing it, for a retry. */
  append?: boolean;
  /** A first line for the log, for example which attempt this is. */
  header?: string;
};

/**
 * Run `mise -C <workspace> run <task>`. The combined output streams to the log file; the result
 * carries its end. A timeout kills the whole process group (mise and the commands it started).
 */
export async function runMiseTask(run: TaskRun): Promise<CommandResult> {
  const logPath = join(run.workspaceDir, run.log);
  await mkdir(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: run.append ? "a" : "w" });
  const started = Date.now();
  let tail = "";
  const keep = (chunk: Buffer | string) => {
    log.write(chunk);
    tail = (tail + chunk.toString()).slice(-TAIL_MAX);
  };
  if (run.header) keep(`${run.header}\n`);
  const outcome = await new Promise<{ code: number | null; timedOut: boolean; error?: string }>((resolve) => {
    let child;
    try {
      // detached: the child leads its own process group, so a timeout reaches the commands mise started.
      child = spawn(miseBin(), ["-C", run.workspaceDir, "run", run.task], { cwd: run.workspaceDir, detached: true });
    } catch (e) {
      resolve({ code: null, timedOut: false, error: String(e) });
      return;
    }
    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    }, run.timeoutS * 1000);
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, error: String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
  if (outcome.error) keep(`\n${outcome.error}\n`);
  if (outcome.timedOut) keep(`\nwips: ${run.task} timed out after ${run.timeoutS}s\n`);
  await new Promise<void>((resolve) => log.end(resolve));
  const status = outcome.timedOut ? "timed_out" : outcome.code === 0 ? "passed" : "failed";
  return {
    status,
    exit_code: outcome.code,
    duration_s: Math.round((Date.now() - started) / 100) / 10,
    log: run.log,
    tail,
  };
}

/** How often setup runs before the job gives up, and the base wait between attempts. */
export const SETUP_ATTEMPTS = 3;
const SETUP_RETRY_DELAY_MS = 10_000;

const retryDelayMs = () => Number(process.env.WIPS_SETUP_RETRY_DELAY_MS ?? SETUP_RETRY_DELAY_MS);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run the dependency install, retrying a failure: downloads fail for reasons that pass (a GitHub
 * hiccup, a 500 from a registry). A deterministic failure costs two more quick runs. A timeout or a
 * missing mise binary (no exit code) is not retried. The waits grow linearly: 10 s, then 20 s.
 */
export async function runSetup(run: TaskRun, attempts = SETUP_ATTEMPTS, delayMs = retryDelayMs()): Promise<SetupResult> {
  let duration = 0;
  for (let attempt = 1; ; attempt++) {
    const result = await runMiseTask({
      ...run,
      append: attempt > 1,
      header: attempts > 1 ? `wips: ${run.task} attempt ${attempt} of ${attempts}` : undefined,
    });
    duration += result.duration_s;
    const retryable = result.status === "failed" && result.exit_code !== null && result.exit_code !== undefined;
    if (!retryable || attempt === attempts)
      return { ...result, duration_s: Math.round(duration * 10) / 10, attempts: attempt };
    await sleep(delayMs * attempt);
  }
}

/** Where the job keeps the clone sha of the last successful setup (gitignored `out/`). */
const setupHeadFile = (workspaceDir: string) => join(workspaceDir, "out", "checks", "setup-head");

/** The clone sha of the last successful setup, undefined before the first turn recorded one. */
export async function setupBase(workspaceDir: string): Promise<string | undefined> {
  try {
    return (await readFile(setupHeadFile(workspaceDir), "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Record a successful setup at a clone sha. */
export async function recordSetup(workspaceDir: string, sha: string): Promise<void> {
  const path = setupHeadFile(workspaceDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${sha}\n`);
}

/**
 * Whether setup must run: a path matching its globs changed since the last successful setup. A
 * base the clone no longer has (history rewritten and pruned) counts as changed.
 */
export async function setupNeeded(cloneDir: string, base: string, head: string, globs: readonly string[]): Promise<boolean> {
  if (base === head) return false;
  try {
    return anyMatch(await changedPaths(cloneDir, base, head), globs);
  } catch {
    return true;
  }
}

type MiseLsEntry = { version?: string; requested_version?: string; source?: { path?: string } };

/** Parse `mise ls --current --json`: one entry per binary and version, sorted by name. */
export function parseMiseLs(json: string): BinaryVersion[] {
  const parsed = JSON.parse(json) as Record<string, MiseLsEntry[]>;
  return Object.keys(parsed)
    .sort()
    .flatMap((binary) =>
      parsed[binary].map((e) => ({
        binary,
        version: e.version ?? "",
        requested: e.requested_version ?? "",
        source: e.source?.path ?? "",
      })),
    );
}

/** The binary versions mise resolves in the clone. A mise failure gives an empty list, not a failed turn. */
export async function currentBinaries(cloneDir: string): Promise<BinaryVersion[]> {
  try {
    // stdout only: mise prints warnings on stderr, which would break the JSON.
    const { stdout } = await execFileAsync(miseBin(), ["-C", cloneDir, "ls", "--current", "--json"], {
      cwd: cloneDir,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseMiseLs(stdout);
  } catch {
    return [];
  }
}

/** A log file name part for a check id. */
export const logName = (turn: number, id: string) => `out/checks/turn-${turn}-${id.replace(/[^A-Za-z0-9._-]+/g, "-")}.log`;
