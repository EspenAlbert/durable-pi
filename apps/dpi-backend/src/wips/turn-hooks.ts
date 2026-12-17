// The `wips-turn` extension: the hooks a WIPS turn needs in the conversation that runs it. Built per
// session in `openAgent` with a closure over the session's cwd, installed in the registry, and
// selected on the conversation by `startWipsJob` — nowhere else, so ordinary conversations never run
// them. It is a guardrail, not a sandbox (P3, D17).
//
//   onYield      nudge an agent that finished a turn without committing, at most twice per turn
//   beforeTool   block `git commit --no-verify`, `git push` and `gh` write commands on bash
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  defineExtension,
  GenerationTask,
  hook,
  ToolTask,
  type Extension,
} from "@earendil-works/pi-durable";
import { headSubject } from "./workspace.js";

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

/**
 * The bash commands a WIPS turn must not run. Returns the reason when the command is blocked:
 * a commit that skips the workspace hooks, a push (the workflow's caller owns remotes), or a `gh`
 * write. Guardrail only: a guard that parses commands misses forms, and that is accepted.
 */
export function blockedBash(command: string): string | undefined {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const s = segment.trim();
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
        beforeTool: (call) => {
          if (call.name !== "bash") return;
          const command = String((call.arguments as { command?: unknown }).command ?? "");
          const reason = blockedBash(command);
          return reason ? { block: reason } : undefined;
        },
      }),
    ],
  });
}
