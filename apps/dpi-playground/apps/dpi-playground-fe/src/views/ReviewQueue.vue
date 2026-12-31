<script setup lang="ts">
// The queue: others' PRs with findings that need me, the open review requests WIPS polled, and
// every review session, each with a delete. The tab title carries the open count; the lists refetch
// every minute. That reads WIPS only: GitHub is polled on open and by "Check GitHub".
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from "vue";
import { ExternalLink, Play, RefreshCw, ScanSearch, Trash2 } from "lucide-vue-next";
import NeedsMe from "../components/NeedsMe.vue";
import WipsShell from "../components/WipsShell.vue";
import { notify } from "../client/store";
import { wips, type ReviewRequest, type ReviewSummary } from "../wips/api";
import { age } from "../wips/format";
import { parsePr, prUrl, reviewRoute } from "../wips/links";
import { peerQueue, useQueue } from "../wips/queue";
import { useReviewActions } from "../wips/reviewActions";

const { refreshQueue } = useQueue();
const requests = ref<ReviewRequest[]>([]);
const autoStart = ref(false);
const requestsError = ref("");

const polledAt = ref<string | null>(null);
const pollError = ref("");
const checking = ref(false);
const now = ref(Date.now());

function showRequests(list: Awaited<ReturnType<typeof wips.requests>>) {
  requests.value = list.requests;
  autoStart.value = list.auto_start;
  polledAt.value = list.polled_at;
  pollError.value = list.poll_error;
  now.value = Date.now();
  requestsError.value = "";
}

async function refreshRequests() {
  try {
    showRequests(await wips.requests());
  } catch (e) {
    requestsError.value = (e as Error).message;
  }
}

/** Poll GitHub. Without `force` a recent poll is enough. It can auto start reviews. */
async function checkGitHub(force: boolean) {
  checking.value = true;
  try {
    showRequests(await wips.refreshRequests(force));
    await Promise.all([refreshQueue(), refreshReviews()]);
  } catch (e) {
    requestsError.value = (e as Error).message;
  } finally {
    checking.value = false;
  }
}

const reviews = ref<ReviewSummary[]>([]);
const reviewsError = ref("");

async function refreshReviews() {
  try {
    reviews.value = (await wips.reviews()).reviews;
    reviewsError.value = "";
  } catch (e) {
    reviewsError.value = (e as Error).message;
  }
}

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  // the last poll shows at once; the check may take a while
  void refreshRequests().then(() => checkGitHub(false));
  void refreshReviews();
  timer = setInterval(() => {
    void refreshRequests();
    void refreshReviews();
  }, 60_000);
});
onBeforeUnmount(() => {
  clearInterval(timer);
  document.title = "Durable Pi | Network";
});
watchEffect(() => {
  const open = peerQueue.value.length;
  document.title = open ? `(${open}) Peer review` : "Peer review";
});

async function assess(request: ReviewRequest) {
  busy.value[request.pr] = "assess";
  try {
    const result = await wips.assess(request.repo, request.pr_number);
    const names = result.assessments.length ? result.assessments.join(", ") : "no assessments";
    notify(`${request.pr} assessed: ${names}, ${Object.keys(result.lens_files).length} lenses.`);
    await refreshRequests();
  } catch (e) {
    notify(`${request.pr}: ${(e as Error).message}`);
  } finally {
    busy.value[request.pr] = undefined;
  }
}

const start = (request: ReviewRequest) => startPr(request.pr);

const { busy, deleting, startPr, remove } = useReviewActions(
  () => Promise.all([refreshRequests(), refreshQueue(), refreshReviews()]),
  (pr) => (manual.value = pr), // one click on "Start review" reviews it again
);

// Any PR, requested or not: the start route applies no org or fork check.
const manual = ref("");
const manualPr = computed(() => parsePr(manual.value));
async function startManual() {
  if (manualPr.value && (await startPr(manualPr.value))) manual.value = "";
}

const refreshing = ref(false);
async function refreshAll() {
  refreshing.value = true;
  await Promise.all([refreshQueue(), refreshRequests(), refreshReviews()]);
  refreshing.value = false;
}
</script>

