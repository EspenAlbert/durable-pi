import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

const token = `dpi_${"a".repeat(32)}`;

async function tempHome() {
  return mkdtemp(join(tmpdir(), "dpi-cfg-"));
}

test("DPI_PROVIDER=fireworks selects the fireworks provider", async () => {
  const home = await tempHome();
  try {
    const config = loadConfig([], {
      DPI_HOME: home,
      DPI_ENV_FILE: join(home, "missing.env"),
      DPI_TOKEN: token,
      DPI_PROVIDER: "fireworks",
    });
    assert.equal(config.provider, "fireworks");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a fireworks store routes and validates Fireworks model ids", async () => {
  const home = await tempHome();
  const modelId = "accounts/fireworks/models/deepseek-v4p1-flash-1017";
  try {
    const store = await Store.open({
      dataDir: join(home, "data"),
      startDirs: [join(home, "work")],
      name: "test",
      provider: "fireworks",
    });
    try {
      assert.equal(store.routedModel(undefined).provider, "fireworks");
      assert.equal(store.routedModel(undefined).modelId, modelId);
      assert.deepEqual(store.validateModel({ provider: "fireworks", modelId }), { provider: "fireworks", modelId });
      await assert.rejects(
        async () => store.validateModel({ provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }),
        /Unknown model/,
      );
    } finally {
      await store.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
