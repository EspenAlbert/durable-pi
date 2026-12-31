<script setup lang="ts">
// The model and effort fields of a review start, reset, or model change. Blank means the WIPS
// default. The model list is the hub devices' catalog; "other" (or an empty catalog) takes a
// provider and a model id as text.
import { computed, onMounted, ref, watch } from "vue";
import { EFFORTS, type Effort, type ModelChoice } from "../wips/api";
import { catalog, loadCatalog } from "../wips/modelChoice";

const choice = defineModel<ModelChoice>({ required: true });
defineProps<{ compact?: boolean }>();
onMounted(() => void loadCatalog());

const OTHER = "__other__";
const key = (provider: string, model: string) => (model ? `${provider}/${model}` : "");
const inCatalog = (c: ModelChoice) =>
  catalog.value.some((m) => m.provider === c.provider && m.id === c.model);
const picked = ref(key(choice.value.provider, choice.value.model));
const other = ref(false);
watch(
  [() => choice.value.provider, () => choice.value.model, catalog],
  () => {
    other.value = !!choice.value.model && !inCatalog(choice.value);
    picked.value = other.value ? OTHER : key(choice.value.provider, choice.value.model);
  },
  { immediate: true },
);
const freeText = computed(() => other.value || !catalog.value.length);

function pick(value: string) {
  picked.value = value;
  if (value === OTHER) {
    other.value = true;
    return;
  }
  other.value = false;
  const model = catalog.value.find((m) => key(m.provider, m.id) === value);
  choice.value = { ...choice.value, provider: model?.provider ?? "", model: model?.id ?? "" };
}
function setEffort(value: string) {
  choice.value = { ...choice.value, effort: (value || null) as Effort | null };
}
</script>

<template>
  <span :class="['wips-model-fields', { compact }]">
    <label v-if="catalog.length"
      >Model
      <select :value="picked" @change="pick(($event.target as HTMLSelectElement).value)">
        <option value="">default</option>
        <option v-for="m in catalog" :key="key(m.provider, m.id)" :value="key(m.provider, m.id)">
          {{ m.name }} ({{ m.provider }})
        </option>
        <option :value="OTHER">other…</option>
      </select></label
    >
    <template v-if="freeText">
      <label
        >Provider
        <input
          :value="choice.provider"
          size="10"
          placeholder="default"
          @input="
            choice = { ...choice, provider: ($event.target as HTMLInputElement).value.trim() }
          "
      /></label>
      <label
        >Model id
        <input
          :value="choice.model"
          size="28"
          placeholder="default"
          @input="choice = { ...choice, model: ($event.target as HTMLInputElement).value.trim() }"
      /></label>
    </template>
    <label
      >Effort
      <select
        :value="choice.effort ?? ''"
        @change="setEffort(($event.target as HTMLSelectElement).value)"
      >
        <option value="">default</option>
        <option v-for="e in EFFORTS" :key="e" :value="e">{{ e }}</option>
      </select></label
    >
  </span>
</template>