<template>
  <WipsShell title="Peer review">
    <NeedsMe
      :items="peerQueue"
      :deleting="deleting"
      :refreshing="refreshing"
      @refresh="refreshAll"
      @remove="remove"
    />

    <section class="wips-section">
      <header class="wips-section-head">
        <h1>Review requests</h1>
        <span class="muted"
          >auto start {{ autoStart ? "on" : "off"
          }}<template v-if="polledAt"> · checked {{ age(polledAt, now) }} ago</template></span
        >
        <button class="secondary" :disabled="checking" @click="checkGitHub(true)">
          <RefreshCw :size="16" />{{ checking ? "Checking…" : "Check GitHub" }}
        </button>
      </header>
      <form class="wips-filters" @submit.prevent="startManual">
        <label
          >Start a review of any PR
          <input
            v-model="manual"
            size="48"
            placeholder="owner/repo#N or https://github.com/…/pull/N"
        /></label>
        <button class="primary small" type="submit" :disabled="!manualPr || !!busy[manualPr]">
          <Play :size="16" />Start review
        </button>
      </form>
      <p v-if="requestsError" class="wips-error">{{ requestsError }}</p>
      <p v-if="pollError" class="wips-error">GitHub check failed: {{ pollError }}</p>
      <p v-if="!requestsError && !requests.length" class="muted">
        The last poll found no open review request.
      </p>
      <ul class="wips-rows">
        <li v-for="request in requests" :key="request.pr" class="wips-row wips-request">
          <div class="wips-row-main">
            <a :href="prUrl(request.repo, request.pr_number)" target="_blank" rel="noopener"
              ><strong>{{ request.title }}</strong> <ExternalLink :size="14"
            /></a>
            <span class="muted">{{ request.pr }} · {{ request.author }}</span>
            <span v-if="request.assessment" class="wips-assessment">
              <span v-for="name in request.assessment.assessments" :key="name" class="wips-badge">{{
                name
              }}</span>
              <span v-if="!request.assessment.assessments.length" class="muted"
                >no assessments</span
              >
              <span class="muted"
                >· lenses:
                {{ Object.keys(request.assessment.lens_files).join(", ") || "none" }}</span
              >
            </span>
          </div>
          <span :class="['wips-badge', request.auto_start_ok ? 'ok' : 'warn']">{{
            request.auto_start_ok ? "auto start ok" : "manual only"
          }}</span>
          <template v-if="request.has_session">
            <RouterLink class="secondary" :to="reviewRoute(request.session)"
              >Open review</RouterLink
            >
            <button
              class="secondary danger"
              :disabled="deleting[request.session]"
              title="Archive the durable-pi session and remove the review and its workspace"
              @click="remove(request)"
            >
              <Trash2 :size="15" />{{ deleting[request.session] ? "Deleting…" : "Delete" }}
            </button>
          </template>
          <template v-else>
            <button class="secondary" :disabled="!!busy[request.pr]" @click="assess(request)">
              <ScanSearch :size="16" />{{ busy[request.pr] === "assess" ? "Assessing…" : "Assess" }}
            </button>
            <button class="primary small" :disabled="!!busy[request.pr]" @click="start(request)">
              <Play :size="16" />{{ busy[request.pr] === "start" ? "Starting…" : "Start review" }}
            </button>
          </template>
        </li>
      </ul>
    </section>

    <section class="wips-section">
      <header class="wips-section-head">
        <h1>All reviews</h1>
        <span class="muted">delete one to review its PR again from turn 1</span>
      </header>
      <p v-if="reviewsError" class="wips-error">{{ reviewsError }}</p>
      <p v-else-if="!reviews.length" class="muted">No review sessions.</p>
      <ul class="wips-rows">
        <li v-for="review in reviews" :key="review.session" class="wips-row">
          <RouterLink :to="reviewRoute(review.session)" class="wips-row-main">
            <strong>{{ review.title || review.pr }}</strong>
            <span class="muted"
              >{{ review.pr }} · {{ review.author }} · {{ review.status }} · {{ review.turns }}
              {{ review.turns === 1 ? "turn" : "turns" }} · {{ review.open_findings }} open</span
            >
          </RouterLink>
          <code v-if="review.dpi_session_id" class="muted" :title="review.dpi_session_id">{{
            review.dpi_session_id.slice(0, 8)
          }}</code>
          <button
            class="secondary danger"
            :disabled="deleting[review.session]"
            title="Archive the durable-pi session and remove the review"
            @click="remove(review)"
          >
            <Trash2 :size="15" />{{ deleting[review.session] ? "Deleting…" : "Delete" }}
          </button>
        </li>
      </ul>
    </section>
  </WipsShell>
</template>
