// Key bindings for the review pages. A binding is one key (`j`) or a two-key sequence (`r 1`):
// the first key of a sequence waits for the second. Keys typed into a field never trigger, except
// the bindings listed in `inFields` (for example `Enter` to post an edited message).
import { onBeforeUnmount, onMounted, ref } from "vue";

export type KeyMap = Record<string, (e: KeyboardEvent) => void>;

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

export function useKeys(bindings: () => KeyMap, inFields: () => KeyMap = () => ({})) {
  /** The first key of a sequence while it waits for the second, for a hint on the page. */
  const pending = ref("");
  function onKey(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (typing(e.target)) {
      const handler = inFields()[e.key];
      if (handler) handler(e);
      return;
    }
    const map = bindings();
    const combo = pending.value ? `${pending.value} ${e.key}` : e.key;
    const handler = map[combo];
    if (handler) {
      e.preventDefault();
      pending.value = "";
      handler(e);
      return;
    }
    if (!pending.value && Object.keys(map).some((k) => k.startsWith(`${e.key} `))) {
      e.preventDefault();
      pending.value = e.key;
      return;
    }
    pending.value = "";
  }
  onMounted(() => document.addEventListener("keydown", onKey));
  onBeforeUnmount(() => document.removeEventListener("keydown", onKey));
  return { pending };
}
