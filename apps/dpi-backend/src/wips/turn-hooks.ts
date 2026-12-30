// The `wips-turn` extension: the hooks a WIPS turn needs in the conversation that runs it. Built per
// session in `openAgent` with a closure over the session's cwd, installed in the registry, and
// selected on the conversation by `startWipsJob` — nowhere else, so ordinary conversations never run
// them. It is a guardrail, not a sandbox (P3, D17).
//
//   section      the system prompt of a WIPS turn, in place of the playground's (`startWipsJob` drops that)
//   onYield      nudge an agent that finished a turn without committing, at most twice per turn
//   beforeTool   block `git commit --no-verify`, `git push`, `gh` writes, and recursive searches outside the
//                workspace on bash; under the turn's `review` policy also builds, tests, and linters
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  defineExtension,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Extension,
} from "@earendil-works/pi-durable";
import { headSubject } from "./workspace.js";

/** The extension that `startWipsJob` deselects on a WIPS conversation: its prompt and tools are for the demo. */
export const PLAYGROUND_EXTENSION = "playground";

/**
 * The system prompt of a WIPS turn. The turn's prompt (from WIPS) carries the task; this only sets how
 * the agent works: stay on the task, stay in the workspace, and spend tool calls on what the task needs.
 */
export const WIPS_TURN_SYSTEM_PROMPT = [
  "You are an agent working one turn of a WIPS workflow. The turn's prompt is the whole task: do what it asks, write the files it names at the paths it gives, then end your answer.",
  "Your working directory is the turn's git workspace. Read outside it only at a path the prompt names.",
  "Choose each tool call for what the task needs: read a file once, prefer one targeted search over several broad ones, and never search the home directory or a package cache.",
  "Never claim an action happened without using its tool.",
].join(" ");

/** The subject of an inbound commit a turn starts from: `materializeTurn` writes it. */
const INBOUND = /^turn (\d+): inbound$/;

/** How often the nudge may continue one turn's run. After that the turn reports `uncommitted`. */
const NUDGE_CAP = 2;

/**
 * The nudge counter lives in `<cwd>/out/nudges/turn-N`, not in `api.memo`: a hook's memo belongs to
 * the asking task and I did not verify that a memo written in one continuation is visible to the next
 * `onYield` of the same run. The file is on disk in the gitignored `out/` tree, so it survives a
 * restart and a test can read it.
 */
const nudgeFile = (cwd: string, turn: number) => join(cwd, "out", "nudges", `turn-${turn}`);

async function readNudges(cwd: string, turn: number): Promise<number> {
  try {
    return Number((await readFile(nudgeFile(cwd, turn), "utf8")).trim()) || 0;
  } catch {
    return 0;
  }
}

async function recordNudge(cwd: string, turn: number, count: number): Promise<void> {
  const path = nudgeFile(cwd, turn);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, String(count));
}

/** How a turn may use bash: `review` turns only read the code, so builds, tests, and linters are CI's. */
export type ToolPolicy = "any" | "review";

/**
 * The current turn's policy lives in `<cwd>/out/tool-policy`, written by the workflow's materialize phase
 * before the agent runs; the hook reads it per call. Same reason as the nudge file: the hook is built per
 * session and does not see the plan. A missing file is `any`.
 */
const policyFile = (cwd: string) => join(cwd, "out", "tool-policy");

export async function writeToolPolicy(cwd: string, policy: ToolPolicy): Promise<void> {
  const path = policyFile(cwd);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, policy);
}

export async function readToolPolicy(cwd: string): Promise<ToolPolicy> {
  try {
    return (await readFile(policyFile(cwd), "utf8")).trim() === "review" ? "review" : "any";
  } catch {
    return "any";
  }
}

const WIDE_SEARCH =
  "a recursive search outside the workspace (/, the home directory, system folders, or the Go module cache root) takes minutes and is blocked: search inside the workspace, or below a path the prompt gives (its Code facts)";
const REVIEW_BUILD =
  "this is a review turn: builds, tests, vet, and linters are left to the PR's CI, so read the code instead";

