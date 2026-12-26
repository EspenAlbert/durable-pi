// The repo-check runner's plain functions: globs, the scope hash, setup triggers, the mise task run,
// and `mise ls` parsing. No server; git runs in temp directories, mise is a fake script.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  anyMatch,
  changedPaths,
  globToRegExp,
  listTree,
  parseMiseLs,
  recordSetup,
  runMiseTask,
  runSetup,
  scopeHash,
  setupBase,
  setupNeeded,
} from "../src/wips/repo-checks.js";

const shell = promisify(execFile);

/** Each case was checked against Python's `PurePosixPath.full_match`, which the spawner uses. */
const GLOB_CASES: [string, string, boolean][] = [
  ["a.py", "**/*.py", true],
  ["x/y/a.py", "**/*.py", true],
  ["a.py", "*.py", true],
  ["x/a.py", "*.py", false],
  ["x/y", "**", true],
  ["x", "**", true],
  ["x/y", "x/**", true],
  ["x", "x/**", false],
  ["a/b", "a/**/b", true],
  ["a/x/y/b", "a/**/b", true],
  ["ab", "a?", true],
  ["a/b", "a?b", false],
  [".hidden", "*", true],
  ["src/a.test.ts", "src/**/*.test.ts", true],
  ["srcx/a.py", "src/**", false],
  ["a.py", "**/**/*.py", true],
  ["a+b(c).py", "a+b(c).py", true],
  ["a/b.py", "**/b.py", true],
];

test("globs match whole paths like Python's full_match", () => {
  for (const [path, glob, expected] of GLOB_CASES)
    assert.equal(globToRegExp(glob).test(path), expected, `${path} ~ ${glob}`);
});

