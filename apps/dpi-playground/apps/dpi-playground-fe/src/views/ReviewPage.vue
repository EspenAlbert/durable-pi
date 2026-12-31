<script setup lang="ts">
// One review session: what the PR is, a card per finding with its actions, a form for a missed
// finding, and the finish panel. Every action is one WIPS route; the page holds no state of its
// own beyond drafts, so a reload shows exactly what WIPS stored.
import { computed, nextTick, reactive, ref, watch } from "vue";
import { useRouter } from "vue-router";
import {
  Bot,
  CircleCheck,
  CircleDot,
  Cpu,
  ExternalLink,
  FileWarning,
  FlaskConical,
  FolderCode,
  MessageCircleQuestion,
  Pencil,
  Plus,
  ScrollText,
  Send,
  X,
} from "lucide-vue-next";
import ModelEffortFields from "../components/ModelEffortFields.vue";
import WipsShell from "../components/WipsShell.vue";
import { notify } from "../client/store";
import { markdown } from "../client/markdown";
import {
  REJECT_REASONS,
  SEVERITIES,
  WipsError,
  wips,
  type FindingView,
  type ModelChoice,
  type QuestionView,
  type RejectReason,
  type SessionReview,
  type Severity,
  type SubmitMode,
  type Verdict,
} from "../wips/api";
import { useKeys } from "../wips/keys";
import { humanize, lines } from "../wips/format";
import {
  codeUrl,
  myPrsRoute,
  prUrl,
  reviewQueueRoute,
  reviewRoute,
  threadUrl,
  turnTranscriptRoute,
  zedUrl,
} from "../wips/links";
import { isMine, nextSession, refreshQueue } from "../wips/queue";
import { transcriptRoute } from "../wips/transcript";
import { choiceLabel, defaultChoice, usageLabel } from "../wips/modelChoice";

const props = defineProps<{ session: string }>();
const router = useRouter();

const review = ref<SessionReview>();
const loadError = ref("");
const drafts = reactive<Record<string, string>>({});
const cardErrors = reactive<Record<string, string>>({});
const busy = reactive<Record<string, boolean>>({});
/** The cards whose message shows as a textarea; the others show it rendered as markdown. */
const editing = reactive<Record<string, boolean>>({});
const current = ref<string>();
const transcript = ref<string>();

async function load(): Promise<SessionReview | undefined> {
  try {
    const loaded = await wips.session(props.session);
    review.value = loaded;
    loadError.value = "";
    document.title = `${loaded.title || loaded.pr} · Peer review`;
    return loaded;
  } catch (e) {
    loadError.value = (e as Error).message;
    return undefined;
  }
}

// ------------------------------------------------------------------ what the page shows

const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
const lastTurn = computed(() => review.value?.last_review_turn ?? 0);
const followup = computed(() =>
  (review.value?.summaries ?? []).some(
    (s) => s.kind === "changes_summary" && s.turn === lastTurn.value,
  ),
);
const latest = (kind: string) =>
  [...(review.value?.summaries ?? [])].reverse().find((s) => s.kind === kind)?.text ?? "";
const summary = computed(() => (followup.value ? latest("changes_summary") : latest("pr_summary")));
const prSummary = computed(() => latest("pr_summary"));

/** On a follow-up: the new findings and any still open; otherwise every finding. */
const cards = computed(() =>
  (review.value?.findings ?? [])
    .filter((f) => !followup.value || f.turn === lastTurn.value || f.status === "new")
    .sort(
      (a, b) =>
        rank[a.severity] - rank[b.severity] ||
        a.turn - b.turn ||
        a.path.localeCompare(b.path) ||
        a.start_line - b.start_line,
    ),
);
const openCards = computed(() => cards.value.filter((f) => f.status === "new"));
/** On a follow-up: the threads earlier turns posted, with whether each is resolved or outdated. */
const earlierThreads = computed(() =>
  followup.value
    ? (review.value?.findings ?? []).filter((f) => f.turn < lastTurn.value && f.comment_id)
    : [],
);
const facts = computed(() =>
  Object.entries(review.value?.code_facts ?? {}).filter(([, v]) =>
    Array.isArray(v) ? v.length : Boolean(v),
  ),
);
const draft = (f: FindingView) => drafts[f.finding_id] ?? f.message;

