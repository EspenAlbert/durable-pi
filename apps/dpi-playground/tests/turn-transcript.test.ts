// The turn-transcript page: a review conversation split into turns, a prompt into its sections.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptItem } from "../../dpi-sdk/src/transcript.ts";
import { promptSections, splitTurns } from "../apps/dpi-playground-fe/src/wips/turnTranscript.ts";

let id = 0;
const step = (text: string): TranscriptItem => ({
  kind: "event",
  id: ++id,
  entryKind: "wips.step",
  text,
});
const user = (text: string): TranscriptItem => ({ kind: "user", id: ++id, text });
const assistant = (text: string): TranscriptItem => ({
  kind: "assistant",
  id: ++id,
  streaming: false,
  blocks: [{ type: "text", text }],
});

test("each turn starts at its first step line and takes its first user message as the prompt", () => {
  const items = [
    user("a message before any turn"),
    step("Turn 1: waiting for WIPS to reserve the turn."),
    step("Turn 1: the plan writes 0 file(s)."),
    user("review prompt 1"),
    assistant("looking"),
    step("Turn 1: reported to WIPS: answered."),
    step("Turn 2: waiting for WIPS to reserve the turn."),
    step("Turn 2: the plan says skip."),
    step("Turn 3: waiting for WIPS to reserve the turn."),
    user("follow-up prompt"),
    assistant("done"),
  ];
  const turns = splitTurns(items);
  assert.deepEqual(
    turns.map((t) => [t.turn, t.prompt, t.items.length]),
    [
      [1, "review prompt 1", 5],
      [2, undefined, 2],
      [3, "follow-up prompt", 3],
    ],
  );
  // The prompt stays in the trace, so the page can fold it where it was submitted.
  assert.equal(turns[0].promptIndex, 2);
  assert.equal(turns[0].items[turns[0].promptIndex!].kind, "user");
  assert.equal(turns[1].promptIndex, undefined);
  // A turn's steps are the trace's event lines, in order.
  assert.deepEqual(
    turns[1].items.map((i) => i.text),
    ["Turn 2: waiting for WIPS to reserve the turn.", "Turn 2: the plan says skip."],
  );
});

test("a prompt splits on its known sections; a lens's own headings stay inside Lenses", () => {
  const prompt = [
    "You are reviewing a pull request.",
    "",
    "## PR",
    "",
    "Title: add a thing",
    "",
    "## Lenses",
    "",
    "### provider-base",
    "",
    "## What matters here",
    "",
    "- a bullet",
    "",
    "## Output",
    "",
    "```json",
    "## not a heading",
    "```",
  ].join("\n");
  const sections = promptSections(prompt);
  assert.deepEqual(
    sections.map((s) => s.title),
    ["", "PR", "Lenses", "Output"],
  );
  assert.match(sections[2].body, /## What matters here/);
  assert.match(sections[3].body, /## not a heading/);
});

test("a prompt without known sections splits on every heading", () => {
  assert.deepEqual(
    promptSections("## One\n\nfirst\n\n## Two\n\nsecond").map((s) => [s.title, s.body]),
    [
      ["One", "first"],
      ["Two", "second"],
    ],
  );
});
