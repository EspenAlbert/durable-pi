// Start, reset, finish, and ignore a PR's review, shared by the queue page and the My PRs page. A
// start and a reset run with the page's model and effort choice (blank: the WIPS defaults).
import { ref } from "vue";
import { notify } from "../client/store";
import { wips, type IgnoredPr } from "./api";
import { reviewRoute } from "./links";
import { choiceLabel, defaultChoice } from "./modelChoice";

type Busy = "assess" | "start" | "reset" | "done" | "ignore" | undefined;

/** `refresh` reloads the page's lists after an action. */
export function useReviewActions(refresh: () => Promise<unknown>) {
  /** Keyed by PR for a start or an ignore, by session for a reset or a done. */
  const busy = ref<Record<string, Busy>>({});
  // A ref, not reactive(): the page binds it with `v-model`, which replaces the whole value, and a
  // template cannot reassign a reactive() const, so the pick would never reach start or reset.
  const choice = ref(defaultChoice());
  const ignored = ref<IgnoredPr[]>([]);

  async function attempt(key: string, kind: Busy, label: string, action: () => Promise<unknown>) {
    busy.value[key] = kind;
    try {
      await action();
      await Promise.all([refresh(), refreshIgnored()]);
      return true;
    } catch (e) {
      notify(`${label}: ${(e as Error).message}`);
      return false;
    } finally {
      busy.value[key] = undefined;
    }
  }

  const startPr = (pr: string) =>
    attempt(pr, "start", pr, async () => {
      const result = await wips.start(pr, { ...choice.value });
      const text =
        result.status === "started"
          ? `${pr}: review started (turn ${result.turn ?? "?"}, ${choiceLabel(choice.value)}).`
          : `${pr}: ${result.status}.`;
      notify(text, { href: reviewRoute(result.session), label: "Open review" });
    });

  /** Delete the review and start it again from turn 1, with the page's model and effort. */
  async function reset(review: { session: string; pr: string }) {
    const ok = window.confirm(
      `Reset the review of ${review.pr} (${choiceLabel(choice.value)})?\n\n` +
        "This archives its durable-pi session (stopping a running turn) and removes its findings, " +
        "turns and its workspace, PR clone included; your labels are kept aside. Then a new review " +
        "starts at turn 1 (the clone and installs run again).",
    );
    if (!ok) return false;
    return attempt(review.session, "reset", review.pr, async () => {
      const result = await wips.reset(review.session, { ...choice.value });
      notify(
        `${review.pr}: reset; review ${result.started.status} (turn ${result.started.turn ?? "?"}).`,
        {
          href: reviewRoute(result.started.session),
          label: "Open review",
        },
      );
    });
  }

  /** No more turns: archive the dpi session and the workspace, keep the findings and labels. */
  async function done(review: { session: string; pr: string }) {
    const ok = window.confirm(
      `Mark the review of ${review.pr} done?\n\n` +
        "This archives its durable-pi session and removes its workspace. The findings and your " +
        "labels stay for the weekly report. WIPS also does this when the PR merges or closes.",
    );
    if (!ok) return false;
    return attempt(review.session, "done", review.pr, async () => {
      const result = await wips.done(review.session);
      notify(
        `${review.pr}: ${result.reason || "done"}; workspace ${result.workspace ? "removed" : "was gone"}.`,
      );
    });
  }

  /** Hide a PR from the lists until it is un-ignored; a review it has is finished like Done. */
  const ignore = (pr: string) =>
    attempt(pr, "ignore", pr, async () => {
      await wips.ignore(pr);
      notify(`${pr}: ignored. Un-ignore it under "Ignored PRs".`);
    });

  const unignore = (item: IgnoredPr) =>
    attempt(item._id, "ignore", item._id, async () => {
      await wips.unignore(item.repo, item.pr_number);
      notify(`${item.repo}#${item.pr_number}: no longer ignored.`);
    });

  async function refreshIgnored() {
    try {
      ignored.value = (await wips.ignored()).ignored;
    } catch {
      // the list stays as it was; the actions report their own errors
    }
  }

  return { busy, choice, ignored, startPr, reset, done, ignore, unignore, refreshIgnored };
}
