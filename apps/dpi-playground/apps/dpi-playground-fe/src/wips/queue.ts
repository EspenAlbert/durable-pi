// The review queue, shared by the pages and the top bar's open counts. It splits into the reviews
// of my own PRs and of others'. It refetches every minute while any component uses it, and a view
// can refresh it at once after an action.
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { wips, type QueueItem } from "./api";

export const queue = ref<QueueItem[]>([]);
export const queueError = ref("");
export const queueLoaded = ref(false);
const viewer = ref("");

export const isMine = (author: string) => author === viewer.value;
export const myQueue = computed(() => queue.value.filter((item) => isMine(item.author)));
export const peerQueue = computed(() => queue.value.filter((item) => !isMine(item.author)));

let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export async function refreshQueue() {
  try {
    const response = await wips.queue();
    viewer.value = response.viewer;
    queue.value = response.queue;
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

/** The first queued session other than `except` on the same side of the split, for "next". */
export function nextSession(except: string, mine: boolean) {
  const side = mine ? myQueue.value : peerQueue.value;
  return side.find((item) => item.session !== except)?.session;
}
