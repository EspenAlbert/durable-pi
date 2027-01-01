<script setup lang="ts">
// A review's turns, one full-screen tab each, built to debug the review prompt: the turn's prompt,
// collapsed, split into its sections, then the tool calls and outputs that followed. It reads the
// dpi conversation once per load (Reload reads it again); the hub's conversation view stays the
// live one.
import { computed, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from "lucide-vue-next";
import { toTranscript, type TranscriptItem as Item } from "@sdk/transcript";
import WipsShell from "../components/WipsShell.vue";
import TranscriptItem from "../components/TranscriptItem.vue";
import { markdown } from "../client/markdown";
import { message } from "../client/hub";
import { wips, type SessionReview } from "../wips/api";
import { humanize } from "../wips/format";
import { usageLabel } from "../wips/modelChoice";
import { prUrl, reviewRoute } from "../wips/links";
import { conversationEntries, transcriptTarget } from "../wips/transcript";
import { promptSections, splitTurns, type TurnSegment } from "../wips/turnTranscript";

const props = defineProps<{ session: string }>();
const route = useRoute();
const router = useRouter();

const review = ref<SessionReview>();
const items = ref<Item[]>([]);
const error = ref("");
const loading = ref(false);

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const loaded = await wips.session(props.session);
    review.value = loaded;
    document.title = `Turns · ${loaded.title || loaded.pr}`;
    if (!loaded.transcript) {
      items.value = [];
      error.value = "No dpi session ran this review yet.";
      return;
    }
    const target = await transcriptTarget(loaded.transcript.dpi_session_id);
    if (!target) {
      items.value = [];
      error.value = `The dpi session ${loaded.transcript.dpi_session_id} is on no hub device.`;
      return;
    }
    items.value = toTranscript(await conversationEntries(target));
  } catch (e) {
    error.value = message(e);
  } finally {
    loading.value = false;
  }
}
watch(() => props.session, load, { immediate: true });

const segments = computed(() => splitTurns(items.value));
/** One tab per turn the ledger or the conversation knows, oldest first. */
const tabs = computed(() => {
  const numbers = new Set<number>([
    ...(review.value?.turns ?? []).map((t) => t.turn),
    ...segments.value.map((s) => s.turn),
  ]);
  return [...numbers].sort((a, b) => a - b);
});
const turnInfo = (turn: number) => review.value?.turns?.find((t) => t.turn === turn);

const selected = computed<number | undefined>(() => {
  const asked = Number(route.query.turn);
  if (asked && tabs.value.includes(asked)) return asked;
  return tabs.value.at(-1);
});
const segment = computed<TurnSegment | undefined>(() =>
  segments.value.find((s) => s.turn === selected.value),
);
const sections = computed(() =>
  segment.value?.prompt ? promptSections(segment.value.prompt) : [],
);

function choose(turn: number) {
  void router.replace({ query: { ...route.query, turn: String(turn) } });
}

// Per turn: whether the prompt is open, and which of its sections are.
const promptOpen = reactive<Record<number, boolean>>({});
const sectionOpen = reactive<Record<string, boolean>>({});
const sectionKey = (turn: number, index: number) => `${turn}:${index}`;
function toggleSection(turn: number, index: number) {
  const key = sectionKey(turn, index);
  sectionOpen[key] = !sectionOpen[key];
}
function setAllSections(turn: number, open: boolean) {
  sections.value.forEach((_, index) => (sectionOpen[sectionKey(turn, index)] = open));
}
const sectionLines = (body: string) => body.split("\n").length;
</script>

<template>
  <WipsShell title="Turn transcript">
    <div class="wips-transcript">
      <header class="wips-transcript-head">
        <h1 v-if="review">
          <RouterLink :to="reviewRoute(session)">{{ review.title || review.pr }}</RouterLink>
          <a :href="prUrl(review.repo, review.pr_number)" target="_blank" rel="noopener"
            ><ExternalLink :size="15"
          /></a>
        </h1>
        <h1 v-else>{{ session }}</h1>
        <button class="secondary" :disabled="loading" @click="load">
          <RefreshCw :size="15" />{{ loading ? "Loading…" : "Reload" }}
        </button>
      </header>
      <p v-if="error" class="wips-error">{{ error }}</p>

      <nav v-if="tabs.length" class="wips-tabs" role="tablist">
        <button
          v-for="turn in tabs"
          :key="turn"
          role="tab"
          :aria-selected="turn === selected"
          :class="{ active: turn === selected }"
          @click="choose(turn)"
        >
          Turn {{ turn }}
          <span v-if="turnInfo(turn)" class="muted"
            >{{ humanize(turnInfo(turn)!.reason) }} ·
            {{ turnInfo(turn)!.report_status ?? "running" }}</span
          >
        </button>
      </nav>
      <p v-else-if="!loading && !error" class="muted">No turns yet.</p>

      <section v-if="selected !== undefined" class="wips-turn" role="tabpanel">
        <p v-if="turnInfo(selected)?.model || turnInfo(selected)?.usage" class="muted">
          <template v-if="turnInfo(selected)?.model"
            >{{ turnInfo(selected)!.provider }}/{{ turnInfo(selected)!.model
            }}<template v-if="turnInfo(selected)!.effort">
              · {{ turnInfo(selected)!.effort }}</template
            ></template
          ><template v-if="turnInfo(selected)?.usage">
            · {{ usageLabel(turnInfo(selected)!.usage!) }}</template
          >
        </p>
        <p v-if="!segment" class="muted">
          The conversation holds no entries for turn {{ selected }}.
        </p>
        <p v-else-if="!segment.prompt" class="muted">Turn {{ selected }} ran no prompt.</p>

        <div v-if="segment" class="wips-turn-items">
          <template v-for="(item, index) in segment.items" :key="item.id">
            <div v-if="index === segment.promptIndex" class="wips-prompt">
              <div class="wips-prompt-head">
                <button class="wips-fold" @click="promptOpen[selected] = !promptOpen[selected]">
                  <ChevronDown v-if="promptOpen[selected]" :size="16" /><ChevronRight
                    v-else
                    :size="16"
                  />Prompt
                  <span class="muted"
                    >{{ sections.length }} sections · {{ segment.prompt?.length }} chars</span
                  >
                </button>
                <template v-if="promptOpen[selected]">
                  <button class="secondary" @click="setAllSections(selected, true)">
                    expand all
                  </button>
                  <button class="secondary" @click="setAllSections(selected, false)">
                    collapse all
                  </button>
                </template>
              </div>
              <div v-if="promptOpen[selected]" class="wips-prompt-sections">
                <div v-for="(section, i) in sections" :key="i" class="wips-prompt-section">
                  <button class="wips-fold" @click="toggleSection(selected, i)">
                    <ChevronDown
                      v-if="sectionOpen[sectionKey(selected, i)]"
                      :size="15"
                    /><ChevronRight v-else :size="15" />{{ section.title || "Intro" }}
                    <span class="muted">{{ sectionLines(section.body) }} lines</span>
                  </button>
                  <div
                    v-if="sectionOpen[sectionKey(selected, i)]"
                    class="wips-summary"
                    v-html="markdown(section.body)"
                  />
                </div>
              </div>
            </div>
            <TranscriptItem v-else :item="item" />
          </template>
          <p v-if="!segment.items.length" class="muted">Nothing after the prompt yet.</p>
        </div>
      </section>
    </div>
  </WipsShell>
</template>
