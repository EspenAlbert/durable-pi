// A turn's token usage: the delta of the conversation's usage ledger (`pi.usage`) over the agent step.
//
// The ledger sums every assistant message per `provider/modelId` and every tool result per tool name,
// so the delta between the submit and the settlement is exactly what the turn spent. Prices come from
// pi-ai's model data (`model.cost`, USD per million tokens), which pi-ai already applied to each
// message's `usage.cost`. A model without a price (both input and output at 0) makes the cost unknown.
import type { UsageState } from "@earendil-works/pi-durable";
import type { TurnReport } from "./contract.js";

/** The report's usage block. */
export type TurnUsage = NonNullable<TurnReport["usage"]>;

/** The counters a turn needs from one ledger bucket. */
type Counters = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

/** The ledger as the checkpoint stores it: counters by `models:<key>` and `tools:<key>`. */
export type UsageSnapshot = Record<string, Counters>;

/** Whether a model has a price; `undefined` when the device does not know the model. */
export type PriceLookup = (provider: string, modelId: string) => boolean | undefined;

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function counters(usage: unknown): Counters {
  const u = (usage ?? {}) as Record<string, unknown>;
  const cost = (u.cost ?? {}) as Record<string, unknown>;
  return {
    input: num(u.input),
    output: num(u.output),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
    totalTokens: num(u.totalTokens),
    cost: num(cost.total),
  };
}

/** The ledger's buckets as plain counters, safe to keep in a checkpoint. */
export function snapshotUsage(state: Readonly<UsageState> | undefined): UsageSnapshot {
  const snapshot: UsageSnapshot = {};
  for (const [key, usage] of Object.entries(state?.models ?? {})) snapshot[`models:${key}`] = counters(usage);
  for (const [key, usage] of Object.entries(state?.tools ?? {})) snapshot[`tools:${key}`] = counters(usage);
  return snapshot;
}

/**
 * What the turn spent: `after` minus `before`, summed over every bucket that moved. The cost is
 * null when a model bucket that moved has no known price; tool buckets carry their own cost.
 */
export function usageDelta(before: UsageSnapshot, after: UsageSnapshot, priced: PriceLookup): TurnUsage {
  const total: Counters = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  let costKnown = true;
  for (const [key, now] of Object.entries(after)) {
    const was = before[key];
    const delta: Counters = {
      input: now.input - (was?.input ?? 0),
      output: now.output - (was?.output ?? 0),
      cacheRead: now.cacheRead - (was?.cacheRead ?? 0),
      cacheWrite: now.cacheWrite - (was?.cacheWrite ?? 0),
      totalTokens: now.totalTokens - (was?.totalTokens ?? 0),
      cost: now.cost - (was?.cost ?? 0),
    };
    const moved = delta.input || delta.output || delta.cacheRead || delta.cacheWrite || delta.totalTokens;
    if (!moved) continue;
    if (key.startsWith("models:")) {
      const ref = key.slice("models:".length);
      const slash = ref.indexOf("/");
      if (slash < 0 || priced(ref.slice(0, slash), ref.slice(slash + 1)) !== true) costKnown = false;
    }
    total.input += delta.input;
    total.output += delta.output;
    total.cacheRead += delta.cacheRead;
    total.cacheWrite += delta.cacheWrite;
    total.totalTokens += delta.totalTokens;
    total.cost += delta.cost;
  }
  return {
    input: total.input,
    output: total.output,
    cache_read: total.cacheRead,
    cache_write: total.cacheWrite,
    total_tokens: total.totalTokens,
    // Rounded to a micro-dollar, so float sums do not leak 1e-17 noise into the report.
    cost: costKnown ? Math.round(total.cost * 1e6) / 1e6 : null,
  };
}
