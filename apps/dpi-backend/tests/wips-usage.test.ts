// The turn usage delta (t21-102): what one turn added to the conversation's usage ledger, with its cost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { snapshotUsage, usageDelta } from "../src/wips/usage.js";

const usage = (input: number, output: number, cost: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

const priced = (provider: string, modelId: string) =>
  provider === "fireworks" ? modelId !== "accounts/fireworks/models/free" : undefined;

test("the delta sums every bucket that moved, and keeps the cost when every moved model is priced", () => {
  const before = snapshotUsage({
    models: { "fireworks/accounts/fireworks/models/minimax-m3": usage(100, 10, 0.1) },
    tools: {},
  });
  const after = snapshotUsage({
    models: {
      "fireworks/accounts/fireworks/models/minimax-m3": usage(1100, 210, 0.5),
      "fireworks/accounts/fireworks/models/kimi-k3": usage(50, 5, 0.2),
    },
    tools: { web_search: usage(7, 3, 0.05) },
  });
  assert.deepEqual(usageDelta(before, after, priced), {
    input: 1057,
    output: 208,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 1265,
    cost: 0.65,
  });
});

test("an unpriced or unknown model that moved makes the cost null, the tokens stay", () => {
  const after = snapshotUsage({
    models: { "fireworks/accounts/fireworks/models/free": usage(10, 1, 0) },
    tools: {},
  });
  assert.equal(usageDelta({}, after, priced).cost, null);
  assert.equal(usageDelta({}, after, priced).total_tokens, 11);
  const faux = snapshotUsage({ models: { "faux/echo": usage(3, 2, 0) }, tools: {} });
  assert.equal(usageDelta({}, faux, priced).cost, null);
});

test("a bucket that did not move does not affect the cost, and an empty turn costs 0", () => {
  const ledger = snapshotUsage({ models: { "faux/echo": usage(3, 2, 0) }, tools: {} });
  assert.deepEqual(usageDelta(ledger, ledger, priced), {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 0,
    cost: 0,
  });
});
