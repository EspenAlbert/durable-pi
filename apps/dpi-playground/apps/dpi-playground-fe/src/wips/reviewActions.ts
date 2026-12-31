// Start and delete a PR's review, shared by the queue page and the My PRs page.
import { ref } from "vue";
import { notify } from "../client/store";
import { wips } from "./api";
import { reviewRoute } from "./links";

/** `refresh` reloads the page's lists after an action; `deleted` gets the PR of a removed review. */
export function useReviewActions(refresh: () => Promise<unknown>, deleted?: (pr: string) => void) {
  const busy = ref<Record<string, "assess" | "start" | undefined>>({});
  const deleting = ref<Record<string, boolean>>({});

  async function startPr(pr: string) {
    busy.value[pr] = "start";
    try {
      const result = await wips.start(pr);
      const text =
        result.status === "started"
          ? `${pr}: review started (turn ${result.turn ?? "?"}).`
          : `${pr}: ${result.status}.`;
      notify(text, { href: reviewRoute(result.session), label: "Open review" });
      await refresh();
      return true;
    } catch (e) {
      notify(`${pr}: ${(e as Error).message}`);
      return false;
    } finally {
      busy.value[pr] = undefined;
    }
  }

  /** Every row with a review deletes it: the queue rows, the requests and my PRs with a session, all reviews. */
  async function remove(review: { session: string; pr: string }) {
    const ok = window.confirm(
      `Delete the review of ${review.pr}?\n\n` +
        "This archives its durable-pi session (stopping a running turn) and removes its findings, " +
        "turns and its workspace, PR clone included. Your labels are kept aside and eval cases stay. " +
        "Start the PR again to review it from turn 1 (the clone and installs run again).",
    );
    if (!ok) return;
    deleting.value[review.session] = true;
    try {
      const result = await wips.deleteReview(review.session);
      const archived = result.dpi_sessions.length
        ? `archived ${result.dpi_sessions.length} durable-pi session(s)`
        : "no durable-pi session to archive";
      const workspace = result.workspace ? "workspace removed" : "no workspace";
      notify(`${review.pr} deleted: ${archived}, ${workspace}, ${result.turns} turns removed.`);
      deleted?.(review.pr);
      await refresh();
    } catch (e) {
      notify(`${review.pr}: ${(e as Error).message}`);
    } finally {
      deleting.value[review.session] = false;
    }
  }

  return { busy, deleting, startPr, remove };
}
