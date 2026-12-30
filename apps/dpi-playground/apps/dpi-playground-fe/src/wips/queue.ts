// The review queue, shared by the queue view and the hub sidebar's open count. It refetches every
// minute while any component uses it, and a view can refresh it at once after an action.
import { onBeforeUnmount, onMounted, ref } from "vue";
import { wips, type QueueItem } from "./api";

export const queue = ref<QueueItem[]>([]);
export const queueError = ref("");
export const queueLoaded = ref(false);

let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export async function refreshQueue() {
  try {
    queue.value = (await wips.queue()).queue;
    queueError.value = "";
  } catch (e) {
    queueError.value = (e as Error).message;
  } finally {
    queueLoaded.value = true;
  }
}

/** Keep the queue fresh while the calling component is mounted. */
export function useQueue(intervalMs = 60_000) {
  onMounted(() => {
    if (users++ === 0) {
      void refreshQueue();
      timer = setInterval(() => void refreshQueue(), intervalMs);
    }
  });
  onBeforeUnmount(() => {
    if (--users === 0) clearInterval(timer);
  });
  return { queue, queueError, queueLoaded, refreshQueue };
}

/** The first queued session other than `except`, for the review page's "next". */
export function nextSession(except?: string) {
  return queue.value.find((item) => item.session !== except)?.session;
}