/** A temp git repo with helpers to write files and commit. */
async function repo() {
  const root = await mkdtemp(join(tmpdir(), "dpi-checks-"));
  const g = (...args: string[]) => shell("git", ["-C", root, ...args]);
  await shell("git", ["init", "-q", "-b", "main", root]);
  await g("config", "user.email", "t@example.com");
  await g("config", "user.name", "T");
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    await g("add", "-A");
    await g("commit", "-q", "-m", message);
    return (await g("rev-parse", "HEAD")).stdout.trim();
  };
  return { root, g, commit, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const CODE = { paths: ["**"], globs: ["**/*.py", "pyproject.toml"], command: "just test" };
const ANY = { paths: ["**"], globs: [], command: "just pre-push" };

const hashAt = async (root: string, check: typeof CODE, ref = "HEAD") => scopeHash(await listTree(root, ref), check);

test("a docs-only commit keeps the scope: code hash and changes the scope: any hash", async () => {
  const r = await repo();
  try {
    await r.commit({ "src/a.py": "x = 1\n", "README.md": "# a\n", "pyproject.toml": "[project]\n" }, "base");
    const code = await hashAt(r.root, CODE);
    const any = await hashAt(r.root, ANY);
    await r.commit({ "README.md": "# a, now documented\n" }, "docs");
    assert.equal(await hashAt(r.root, CODE), code, "no code file changed");
    assert.notEqual(await hashAt(r.root, ANY), any, "scope any covers the README");
    await r.commit({ "src/a.py": "x = 2\n" }, "code");
    assert.notEqual(await hashAt(r.root, CODE), code, "a code change changes it");
  } finally {
    await r.cleanup();
  }
});

test("a rebase that changes no code in scope keeps the hash", async () => {
  // A rebase replays the same code change on a newer base; build both commits from the same content.
  const r = await repo();
  try {
    const base = await r.commit({ "src/a.py": "x = 1\n", "README.md": "# a\n" }, "base");
    await r.commit({ "src/a.py": "x = 2\n" }, "feature");
    const before = await hashAt(r.root, CODE);
    await r.g("checkout", "-q", "-b", "rebased", base);
    await r.commit({ "README.md": "# a, upstream docs\n" }, "upstream docs");
    await r.commit({ "src/a.py": "x = 2\n" }, "feature, replayed");
    assert.equal(await hashAt(r.root, CODE), before, "same code, different history");
  } finally {
    await r.cleanup();
  }
});

test("the command is part of the hash", async () => {
  const r = await repo();
  try {
    await r.commit({ "src/a.py": "x = 1\n" }, "base");
    const entries = await listTree(r.root);
    assert.notEqual(scopeHash(entries, CODE), scopeHash(entries, { ...CODE, command: "just test -x" }));
  } finally {
    await r.cleanup();
  }
});

test("the tree is sorted by path bytes and keeps paths with spaces", async () => {
  const r = await repo();
  try {
    await r.commit({ "b c.py": "", "a/z.py": "", "a.py": "" }, "base");
    assert.deepEqual((await listTree(r.root)).map((e) => e.path), ["a.py", "a/z.py", "b c.py"]);
  } finally {
    await r.cleanup();
  }
});

test("setup re-runs only when a changed path matches its globs", async () => {
  const r = await repo();
  try {
    const first = await r.commit({ "uv.lock": "1\n", "src/a.py": "" }, "base");
    const docs = await r.commit({ "README.md": "x\n" }, "docs");
    assert.equal(anyMatch(await changedPaths(r.root, first, docs), ["uv.lock"]), false);
    const lock = await r.commit({ "uv.lock": "2\n" }, "lock");
    assert.equal(anyMatch(await changedPaths(r.root, docs, lock), ["uv.lock"]), true);
  } finally {
    await r.cleanup();
  }
});

test("mise ls --current --json becomes one binary version per entry", () => {
  const json = JSON.stringify({
    uv: [{ version: "0.14.0", requested_version: "0.14.0", source: { path: "/b/agent-binaries.toml" } }],
    go: [{ version: "1.26.4", requested_version: "1.26", source: { path: "/w/mise.toml" } }],
  });
  assert.deepEqual(parseMiseLs(json), [
    { binary: "go", version: "1.26.4", requested: "1.26", source: "/w/mise.toml" },
    { binary: "uv", version: "0.14.0", requested: "0.14.0", source: "/b/agent-binaries.toml" },
  ]);
});

/** A fake mise: `mise -C <dir> run <task>` behaves by task name. */
const FAKE_MISE = `#!/bin/sh
task="$4"
case "$task" in
  pass) echo "all good"; exit 0 ;;
  fail) echo "line 1"; echo "boom" >&2; exit 3 ;;
  slow) echo "starting"; sleep 30 & wait ;;
  flaky)
    # Fails with a 500 until its second run; the counter lives in the -C directory.
    n=$(cat "$2/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$2/count"
    [ "$n" -ge 2 ] && { echo "installed"; exit 0; }
    echo "error: 500 Internal Server Error"; exit 1 ;;
esac
exit 9
`;

async function withFakeMise(fn: (workspaceDir: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "dpi-mise-"));
  const bin = join(root, "mise");
  await writeFile(bin, FAKE_MISE);
  await chmod(bin, 0o755);
  const previous = process.env.MISE_BIN;
  process.env.MISE_BIN = bin;
  try {
    await fn(root);
  } finally {
    if (previous === undefined) delete process.env.MISE_BIN;
    else process.env.MISE_BIN = previous;
    await rm(root, { recursive: true, force: true });
  }
}

test("a passing task reports passed and writes its log", async () => {
  await withFakeMise(async (dir) => {
    const result = await runMiseTask({ workspaceDir: dir, task: "pass", timeoutS: 10, log: "out/checks/turn-1-pass.log" });
    assert.equal(result.status, "passed");
    assert.equal(result.exit_code, 0);
    assert.equal(await readFile(join(dir, "out/checks/turn-1-pass.log"), "utf8"), "all good\n");
  });
});

test("a failing task reports failed with its exit code and the output tail", async () => {
  await withFakeMise(async (dir) => {
    const result = await runMiseTask({ workspaceDir: dir, task: "fail", timeoutS: 10, log: "out/checks/f.log" });
    assert.equal(result.status, "failed");
    assert.equal(result.exit_code, 3);
    assert.match(result.tail, /line 1[\s\S]*boom/);
  });
});