/** Grow a textarea to its text, so a long message never scrolls inside the card. */
function fit(field: HTMLTextAreaElement) {
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight + 2}px`;
}

/** Switch the card to its textarea, sized to the message, with the cursor at the end. */
function edit(f: FindingView) {
  if (f.status !== "new") return;
  current.value = f.finding_id;
  editing[f.finding_id] = true;
  void nextTick(() => {
    const field = document.getElementById(`msg-${f.finding_id}`) as HTMLTextAreaElement | null;
    if (!field) return;
    fit(field);
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
}
const edited = (f: FindingView) => draft(f).trim() !== f.message.trim();
const repo = computed(() => review.value?.repo ?? "");
const prNumber = computed(() => review.value?.pr_number ?? 0);

// ------------------------------------------------------------------ actions

function focusCard(id: string | undefined) {
  current.value = id;
  if (id)
    void nextTick(() =>
      document.getElementById(`card-${id}`)?.scrollIntoView({ block: "nearest" }),
    );
}

/** After an action: the next open card after `id`, else the first open one, else the finish panel. */
function advance(id: string) {
  const order = cards.value.map((f) => f.finding_id);
  const after = order.slice(order.indexOf(id) + 1).concat(order);
  const next = after.find((fid) => fid !== id && openCards.value.some((f) => f.finding_id === fid));
  if (next) focusCard(next);
  else void nextTick(() => document.getElementById("finish")?.scrollIntoView({ block: "nearest" }));
}

async function run(f: FindingView, action: () => Promise<void>, moveOn = true) {
  if (busy[f.finding_id]) return;
  busy[f.finding_id] = true;
  cardErrors[f.finding_id] = "";
  try {
    await action();
    await load();
    delete drafts[f.finding_id];
    delete editing[f.finding_id];
    if (moveOn) advance(f.finding_id);
  } catch (e) {
    cardErrors[f.finding_id] = (e as Error).message;
  } finally {
    busy[f.finding_id] = false;
  }
}

function post(f: FindingView) {
  if (f.status !== "new") return;
  const message = draft(f).trim();
  return run(f, async () => {
    const ack = edited(f)
      ? await wips.act(props.session, f.finding_id, { action: "edit_and_post", message })
      : await wips.act(props.session, f.finding_id, { action: "post" });
    notify(`Posted ${f.path}:${lines(f.start_line, f.end_line)}.`, {
      href: threadUrl(repo.value, prNumber.value, ack.comment_id),
      label: "Open thread",
    });
  });
}

function reject(f: FindingView, reason: RejectReason) {
  if (f.status !== "new") return;
  return run(f, async () => {
    await wips.act(props.session, f.finding_id, { action: "reject", reject_reason: reason });
  });
}

/** My severity: the classifier's `severity` stays, so the card keeps its place in the order. */
function setSeverity(f: FindingView, severity: Severity) {
  if (f.effective_severity === severity || f.status === "rejected") return;
  return run(
    f,
    async () =>
      void (await wips.act(props.session, f.finding_id, { action: "set_severity", severity })),
    false,
  );
}

/** Mark a posted finding's GitHub comment as an eval case for the weekly ledger run, or unmark it. */
function toggleEvalCandidate(f: FindingView) {
  if (!f.comment_id) return;
  const marked = !f.eval_candidate;
  return run(
    f,
    async () => {
      await wips.evalCandidate(props.session, f.finding_id, marked);
      notify(
        `${f.path}:${lines(f.start_line, f.end_line)} ${marked ? "marked" : "unmarked"} as an eval candidate.`,
      );
    },
    false,
  );
}

// ------------------------------------------------------------------ model and effort

/** The next turn's model and effort; the header's control changes it without a WIPS restart. */
const modelForm = reactive({ open: false, busy: false, error: "", choice: defaultChoice() });
const closed = computed(() => Boolean(review.value?.closed_reason));
function openModelForm() {
  const current = review.value?.model;
  modelForm.choice = current
    ? { provider: current.provider, model: current.model, effort: current.effort ?? null }
    : defaultChoice();
  modelForm.error = "";
  modelForm.open = true;
}
async function saveModel() {
  if (modelForm.busy) return;
  modelForm.busy = true;
  modelForm.error = "";
  try {
    const saved: ModelChoice = await wips.setModel(props.session, { ...modelForm.choice });
    notify(`The next turn runs on ${choiceLabel(saved)}.`);
    modelForm.open = false;
    await load();
  } catch (e) {
    modelForm.error = (e as Error).message;
  } finally {
    modelForm.busy = false;
  }
}

// ------------------------------------------------------------------ clarifying questions

const questionBusy = reactive<Record<string, boolean>>({});
/** Append the question to the GitHub review body and record that I took it. */
async function useQuestion(q: QuestionView) {
  if (questionBusy[q.question_id]) return;
  finish.body = finish.body.trim() ? `${finish.body.trim()}\n\n${q.text}` : q.text;
  if (finish.verdict === "comment")
    notify(
      "A comment verdict keeps the review body local: pick Approve or Request changes to send it.",
    );
  if (q.used) return;
  questionBusy[q.question_id] = true;
  try {
    await wips.useQuestion(props.session, q.question_id);
    q.used = true;
  } catch (e) {
    notify(`Question not recorded: ${(e as Error).message}`);
  } finally {
    questionBusy[q.question_id] = false;
  }
}

// ------------------------------------------------------------------ missed finding

const missed = reactive({
  open: false,
  path: "",
  start: 1,
  end: 1,
  message: "",
  severity: "medium" as Severity,
  lens: "other",
  post: true,
  error: "",
  busy: false,
});
const knownPaths = computed(() => [...new Set((review.value?.findings ?? []).map((f) => f.path))]);
const knownLenses = computed(() => [
  ...new Set(["other", ...(review.value?.findings ?? []).map((f) => f.lens)]),
]);

function openMissed() {
  missed.open = true;
  void nextTick(() => document.getElementById("missed-path")?.focus());
}

async function addMissed() {
  if (!missed.path || !missed.message.trim() || missed.busy) return;
  missed.busy = true;
  missed.error = "";
  try {
    const ack = await wips.addFinding(props.session, {
      path: missed.path,
      start_line: missed.start,
      end_line: Math.max(missed.end, missed.start),
      message: missed.message.trim(),
      severity: missed.severity,
      lens: missed.lens || "other",
      post: missed.post,
    });
    notify(
      `Added ${missed.path}:${lines(missed.start, missed.end)}${ack.comment_id ? " and posted it" : ""}.`,
      ack.comment_id
        ? { href: threadUrl(repo.value, prNumber.value, ack.comment_id), label: "Open thread" }
        : undefined,
    );
    Object.assign(missed, { open: false, path: "", start: 1, end: 1, message: "", lens: "other" });
    await load();
  } catch (e) {
    missed.error = (e as Error).message;
  } finally {
    missed.busy = false;
  }
}

// ------------------------------------------------------------------ finish

const finish = reactive({
  verdict: "comment" as Verdict,
  body: "",
  note: "",
  mode: "next_turn" as SubmitMode,
  error: "",
  busy: false,
});
const verdicts: { value: Verdict; label: string }[] = [
  { value: "approve", label: "Approve" },
  { value: "request_changes", label: "Request changes" },
  { value: "comment", label: "Keep local (comment)" },
];
/** Approve and Request changes go to GitHub, and WIPS rejects them without a review body. */
const bodyMissing = computed(() => finish.verdict !== "comment" && !finish.body.trim());

async function submit() {
  if (finish.busy || bodyMissing.value) return;
  finish.busy = true;
  finish.error = "";
  try {
    const verdict = await wips.verdict(props.session, {
      verdict: finish.verdict,
      message: finish.body.trim(),
    });
    const done = await wips.submit(props.session, {
      message: finish.note.trim(),
      mode: finish.mode,
    });
    const parts = [
      verdict.submitted ? `${humanize(finish.verdict)} submitted to GitHub` : "verdict kept local",
    ];
    if (done.turn) parts.push(`review turn ${done.turn} started`);
    else if (finish.note.trim()) parts.push("note waits for the next turn");
    notify(`${review.value?.pr}: ${parts.join(", ")}.`);
    await refreshQueue();
    const mine = isMine(review.value?.author ?? "");
    const next = nextSession(props.session, mine);
    await router.push(next ? reviewRoute(next) : mine ? myPrsRoute() : reviewQueueRoute());
  } catch (e) {
    finish.error =
      e instanceof WipsError && e.status === 409
        ? `Already recorded: ${e.message}`
        : (e as Error).message;
  } finally {
    finish.busy = false;
  }
}

/** Read the posted threads from GitHub. Only their state changes, so a finished action stays. */
async function refreshThreads() {
  const session = props.session;
  try {
    const fresh = await wips.refreshThreads(session);
    if (session !== props.session || !review.value) return;
    const threads = new Map(fresh.findings.map((f) => [f.finding_id, f.thread]));
    for (const f of review.value.findings) f.thread = threads.get(f.finding_id) ?? f.thread;
  } catch {
    // the stored state stays on screen
  }
}

// A new session (the finish goes to the next one) resets the page.
watch(
  () => props.session,
  async () => {
    review.value = undefined;
    for (const store of [drafts, cardErrors, busy, editing])
      for (const key of Object.keys(store)) delete store[key];
    current.value = undefined;
    finish.note = "";
    finish.body = "";
    const loaded = await load();
    if (loaded) void refreshThreads();
    current.value = openCards.value[0]?.finding_id ?? cards.value[0]?.finding_id;
    if (loaded) finish.verdict = loaded.proposed_verdict;
    transcript.value = loaded?.transcript
      ? await transcriptRoute(loaded.transcript.dpi_session_id).catch(() => undefined)
      : undefined;
  },
  { immediate: true },
);

// ------------------------------------------------------------------ keys

const currentCard = computed(() => cards.value.find((f) => f.finding_id === current.value));
function move(step: number) {
  const order = cards.value;
  if (!order.length) return;
  const index = order.findIndex((f) => f.finding_id === current.value);
  const next = index < 0 ? 0 : Math.min(order.length - 1, Math.max(0, index + step));
  focusCard(order[next].finding_id);
}
function onCurrent(fn: (f: FindingView) => unknown) {
  return () => void (currentCard.value && fn(currentCard.value));
}

const { pending } = useKeys(
  () => ({
    j: () => move(1),
    k: () => move(-1),
    p: onCurrent(post),
    e: onCurrent(edit),
    ...Object.fromEntries(
      REJECT_REASONS.map((reason, i) => [`r ${i + 1}`, onCurrent((f) => reject(f, reason))]),
    ),
    ...Object.fromEntries(
      SEVERITIES.map((severity, i) => [`s ${i + 1}`, onCurrent((f) => setSeverity(f, severity))]),
    ),
    m: openMissed,
    v: () => {
      document.getElementById("finish")?.scrollIntoView({ block: "nearest" });
      (document.querySelector("#finish input:checked") as HTMLElement | null)?.focus();
    },
  }),
  () => ({
    Enter: (e) => {
      const id = (e.target as HTMLElement).id;
      if (!id.startsWith("msg-") || e.shiftKey) return;
      e.preventDefault();
      const f = cards.value.find((x) => `msg-${x.finding_id}` === id);
      (e.target as HTMLElement).blur();
      if (f) void post(f);
    },
    Escape: (e) => {
      const target = e.target as HTMLElement;
      // Esc leaves a message's edit mode; the draft stays, rendered, and "Edit & post" sends it.
      if (target.id.startsWith("msg-")) delete editing[target.id.slice("msg-".length)];
      target.blur();
    },
  }),
);
const reasonLabel: Record<RejectReason, string> = {
  code_is_fine: "code is fine",
  not_worth_it: "not worth it",
  does_not_apply: "does not apply",
};
</script>

<template>
  <WipsShell title="Peer review">
    <p v-if="loadError" class="wips-error">{{ loadError }}</p>
    <article v-else-if="review" class="wips-review">
      <header class="wips-review-head">
        <h1>
          <a :href="prUrl(review.repo, review.pr_number)" target="_blank" rel="noopener"
            >{{ review.title || review.pr }} <ExternalLink :size="16"
          /></a>
        </h1>
        <p class="muted">
          {{ review.pr }} · {{ review.author }} · head
          <code>{{ review.head_sha.slice(0, 8) }}</code>
          <span v-if="followup" class="wips-badge"
            >follow-up · turn {{ review.last_review_turn }}</span
          >
          <span v-if="review.closed_reason" class="wips-badge warn"
            >{{ review.closed_reason
            }}<template v-if="review.closed_at">
              · {{ new Date(review.closed_at).toLocaleDateString() }}</template
            ></span
          >
        </p>
        <p v-if="review.model" class="wips-model">
          <Cpu :size="15" /><span title="The model and effort the next turn runs with">{{
            choiceLabel(review.model)
          }}</span>
          <button
            v-if="!closed && !modelForm.open"
            class="secondary"
            title="Change the model and effort for the next turn"
            @click="openModelForm"
          >
            Change
          </button>
        </p>
        <form v-if="modelForm.open" class="wips-filters" @submit.prevent="saveModel">
          <ModelEffortFields v-model="modelForm.choice" />
          <button class="primary small" type="submit" :disabled="modelForm.busy">
            {{ modelForm.busy ? "Saving…" : "Use for the next turn" }}
          </button>
          <button class="secondary" type="button" @click="modelForm.open = false">Cancel</button>
          <p v-if="modelForm.error" class="wips-error">{{ modelForm.error }}</p>
        </form>
        <p v-if="review.transcript" class="wips-open">
          <RouterLink v-if="transcript" :to="transcript" title="The review agent's conversation"
            ><Bot :size="15" />Open in durable-pi</RouterLink
          >
          <span v-else class="muted" :title="review.transcript.dpi_session"
            >the dpi session that ran these turns ({{
              review.transcript.dpi_session_id.slice(0, 8)
            }}…) is on no hub device</span
          >
          <a
            v-if="review.transcript.workspace"
            :href="zedUrl(review.transcript.workspace)"
            :title="review.transcript.workspace"
            ><FolderCode :size="15" />Open workspace in Zed</a
          >
        </p>
        <p class="wips-assessment">
          <span v-for="name in Object.keys(review.assessments)" :key="name" class="wips-badge">{{
            name
          }}</span>
          <span v-if="!Object.keys(review.assessments).length" class="muted">no assessments</span>
          <template v-if="review.assessment_changes">
            <span
              v-for="name in review.assessment_changes.added"
              :key="`+${name}`"
              class="wips-badge ok"
              >+ {{ name }}</span
            >
            <span
              v-for="name in review.assessment_changes.removed"
              :key="`-${name}`"
              class="wips-badge warn"
              >− {{ name }}</span
            >
          </template>
        </p>
        <dl v-if="facts.length" class="wips-facts">
          <template v-for="[key, value] in facts" :key="key">
            <dt>{{ humanize(key) }}</dt>
            <dd>{{ Array.isArray(value) ? value.join(", ") : value }}</dd>
          </template>
        </dl>
      </header>

      <section class="wips-section">
        <h2>{{ followup ? "Changes since the last review" : "What the PR does" }}</h2>
        <div v-if="summary" class="wips-summary" v-html="markdown(summary)" />
        <p v-else class="muted">No summary.</p>
        <details v-if="followup && prSummary" class="wips-details">
          <summary>The first review's PR summary</summary>
          <div class="wips-summary" v-html="markdown(prSummary)" />
        </details>
      </section>

      <section v-if="review.turns?.length" class="wips-section">
        <h2>Turns</h2>
        <ul class="wips-turns">
          <li v-for="turn in review.turns" :key="turn.turn">
            <span>Turn {{ turn.turn }}</span>
            <span class="muted"
              >{{ humanize(turn.reason) }} · {{ turn.report_status ?? "running" }}</span
            >
            <span v-if="turn.model" class="muted" :title="`${turn.provider}/${turn.model}`"
              >{{ turn.model.split("/").at(-1)
              }}<template v-if="turn.effort"> · {{ turn.effort }}</template></span
            >
            <span v-if="turn.usage" class="muted">{{ usageLabel(turn.usage) }}</span>
            <RouterLink
              v-if="review.transcript"
              :to="turnTranscriptRoute(review.session, turn.turn)"
              title="This turn's prompt and tool calls, full screen"
              ><ScrollText :size="15" />turn transcript</RouterLink
            >
            <RouterLink v-if="transcript" :to="transcript" title="The hub conversation view"
              ><Bot :size="15" />conversation</RouterLink
            >
            <span
              v-else-if="review.transcript"
              class="muted"
              :title="review.transcript.dpi_session_id"
              >conversation gone</span
            >
          </li>
        </ul>
      </section>

      <section class="wips-section">
        <header class="wips-section-head">
          <h2>
            {{ followup ? "New findings" : "Findings" }} · {{ openCards.length }} open of
            {{ cards.length }}
          </h2>
          <span class="wips-keyhint"
            >j/k move · p post · e edit · r1-3 reject · s1-3 severity · m missed · v finish<b
              v-if="pending"
            >
              {{ pending }}…</b
            ></span
          >
        </header>
        <p v-if="!cards.length" class="muted">No findings.</p>
        <article
          v-for="f in cards"
          :id="`card-${f.finding_id}`"
          :key="f.finding_id"
          :class="[
            'wips-card',
            `sev-${f.effective_severity}`,
            { current: f.finding_id === current, done: f.status !== 'new' },
          ]"
          @click="current = f.finding_id"
        >
          <header class="wips-card-head">
            <span
              :class="['wips-sev', `sev-${f.severity}`]"
              title="The classifier's severity; the cards sort by it"
              >{{ f.severity }}</span
            >
            <span
              v-if="f.my_severity && f.my_severity !== f.severity"
              :class="['wips-sev', `sev-${f.my_severity}`]"
              title="My severity: it drives the verdict and the [nit] prefix"
              >→ {{ f.my_severity }}</span
            >
            <span class="wips-badge">{{ f.lens }}</span>
            <a
              :href="codeUrl(review.repo, review.head_sha, f.path, f.start_line, f.end_line)"
              target="_blank"
              rel="noopener"
              ><code>{{ f.path }}:{{ lines(f.start_line, f.end_line) }}</code></a
            >
            <span v-if="f.pre_existing" class="wips-badge warn">pre-existing</span>
            <span v-if="f.status !== 'new'" class="wips-badge">{{ f.status }}</span>
            <a
              v-if="f.comment_id"
              :href="threadUrl(review.repo, review.pr_number, f.comment_id)"
              target="_blank"
              rel="noopener"
              >thread <ExternalLink :size="13"
            /></a>
            <span v-if="f.eval_candidate" class="wips-badge ok">eval candidate</span>
          </header>
          <textarea
            v-if="editing[f.finding_id]"
            :id="`msg-${f.finding_id}`"
            class="wips-message"
            :value="draft(f)"
            :disabled="busy[f.finding_id]"
            @input="
              drafts[f.finding_id] = ($event.target as HTMLTextAreaElement).value;
              fit($event.target as HTMLTextAreaElement);
            "
            @focus="current = f.finding_id"
          />
          <div
            v-else
            class="wips-message-md"
            :title="f.status === 'new' ? 'Double-click or e to edit' : undefined"
            @dblclick="edit(f)"
            v-html="markdown(draft(f))"
          />
          <footer class="wips-card-actions">
            <template v-if="f.status === 'new'">
              <button class="primary small" :disabled="busy[f.finding_id]" @click.stop="post(f)">
                <Send :size="15" />{{ edited(f) ? "Edit & post" : "Post" }}
              </button>
              <button
                v-if="!editing[f.finding_id]"
                class="secondary"
                :disabled="busy[f.finding_id]"
                title="e"
                @click.stop="edit(f)"
              >
                <Pencil :size="14" />Edit
              </button>
              <span class="wips-group">
                <span class="muted">reject</span>
                <button
                  v-for="(reason, i) in REJECT_REASONS"
                  :key="reason"
                  class="secondary"
                  :disabled="busy[f.finding_id]"
                  :title="`r ${i + 1}`"
                  @click.stop="reject(f, reason)"
                >
                  <X :size="14" />{{ reasonLabel[reason] }}
                </button>
              </span>
            </template>
            <span v-if="f.status !== 'rejected'" class="wips-group">
              <span class="muted">severity</span>
              <button
                v-for="(severity, i) in SEVERITIES"
                :key="severity"
                :class="['wips-toggle', { on: f.effective_severity === severity }]"
                :disabled="busy[f.finding_id]"
                :title="`s ${i + 1}`"
                @click.stop="setSeverity(f, severity)"
              >
                {{ severity }}
              </button>
            </span>
            <button
              v-if="f.comment_id"
              :class="['wips-toggle', { on: f.eval_candidate }]"
              :disabled="busy[f.finding_id]"
              :title="
                f.eval_candidate
                  ? 'Remove the hidden EVAL_CANDIDATE marker from the GitHub comment'
                  : 'Add a hidden EVAL_CANDIDATE marker to the GitHub comment; the weekly ledger run makes it an eval case'
              "
              @click.stop="toggleEvalCandidate(f)"
            >
              <FlaskConical :size="14" />{{
                f.eval_candidate ? "eval candidate ✓" : "eval candidate"
              }}
            </button>
          </footer>
          <p v-if="cardErrors[f.finding_id]" class="wips-error">{{ cardErrors[f.finding_id] }}</p>
        </article>
      </section>

      <section v-if="earlierThreads.length" class="wips-section">
        <h2>Earlier threads</h2>
        <ul class="wips-threads">
          <li v-for="f in earlierThreads" :key="f.finding_id">
            <CircleCheck v-if="f.thread?.resolved" :size="16" class="ok" />
            <CircleDot v-else :size="16" />
            <a
              :href="threadUrl(review.repo, review.pr_number, f.comment_id)"
              target="_blank"
              rel="noopener"
              ><code>{{ f.path }}:{{ lines(f.start_line, f.end_line) }}</code></a
            >
            <span :class="['wips-badge', f.thread?.resolved ? 'ok' : '']">{{
              f.thread ? (f.thread.resolved ? "resolved" : "open") : "state unknown"
            }}</span>
            <span v-if="f.thread?.outdated" class="wips-badge warn">outdated</span>
            <div class="wips-thread-message wips-message-md" v-html="markdown(f.message)" />
          </li>
        </ul>
      </section>

      <section class="wips-section">
        <button v-if="!missed.open" class="secondary" @click="openMissed">
          <Plus :size="15" />Add a missed finding (m)
        </button>
        <form
          v-else
          class="wips-form"
          @submit.prevent="addMissed"
          @keydown.esc="missed.open = false"
        >
          <h2>Missed finding</h2>
          <div class="wips-form-row">
            <label
              >Path <input id="missed-path" v-model="missed.path" list="missed-paths" required
            /></label>
            <datalist id="missed-paths">
              <option v-for="p in knownPaths" :key="p" :value="p" />
            </datalist>
            <label
              >Lines <input v-model.number="missed.start" type="number" min="1" /> –
              <input v-model.number="missed.end" type="number" min="1"
            /></label>
          </div>
          <label>Message <textarea v-model="missed.message" rows="3" required /></label>
          <div class="wips-form-row">
            <label
              >Severity
              <select v-model="missed.severity">
                <option v-for="s in SEVERITIES" :key="s" :value="s">{{ s }}</option>
              </select></label
            >
            <label>Lens <input v-model="missed.lens" list="missed-lenses" /></label>
            <datalist id="missed-lenses">
              <option v-for="l in knownLenses" :key="l" :value="l" />
            </datalist>
            <label class="wips-check"
              ><input v-model="missed.post" type="checkbox" /> post now</label
            >
          </div>
          <p v-if="missed.error" class="wips-error">{{ missed.error }}</p>
          <footer class="wips-card-actions">
            <button class="primary small" type="submit" :disabled="missed.busy">
              <Plus :size="15" />{{ missed.post ? "Add & post" : "Add" }}
            </button>
            <button class="secondary" type="button" @click="missed.open = false">Cancel</button>
          </footer>
        </form>
      </section>

      <section v-if="review.dropped.length" class="wips-section">
        <details class="wips-details">
          <summary><FileWarning :size="15" /> {{ review.dropped.length }} dropped by code</summary>
          <ul class="wips-threads">
            <li v-for="f in review.dropped" :key="f.finding_id">
              <code>{{ f.path }}:{{ lines(f.start_line, f.end_line) }}</code>
              <span class="wips-badge">{{ humanize(f.drop_reason ?? "") }}</span>
              <div class="wips-thread-message wips-message-md" v-html="markdown(f.message)" />
            </li>
          </ul>
        </details>
      </section>

      <section v-if="review.questions?.length" class="wips-section">
        <h2>Questions for the author</h2>
        <ul class="wips-threads">
          <li v-for="q in review.questions" :key="q.question_id">
            <MessageCircleQuestion :size="16" />
            <span class="wips-question">{{ q.text }}</span>
            <button
              class="secondary"
              :disabled="questionBusy[q.question_id]"
              title="Append the question to the GitHub review body below"
              @click="useQuestion(q)"
            >
              <Plus :size="14" />{{ q.used ? "add again" : "add to the review body" }}
            </button>
            <span v-if="q.used" class="wips-badge ok">used</span>
          </li>
        </ul>
      </section>

      <section id="finish" class="wips-section wips-finish">
        <h2>Finish</h2>
        <fieldset class="wips-radios">
          <legend>
            Verdict <span class="muted">(proposed: {{ humanize(review.proposed_verdict) }})</span>
          </legend>
          <label v-for="v in verdicts" :key="v.value"
            ><input v-model="finish.verdict" type="radio" name="verdict" :value="v.value" />
            {{ v.label }}</label
          >
        </fieldset>
        <label
          >GitHub review body
          <textarea
            v-model="finish.body"
            rows="2"
            :disabled="finish.verdict === 'comment'"
            :required="finish.verdict !== 'comment'"
            :aria-invalid="bodyMissing"
            :placeholder="
              finish.verdict === 'comment'
                ? 'A comment verdict stays local'
                : `Required: ${humanize(finish.verdict)} needs a review body`
            "
          />
        </label>
        <p v-if="bodyMissing" class="muted">
          Write a review body before you {{ humanize(finish.verdict).toLowerCase() }}.
        </p>
        <label>Note for the reviewer's next turn <textarea v-model="finish.note" rows="2" /></label>
        <fieldset class="wips-radios">
          <legend>When</legend>
          <label
            ><input v-model="finish.mode" type="radio" name="mode" value="next_turn" /> next
            turn</label
          >
          <label
            ><input
              v-model="finish.mode"
              type="radio"
              name="mode"
              value="immediate"
              :disabled="closed"
            />
            now (start a turn)</label
          >
        </fieldset>
        <p v-if="openCards.length" class="muted">
          {{ openCards.length }} findings are still open; submitting leaves them as they are.
        </p>
        <p v-if="finish.error" class="wips-error">{{ finish.error }}</p>
        <button class="primary" :disabled="finish.busy || bodyMissing" @click="submit">
          <Send :size="16" />{{ finish.busy ? "Submitting…" : "Submit and go to the next review" }}
        </button>
      </section>
    </article>
    <p v-else class="muted">Loading…</p>
  </WipsShell>
</template>
