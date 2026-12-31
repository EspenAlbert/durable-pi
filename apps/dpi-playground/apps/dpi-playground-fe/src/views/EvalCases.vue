<script setup lang="ts">
// The eval-case labeling page (replaces the ledger's cases.html): the cases from `GET /eval/cases`,
// filtered by repo, lens, unlabeled and eval candidates through the route's query, and every click saves the label
// through `PUT /eval/cases/{case_id}/label`. Keys as in cases.html: j/k, y/n, 1/2/3, a.
import { computed, nextTick, reactive, ref, watch, watchEffect } from "vue";
import { useRoute, useRouter } from "vue-router";
import { Check, ExternalLink } from "lucide-vue-next";
import WipsShell from "../components/WipsShell.vue";
import { SEVERITIES, wips, type EvalCase, type Severity } from "../wips/api";
import { useKeys } from "../wips/keys";
import { codeUrl, evalCasesRoute, prUrl } from "../wips/links";

const LABELED_BY = "hub";
const route = useRoute();
const router = useRouter();

const filters = computed(() => ({
  repo: typeof route.query.repo === "string" ? route.query.repo : "",
  lens: typeof route.query.lens === "string" ? route.query.lens : "",
  unlabeled: route.query.unlabeled === "1",
  candidates: route.query.candidates === "1",
}));
const form = reactive({ repo: "", lens: "", unlabeled: true, candidates: false });
watch(filters, (f) => Object.assign(form, f), { immediate: true });
function applyFilters() {
  void router.replace(
    evalCasesRoute({
      repo: form.repo.trim(),
      lens: form.lens.trim(),
      unlabeled: form.unlabeled,
      candidates: form.candidates,
    }),
  );
}

const cases = ref<EvalCase[]>([]);
const total = ref(0);
const loadError = ref("");
const loading = ref(false);
const active = ref(0);
const errors = reactive<Record<string, string>>({});
const saving = reactive<Record<string, boolean>>({});
const notes = reactive<Record<string, string>>({});