test("a task over its timeout is killed with its children and reports timed_out", async () => {
  await withFakeMise(async (dir) => {
    const started = Date.now();
    const result = await runMiseTask({ workspaceDir: dir, task: "slow", timeoutS: 1, log: "out/checks/s.log" });
    assert.equal(result.status, "timed_out");
    assert.ok(Date.now() - started < 10_000, "the sleeping child did not keep it alive");
    assert.match(result.tail, /timed out after 1s/);
  });
});

test("a missing mise binary reports failed, not a crash", async () => {
  const previous = process.env.MISE_BIN;
  process.env.MISE_BIN = "/nonexistent/mise";
  const dir = await mkdtemp(join(tmpdir(), "dpi-mise-"));
  try {
    const result = await runMiseTask({ workspaceDir: dir, task: "pass", timeoutS: 5, log: "out/x.log" });
    assert.equal(result.status, "failed");
    assert.match(result.tail, /ENOENT/);
  } finally {
    if (previous === undefined) delete process.env.MISE_BIN;
    else process.env.MISE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup retries a flaky failure and reports the attempts", async () => {
  await withFakeMise(async (dir) => {
    const result = await runSetup({ workspaceDir: dir, task: "flaky", timeoutS: 10, log: "out/checks/setup.log" }, 3, 0);
    assert.equal(result.status, "passed");
    assert.equal(result.attempts, 2);
    const log = await readFile(join(dir, "out/checks/setup.log"), "utf8");
    assert.match(log, /attempt 1 of 3[\s\S]*500 Internal Server Error[\s\S]*attempt 2 of 3[\s\S]*installed/, "one log, both attempts");
  });
});

test("setup gives up after three failed attempts", async () => {
  await withFakeMise(async (dir) => {
    const result = await runSetup({ workspaceDir: dir, task: "fail", timeoutS: 10, log: "out/checks/setup.log" }, 3, 0);
    assert.equal(result.status, "failed");
    assert.equal(result.attempts, 3);
    assert.match(result.tail, /attempt 3 of 3/);
  });
});

test("setup does not retry a timeout", async () => {
  await withFakeMise(async (dir) => {
    const result = await runSetup({ workspaceDir: dir, task: "slow", timeoutS: 1, log: "out/checks/setup.log" }, 3, 0);
    assert.equal(result.status, "timed_out");
    assert.equal(result.attempts, 1);
  });
});

test("setup does not retry a missing mise binary", async () => {
  const previous = process.env.MISE_BIN;
  process.env.MISE_BIN = "/nonexistent/mise";
  const dir = await mkdtemp(join(tmpdir(), "dpi-mise-"));
  try {
    const result = await runSetup({ workspaceDir: dir, task: "pass", timeoutS: 5, log: "out/x.log" }, 3, 0);
    assert.equal(result.attempts, 1);
  } finally {
    if (previous === undefined) delete process.env.MISE_BIN;
    else process.env.MISE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the setup base is the last recorded sha", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dpi-setup-"));
  try {
    assert.equal(await setupBase(dir), undefined);
    await recordSetup(dir, "abc123");
    assert.equal(await setupBase(dir), "abc123");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup is needed when a matching path changed since the base, or the base is unknown", async () => {
  const r = await repo();
  try {
    const base = await r.commit({ "uv.lock": "1\n" }, "base");
    const docs = await r.commit({ "README.md": "x\n" }, "docs");
    const lock = await r.commit({ "uv.lock": "2\n" }, "lock");
    assert.equal(await setupNeeded(r.root, base, base, ["uv.lock"]), false, "same sha");
    assert.equal(await setupNeeded(r.root, base, docs, ["uv.lock"]), false, "only docs changed");
    assert.equal(await setupNeeded(r.root, base, lock, ["uv.lock"]), true, "the lockfile changed since the base");
    assert.equal(await setupNeeded(r.root, "0".repeat(40), lock, ["uv.lock"]), true, "an unknown base");
  } finally {
    await r.cleanup();
  }
});
