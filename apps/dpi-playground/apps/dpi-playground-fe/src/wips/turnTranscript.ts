// The turn-transcript page's model: a review conversation split into its turns, and a turn's
// prompt split into its sections. Pure functions over the SDK's transcript items, so the page
// only renders and the splitting is tested on its own.
import type { TranscriptItem } from "@sdk/transcript";

/** One review turn in the conversation: its prompt (when the plan ran one) and what followed. */
export interface TurnSegment {
  turn: number;
  /** The prompt the job submitted for the turn; undefined for a skipped or stopped turn. */
  prompt?: string;
  /** Where the prompt sits in `items`, so the page can fold it in place. */
  promptIndex?: number;
  /** Every item of the turn, oldest first: the workflow's step lines, the agent's answers, its tool calls. */
  items: TranscriptItem[];
}

/** One `## ` section of a prompt; `title` is empty for the text before the first heading. */
export interface PromptSection {
  title: string;
  body: string;
}

/** The kind of the workflow's step entries (dpi-backend `wips/workflow.ts`). */
const STEP = "wips.step";
const STEP_TURN = /^Turn (\d+):/;

const stepTurn = (item: TranscriptItem): number | undefined => {
  if (item.kind !== "event" || item.entryKind !== STEP) return undefined;
  const match = STEP_TURN.exec(item.text);
  return match ? Number(match[1]) : undefined;
};

/**
 * Split the conversation into turns. A turn starts at its first step line (`Turn N: waiting for
 * WIPS to reserve the turn.`) and ends where a step line of another turn starts. The turn's
 * prompt is its first user message, which the page shows folded above the turn's trace, so it is
 * left out of the trace itself. Items before the first step line belong to no turn.
 */
export function splitTurns(items: readonly TranscriptItem[]): TurnSegment[] {
  const turns: TurnSegment[] = [];
  let current: TurnSegment | undefined;
  for (const item of items) {
    const turn = stepTurn(item);
    if (turn !== undefined && turn !== current?.turn) {
      current = turns.find((t) => t.turn === turn);
      if (!current) {
        current = { turn, items: [] };
        turns.push(current);
      }
    }
    if (!current) continue;
    if (item.kind === "user" && current.prompt === undefined) {
      current.prompt = item.text;
      current.promptIndex = current.items.length;
    }
    current.items.push(item);
  }
  return turns.sort((a, b) => a.turn - b.turn);
}

/**
 * The top-level sections of the review and follow-up prompts (py-play
 * `review_kit/prompts.py`, and the reviewer note in `wips/peer_review/workflow.py`).
 * Only these split a prompt: the lens and assessment bodies carry their own `## ` headings
 * (`What matters here`), which stay inside their section. A prompt with none of them splits on
 * every `## ` heading.
 */
export const PROMPT_SECTIONS = [
  "PR",
  "The diff",
  "The new commits",
  "Earlier findings",
  "Earlier threads",
  "Assessments",
  "Code facts",
  "Lenses",
  "Output",
  "Note from the reviewer",
] as const;

const HEADING = /^## (.+?)\s*$/;
const FENCE = /^\s*(```|~~~)/;

const known = (title: string) =>
  PROMPT_SECTIONS.some((name) => name.toLowerCase() === title.toLowerCase());

/** Split a prompt into its `## ` sections, ignoring headings inside fenced code blocks. */
export function promptSections(prompt: string): PromptSection[] {
  const lines = prompt.split("\n");
  const headings: { index: number; title: string }[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (FENCE.test(line)) fenced = !fenced;
    const match = fenced ? null : HEADING.exec(line);
    if (match) headings.push({ index, title: match[1] });
  });
  const anyKnown = headings.some((h) => known(h.title));
  const splits = anyKnown ? headings.filter((h) => known(h.title)) : headings;

  const sections: PromptSection[] = [];
  const body = (from: number, to: number) => lines.slice(from, to).join("\n").trim();
  const intro = body(0, splits[0]?.index ?? lines.length);
  if (intro) sections.push({ title: "", body: intro });
  splits.forEach((split, i) => {
    const end = splits[i + 1]?.index ?? lines.length;
    sections.push({ title: split.title, body: body(split.index + 1, end) });
  });
  return sections;
}
