// The collapsed transcript row's subject: the argument that tells tool calls apart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inputText, toolSubject } from "../apps/dpi-playground-fe/src/client/toolSubject.ts";

test("a file tool shows its path, marked for a left cut, with a read's line range", () => {
  const path = "terraform-provider-mongodbatlas/examples/stream/main.tf";
  assert.deepEqual(toolSubject({ path }), { text: path, path: true });
  assert.deepEqual(toolSubject({ path, offset: 120, limit: 80 }), {
    text: `${path}:120-199`,
    path: true,
  });
});

test("a shell command drops the cd-into-the-clone prefix and the 2>&1 noise", () => {
  const command =
    "cd terraform-provider-mongodbatlas 2>&1 && grep -n X internal/*.go 2>&1 | head -5";
  assert.deepEqual(toolSubject({ command }), {
    text: "grep -n X internal/*.go | head -5",
    path: false,
  });
  assert.equal(toolSubject({ command: "ls\npwd" }).text, "ls …", "only the first line");
});

test("a search shows its pattern and where; no arguments show nothing", () => {
  assert.equal(toolSubject({ pattern: "TODO", path: "src" }).text, "TODO  in src");
  assert.equal(toolSubject({}).text, "");
  assert.equal(toolSubject(undefined).text, "");
});

test("the input is key: value lines when flat, JSON when nested", () => {
  assert.equal(inputText({ command: "ls", timeout: 5 }), "command: ls\ntimeout: 5");
  assert.equal(inputText({ edits: [{ a: 1 }] }), JSON.stringify({ edits: [{ a: 1 }] }, null, 2));
});
