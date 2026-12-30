<script setup lang="ts">
// The queue: sessions with findings that need me, the open review requests WIPS polled, and every
// review session, each with a delete. The tab title carries the open count; the lists refetch
// every minute.
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from "vue";
import { ExternalLink, Play, RefreshCw, ScanSearch, Trash2 } from "lucide-vue-next";
import WipsShell from "../components/WipsShell.vue";
import { notify } from "../client/store";
import { SEVERITIES, wips, type ReviewRequest, type ReviewSummary } from "../wips/api";
import { age } from "../wips/format";
import { parsePr, prUrl, reviewRoute } from "../wips/links";
import { useQueue } from "../wips/queue";

const { queue, queueError, queueLoaded, refreshQueue } = useQueue();
const requests = ref<ReviewRequest[]>([]);
const autoStart = ref(false);
const requestsError = ref("");
const busy = ref<Record<string, "assess" | "start" | undefined>>({});

async function refreshRequests() {
  try {
    const list = await wips.requests();
    requests.value = list.requests;
    autoStart.value = list.auto_start;
    requestsError.value = "";
  } catch (e) {
    requestsError.value = (e as Error).message;
  }
}

const reviews = ref<ReviewSummary[]>([]);
const reviewsError = ref("");
const deleting = ref<Record<string, boolean>>({});

async function refreshReviews() {
  try {
    reviews.value = (await wips.reviews()).reviews;
    reviewsError.value = "";
  } catch (e) {
    reviewsError.value = (e as Error).message;
  }
}

/** Every row with a review deletes it: the queue rows, the requests with a session, all reviews. */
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
    manual.value = review.pr; // one click on "Start review" reviews it again
    await Promise.all([refreshReviews(), refreshRequests(), refreshQueue()]);
  } catch (e) {
    notify(`${review.pr}: ${(e as Error).message}`);
  } finally {
    deleting.value[review.session] = false;
  }
}

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  void refreshRequests();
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
  document.title = queue.value.length ? `(${queue.value.length}) Peer review` : "Peer review";
});

const now = ref(Date.now());
const ticker = setInterval(() => (now.value = Date.now()), 60_000);
onBeforeUnmount(() => clearInterval(ticker));

const counted = computed(() =>
  queue.value.map((item) => ({
    ...item,
    severities: SEVERITIES.filter((s) => item.counts[s]).map((s) => ({ s, n: item.counts[s] })),
  })),
);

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

async function startPr(pr: string) {
  busy.value[pr] = "start";
  try {
    const result = await wips.start(pr);
    const text =
      result.status === "started"
        ? `${pr}: review started (turn ${result.turn ?? "?"}).`
        : `${pr}: ${result.status}.`;
    notify(text, { href: reviewRoute(result.session), label: "Open review" });
    await Promise.all([refreshRequests(), refreshQueue(), refreshReviews()]);
    return true;
  } catch (e) {
    notify(`${pr}: ${(e as Error).message}`);
    return false;
  } finally {
    busy.value[pr] = undefined;
  }
}
const start = (request: ReviewRequest) => startPr(request.pr);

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
    <section class="wips-section">
      <header class="wips-section-head">
        <h1>Needs me</h1>
        <button class="icon-button" title="Refresh" :disabled="refreshing" @click="refreshAll">
          <RefreshCw :size="17" />
        </button>
      </header>
      <p v-if="queueError" class="wips-error">{{ queueError }}</p>
      <p v-else-if="queueLoaded && !queue.length" class="muted">No session has open findings.</p>
      <ul class="wips-rows">
        <li v-for="item in counted" :key="item.session" class="wips-row">
          <RouterLink :to="reviewRoute(item.session)" class="wips-row-main">
            <strong>{{ item.title || item.pr }}</strong>
            <span class="muted"
              >{{ item.pr }} · {{ item.author }} · {{ age(item.oldest_open_at, now) }}</span
            >
          </RouterLink>
          <span v-if="item.followup" class="wips-badge">follow-up</span>
          <span class="wips-counts">
            <span v-for="c in item.severities" :key="c.s" :class="['wips-sev', `sev-${c.s}`]"
              >{{ c.n }} {{ c.s }}</span
            >
          </span>
          <button
            class="secondary danger"
            :disabled="deleting[item.session]"
            title="Archive the durable-pi session and remove the review and its workspace"
            @click="remove(item)"
          >
            <Trash2 :size="15" />{{ deleting[item.session] ? "Deleting…" : "Delete" }}
          </button>
        </li>
      </ul>
    </section>

    <section class="wips-section">
      <header class="wips-section-head">
        <h1>Review requests</h1>
        <span class="muted">auto start {{ autoStart ? "on" : "off" }}</span>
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
      <p v-else-if="!requests.length" class="muted">The last poll found no open review request.</p>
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