watch(
  filters,
  async (f) => {
    loading.value = true;
    try {
      const list = await wips.cases({
        repo: f.repo || undefined,
        lens: f.lens || undefined,
        labeled: f.unlabeled ? false : undefined,
        eval_candidate: f.candidates ? true : undefined,
      });
      // A case labeled here stays on the page until the filters change, as in cases.html.
      cases.value = list.cases;
      total.value = list.total;
      active.value = 0;
      loadError.value = "";
    } catch (e) {
      loadError.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
  },
  { immediate: true },
);
watchEffect(() => {
  document.title = `Eval cases (${cases.value.filter((c) => !c.label).length} unlabeled)`;
});

type State = { keep: boolean; severity: Severity; source: "label" | "suggested" | "default" };
function state(c: EvalCase): State {
  if (c.label)
    return { keep: c.label.keep, severity: c.label.severity ?? "medium", source: "label" };
  if (c.suggestion)
    return {
      keep: c.suggestion.keep,
      severity: c.suggestion.severity ?? "medium",
      source: "suggested",
    };
  return { keep: false, severity: "medium", source: "default" };
}
const labeledCount = computed(() => cases.value.filter((c) => c.label).length);
const keptCount = computed(() => cases.value.filter((c) => c.label?.keep).length);

async function save(c: EvalCase, change: Partial<Pick<State, "keep" | "severity">> = {}) {
  const next = { ...state(c), ...change };
  saving[c._id] = true;
  errors[c._id] = "";
  try {
    const ack = await wips.label(c._id, {
      keep: next.keep,
      severity: next.severity,
      note: notes[c._id] ?? c.label?.note ?? "",
      labeled_by: LABELED_BY,
    });
    const index = cases.value.findIndex((x) => x._id === c._id);
    if (index >= 0) cases.value[index] = { ...cases.value[index], label: ack.label };
  } catch (e) {
    errors[c._id] = (e as Error).message;
  } finally {
    saving[c._id] = false;
  }
}

function move(delta: number) {
  if (!cases.value.length) return;
  active.value = Math.max(0, Math.min(cases.value.length - 1, active.value + delta));
  void nextTick(() =>
    document
      .getElementById(`case-${active.value}`)
      ?.scrollIntoView({ block: "start", behavior: "smooth" }),
  );
}
const onActive = (fn: (c: EvalCase) => unknown) => () => {
  const c = cases.value[active.value];
  if (c) void fn(c);
};
useKeys(
  () => ({
    j: () => move(1),
    k: () => move(-1),
    y: onActive((c) => save(c, { keep: true })),
    n: onActive((c) => save(c, { keep: false })),
    ...Object.fromEntries(
      SEVERITIES.map((severity, i) => [String(i + 1), onActive((c) => save(c, { severity }))]),
    ),
    a: onActive(async (c) => {
      await save(c);
      move(1);
    }),
  }),
  () => ({ Escape: (e) => (e.target as HTMLElement).blur() }),
);

// ------------------------------------------------------------------ display

function prParts(c: EvalCase) {
  const match = /^(.+)#(\d+)$/.exec(c.pr);
  return match ? { repo: match[1], number: Number(match[2]) } : { repo: c.repo, number: 0 };
}
const lineSpan = (c: EvalCase) =>
  c.lines ? (c.lines[0] === c.lines[1] ? `L${c.lines[1]}` : `L${c.lines[0]}-L${c.lines[1]}`) : "";
/** The hunk's lines; the commented lines end the hunk (GitHub's diff_hunk stops at the comment). */
function hunk(c: EvalCase) {
  const rows = c.diff_hunk.split("\n");
  const span = c.lines ? Math.max(1, c.lines[1] - c.lines[0] + 1) : 1;
  return rows.map((text, i) => ({
    text: text || " ",
    kind: text.startsWith("@@")
      ? "meta"
      : text.startsWith("+")
        ? "add"
        : text.startsWith("-")
          ? "del"
          : "",
    target: i >= rows.length - span,
  }));
}
function scrollHunkEnd(el: unknown) {
  if (el instanceof HTMLElement) el.scrollTop = el.scrollHeight;
}
</script>

<template>
  <WipsShell title="Eval cases">
    <form class="wips-filters" @submit.prevent="applyFilters">
      <label>Repo <input v-model="form.repo" placeholder="owner/name" /></label>
      <label>Lens <input v-model="form.lens" placeholder="any" /></label>
      <label class="wips-check"
        ><input v-model="form.unlabeled" type="checkbox" @change="applyFilters" /> unlabeled
        only</label
      >
      <label
        class="wips-check"
        title="Comments I marked with the review page's Eval candidate button"
        ><input v-model="form.candidates" type="checkbox" @change="applyFilters" /> eval candidates
        only</label
      >
      <button class="secondary" type="submit">Filter</button>
      <span class="muted"
        >{{ cases.length }} shown of {{ total }} · {{ labeledCount }} labeled ·
        {{ keptCount }} kept</span
      >
      <span class="wips-keyhint">j/k move · y/n keep · 1/2/3 high/medium/low · a accept</span>
    </form>
    <p v-if="loadError" class="wips-error">{{ loadError }}</p>
    <p v-else-if="loading" class="muted">Loading…</p>
    <p v-else-if="!cases.length" class="muted">No cases match the filters.</p>
    <section
      v-for="(c, index) in cases"
      :id="`case-${index}`"
      :key="c._id"
      :class="['wips-card', 'wips-case', { current: index === active, done: !!c.label }]"
      @click="active = index"
    >
      <header class="wips-card-head">
        <a :href="prUrl(prParts(c).repo, prParts(c).number)" target="_blank" rel="noopener">{{
          c.pr
        }}</a>
        <span class="wips-badge">{{ c.case_set }}</span>
        <span v-if="c.eval_candidate" class="wips-badge ok">eval candidate</span>
        <span class="wips-badge">{{ c.origin }}{{ c.reviewer ? ` · ${c.reviewer}` : "" }}</span>
        <span v-for="lens in c.lenses ?? []" :key="lens" class="wips-badge">{{ lens }}</span>
        <span :class="['wips-badge', state(c).source === 'label' ? 'ok' : '']">{{
          state(c).source === "label" ? `labeled · ${c.label?.labeled_by || "?"}` : state(c).source
        }}</span>
      </header>
      <p class="wips-links">
        <a v-if="c.url" :href="c.url" target="_blank" rel="noopener"
          >{{ c.path ?? "comment" }}{{ c.lines ? `:${lineSpan(c)}` : "" }} <ExternalLink :size="13"
        /></a>
        <a
          v-if="c.path"
          :href="codeUrl(c.repo, c.head_sha, c.path, c.lines?.[0], c.lines?.[1])"
          target="_blank"
          rel="noopener"
          >file at commit</a
        >
        <a
          :href="`https://github.com/${c.repo}/compare/${c.base_sha}...${c.head_sha}`"
          target="_blank"
          rel="noopener"
          >PR diff at commit</a
        >
        <span class="muted">{{ c._id }}</span>
      </p>
      <p v-if="c.issue" class="wips-issue">{{ c.issue }}</p>
      <p class="wips-comment">{{ c.body }}</p>
      <details v-if="c.diff_hunk" open class="wips-details">
        <summary>diff at the comment (highlighted: commented lines)</summary>
        <pre :ref="scrollHunkEnd" class="wips-hunk"><span
          v-for="(row, i) in hunk(c)"
          :key="i"
          :class="[row.kind, { target: row.target }]"
        >{{ row.text }}</span></pre>
      </details>
      <p v-if="c.suggestion" class="wips-suggest">
        Suggested: {{ c.suggestion.keep ? "keep" : "drop"
        }}{{ c.suggestion.severity ? `, ${c.suggestion.severity}` : ""
        }}{{ c.suggestion.why ? ` · ${c.suggestion.why}` : "" }}
      </p>
      <footer class="wips-card-actions">
        <span class="wips-group">
          <span class="muted">keep</span>
          <button
            :class="['wips-toggle', { on: state(c).keep }]"
            :disabled="saving[c._id]"
            @click.stop="save(c, { keep: true })"
          >
            yes
          </button>
          <button
            :class="['wips-toggle', { on: !state(c).keep }]"
            :disabled="saving[c._id]"
            @click.stop="save(c, { keep: false })"
          >
            no
          </button>
        </span>
        <span class="wips-group">
          <span class="muted">severity</span>
          <button
            v-for="severity in SEVERITIES"
            :key="severity"
            :class="['wips-toggle', { on: state(c).severity === severity }]"
            :disabled="saving[c._id]"
            @click.stop="save(c, { severity })"
          >
            {{ severity }}
          </button>
        </span>
        <button class="secondary" :disabled="saving[c._id]" @click.stop="save(c)">
          <Check :size="14" />accept as shown
        </button>
        <input
          class="wips-note"
          placeholder="note (optional)"
          :value="notes[c._id] ?? c.label?.note ?? ''"
          @input="notes[c._id] = ($event.target as HTMLInputElement).value"
          @change="save(c)"
        />
      </footer>
      <p v-if="errors[c._id]" class="wips-error">{{ errors[c._id] }}</p>
    </section>
  </WipsShell>
</template>
