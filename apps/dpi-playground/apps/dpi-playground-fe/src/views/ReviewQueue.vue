<script setup lang="ts">
// The queue: sessions with findings that need me, and the open review requests WIPS polled.
// The tab title carries the open count; both lists refetch every minute.
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from "vue";
import { ExternalLink, Play, RefreshCw, ScanSearch } from "lucide-vue-next";
import WipsShell from "../components/WipsShell.vue";
import { notify } from "../client/store";
import { SEVERITIES, wips, type ReviewRequest } from "../wips/api";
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

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  void refreshRequests();
  timer = setInterval(() => void refreshRequests(), 60_000);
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
    await Promise.all([refreshRequests(), refreshQueue()]);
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
  await Promise.all([refreshQueue(), refreshRequests()]);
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
          <RouterLink
            v-if="request.has_session"
            class="secondary"
            :to="reviewRoute(request.session)"
            >Open review</RouterLink
          >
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
  </WipsShell>
</template>
