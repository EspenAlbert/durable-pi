import { createApp } from "vue";
import Root from "./Root.vue";
import { router } from "./router";
import "./style.css";
import "./network.css";
import "./jobs.css";
import "./extensions.css";
import "./wips/review.css";

// A rebuild replaces the hashed chunks, so a tab opened before it asks for a chunk that is gone.
// Load the target page fresh once; the reload fetches the new index and its chunks. The session
// flag stops a loop when the chunk is missing for another reason.
const RELOADED = "dpi-chunk-reload";
router.onError((error, to) => {
  const missingChunk = /dynamically imported module|Importing a module script failed/i.test(
    String((error as Error)?.message ?? error),
  );
  if (!missingChunk || sessionStorage.getItem(RELOADED) === to.fullPath) {
    console.error(error);
    return;
  }
  sessionStorage.setItem(RELOADED, to.fullPath);
  window.location.assign(to.fullPath);
});
router.afterEach(() => sessionStorage.removeItem(RELOADED));

createApp(Root).use(router).mount("#app");