/** Shell words with quotes removed: enough to tell a search's paths from its pattern. */
function words(segment: string): string[] {
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/**
 * True when a recursive search (`find`, `grep -r`, `rg`, `ag`, `fd`) names a root outside the workspace,
 * unless that root lies below the Go module cache root (a module there is narrow enough). Relative roots
 * are the workspace. Without a `cwd`, only roots below the module cache pass.
 */
function wideSearch(segment: string, home: string, cwd?: string): boolean {
  const [tool, ...args] = words(segment.replace(/^sudo\s+/, ""));
  if (!tool || !["find", "grep", "egrep", "rg", "ag", "fd"].includes(tool)) return false;
  const options = args.filter((a) => a.startsWith("-"));
  if ((tool === "grep" || tool === "egrep") && !options.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive"))
    return false;
  let operands = args.filter((a) => !a.startsWith("-"));
  // grep, rg, ag, and fd take the pattern first, unless -e or -f gives it.
  const patternByOption = options.some((a) => /^-[a-zA-Z]*[ef]$/.test(a) || a.startsWith("--regexp"));
  if (tool !== "find" && !patternByOption) operands = operands.slice(1);
  const modRoot = join(home, "go", "pkg", "mod");
  const roots = operands
    .filter((a) => /^(\/|~|\$HOME|\$\{HOME\})/.test(a))
    .map((a) => (a.replace(/^(~|\$HOME|\$\{HOME\})/, home).replace(/\/+$/, "") || "/"));
  return roots.some(
    (root) =>
      !(cwd && (root === cwd || root.startsWith(`${cwd}/`))) && !root.startsWith(`${modRoot}/`),
  );
}

/**
 * A build, test, vet, or lint command at the start of a segment (after env assignments or `timeout N`):
 * what a review turn leaves to CI. Anchored, so `grep -n make file` is not a build.
 */
const BUILD_OR_TEST =
  /^(?:\w+=\S*\s+)*(?:timeout\s+\S+\s+)?(?:go\s+(?:build|test|vet|run|install|generate)\b|golangci-lint\b|make\b|tflint\b|terraform\s+(?:init|plan|apply|validate)\b)/;

/**
 * The bash commands a WIPS turn must not run. Returns the reason when the command is blocked:
 * a commit that skips the workspace hooks, a push (the workflow's caller owns remotes), a `gh`
 * write, a recursive search outside the workspace (`wideSearch`), and under the `review`
 * policy a build, test, or linter. Guardrail only: a guard that parses commands misses forms, and
 * that is accepted.
 */
export function blockedBash(
  command: string,
  policy: ToolPolicy = "any",
  home: string = homedir(),
  cwd?: string,
): string | undefined {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const s = segment.trim();
    if (wideSearch(s, home, cwd)) return WIDE_SEARCH;
    if (policy === "review" && BUILD_OR_TEST.test(s)) return REVIEW_BUILD;
    if (/\bgit\b/.test(s) && /\bcommit\b/.test(s) && (/--no-verify\b/.test(s) || /(^|\s)-n\b/.test(s)))
      return "git commit --no-verify is blocked: the workspace hooks must run on every commit";
    if (/\bgit\b\s+.*\bpush\b/.test(s))
      return "git push is blocked: the workflow's caller owns what is pushed";
    if (/\bgh\s+pr\s+(create|merge|review|comment|close|edit)\b/.test(s))
      return "gh pr writes are blocked: the workflow's caller owns the pull request";
    if (/\bgh\s+issue\s+(create|comment|close|edit)\b/.test(s))
      return "gh issue writes are blocked: the workflow's caller owns the issue";
    if (/\bgh\s+release\s+create\b/.test(s))
      return "gh release writes are blocked: the workflow's caller owns the release";
    if (/\bgh\s+api\b/.test(s)) {
      const writing =
        /-X\s*(POST|PUT|PATCH|DELETE)\b/.test(s) ||
        /--method\s+(POST|PUT|PATCH|DELETE)\b/.test(s) ||
        /(^|\s)-[fF]\b/.test(s) ||
        /--(raw-)?field\b/.test(s);
      if (writing) return "gh api writes are blocked: the workflow's caller owns the repository";
    }
  }
  return undefined;
}

/** The extension, built for one session's cwd. Install it in the registry; select it per conversation. */
export function createWipsTurnExtension(cwd: string): Extension {
  return defineExtension({
    name: "wips-turn",
    sections: [section("wips-turn", () => WIPS_TURN_SYSTEM_PROMPT, { tag: false })],
    hooks: [
      hook(GenerationTask, {
        onYield: async () => {
          const subject = await headSubject(cwd); // undefined outside a git repo: do nothing
          if (!subject) return undefined;
          const match = subject.match(INBOUND);
          if (!match) return undefined; // the agent committed: the turn stands
          const turn = Number(match[1]);
          const count = await readNudges(cwd, turn);
          if (count >= NUDGE_CAP) return undefined; // the cap: let the answer stand, collect reports uncommitted
          await recordNudge(cwd, turn, count + 1);
          return { kind: "continue", continue: `Commit the workspace to finish turn ${turn}` };
        },
      }),
      hook(ToolTask, {
        beforeTool: async (call) => {
          if (call.name !== "bash") return;
          const command = String((call.arguments as { command?: unknown }).command ?? "");
          const reason = blockedBash(command, await readToolPolicy(cwd), homedir(), cwd);
          return reason ? { block: reason } : undefined;
        },
      }),
    ],
  });
}
