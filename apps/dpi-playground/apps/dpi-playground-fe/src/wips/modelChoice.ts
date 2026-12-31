// The model and effort a review start, reset, or model change asks for. Empty provider and model
// and a null effort mean the WIPS defaults. The choices come from the hub devices' model catalog,
// loaded once per page; a device that is offline adds none, and a free-text model still works.
import { ref } from "vue";
import type { ModelInfo } from "@sdk/api";
import { hub } from "../client/hub";
import type { ModelChoice, TokenUsage } from "./api";

export const defaultChoice = (): ModelChoice => ({ provider: "", model: "", effort: null });

/** `provider/model · effort`, with "default" for each part WIPS fills in. */
export function choiceLabel(choice: Pick<ModelChoice, "provider" | "model" | "effort">): string {
  const model = choice.model
    ? choice.provider
      ? `${choice.provider}/${choice.model}`
      : choice.model
    : "default model";
  return `${model} · ${choice.effort ?? "default effort"}`;
}

/** The models every hub device offers, one entry per provider and id. */
export const catalog = ref<ModelInfo[]>([]);
let loading: Promise<void> | undefined;
export function loadCatalog(): Promise<void> {
  loading ??= hub
    .network()
    .then(({ devices }) => {
      const seen = new Map<string, ModelInfo>();
      for (const device of devices)
        for (const model of device.info?.models ?? [])
          seen.set(`${model.provider}/${model.id}`, model);
      catalog.value = [...seen.values()].sort(
        (a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name),
      );
    })
    .catch(() => {
      loading = undefined; // retry on the next page that asks
    });
  return loading;
}

const count = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

/** `12k in · 3k out · 40k cache · $0.04`; the cost only when the model has a price. */
export function usageLabel(usage: TokenUsage): string {
  const parts = [`${count(usage.input)} in`, `${count(usage.output)} out`];
  const cache = usage.cache_read + usage.cache_write;
  if (cache) parts.push(`${count(cache)} cache`);
  if (usage.cost !== null && usage.cost !== undefined)
    parts.push(`$${usage.cost.toFixed(usage.cost < 1 ? 3 : 2)}`);
  return parts.join(" · ");
}
