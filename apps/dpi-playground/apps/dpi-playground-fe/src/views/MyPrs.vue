<script setup lang="ts">
// The reviews of my own PRs that need me, then my open PRs, drafts included. A PR is listed only: a
// review starts when I start it. Searches GitHub on open and then as often as WIPS says.
import { onBeforeUnmount, onMounted, ref, watch, watchEffect } from "vue";
import { ExternalLink, Play, Trash2 } from "lucide-vue-next";
import NeedsMe from "../components/NeedsMe.vue";
import WipsShell from "../components/WipsShell.vue";
import { wips, type MyPr } from "../wips/api";
import { prUrl, reviewRoute } from "../wips/links";
import { myQueue, useQueue } from "../wips/queue";
import { useReviewActions } from "../wips/reviewActions";

const myPrs = ref<MyPr[]>([]);
const error = ref("");
const loaded = ref(false);
const refreshing = ref(false);
const reloadSeconds = ref(900); // until the first answer carries the configured value
const { refreshQueue } = useQueue();

async function refresh() {
  refreshing.value = true;
  try {
    const list = await wips.myPrs();
    myPrs.value = list.prs;
    reloadSeconds.value = list.reload_seconds;
    loaded.value = true;
    error.value = "";
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    refreshing.value = false;
  }
}

const refreshAll = () => Promise.all([refresh(), refreshQueue()]);
const { busy, deleting, startPr, remove } = useReviewActions(refreshAll);

let timer: ReturnType<typeof setInterval>;
function schedule() {
  clearInterval(timer);
  timer = setInterval(() => void refresh(), reloadSeconds.value * 1000);
}
watch(reloadSeconds, schedule);
onMounted(() => {
  void refresh();
  schedule();
});
onBeforeUnmount(() => {
  clearInterval(timer);
  document.title = "Durable Pi | Network";
});
watchEffect(() => {
  document.title = myQueue.value.length ? `(${myQueue.value.length}) My PRs` : "My PRs";
});
</script>

<template>
  <WipsShell title="My PRs">
    <NeedsMe
      :items="myQueue"
      :deleting="deleting"
      :refreshing="refreshing"
      @refresh="refreshAll"
      @remove="remove"
    />

    <section class="wips-section">
      <header class="wips-section-head">
        <h1>My pull requests</h1>
        <span class="muted">drafts included, never auto started</span>
      </header>
      <p v-if="error" class="wips-error">{{ error }}</p>
      <p v-else-if="!loaded" class="muted">Loading…</p>
      <p v-else-if="!myPrs.length" class="muted">You have no open pull request.</p>
      <ul class="wips-rows">
        <li v-for="mine in myPrs" :key="mine.pr" class="wips-row wips-request">
          <div class="wips-row-main">
            <a :href="prUrl(mine.repo, mine.pr_number)" target="_blank" rel="noopener"
              ><strong>{{ mine.title }}</strong> <ExternalLink :size="14"
            /></a>
            <span class="muted">{{ mine.pr }}</span>
          </div>
          <span v-if="mine.draft" class="wips-badge">draft</span>
          <template v-if="mine.has_session">
            <RouterLink class="secondary" :to="reviewRoute(mine.session)">Open review</RouterLink>
            <button
              class="secondary danger"
              :disabled="deleting[mine.session]"
              title="Archive the durable-pi session and remove the review and its workspace"
              @click="remove(mine)"
            >
              <Trash2 :size="15" />{{ deleting[mine.session] ? "Deleting…" : "Delete" }}
            </button>
          </template>
          <button
            v-else
            class="primary small"
            :disabled="!!busy[mine.pr]"
            @click="startPr(mine.pr)"
          >
            <Play :size="16" />{{ busy[mine.pr] === "start" ? "Starting…" : "Start review" }}
          </button>
        </li>
      </ul>
    </section>
  </WipsShell>
</template>
