import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { groveBaseUrl, groveModelList } from "../src/grove.js";
import { groveDefaultModelId, groveModels } from "../src/model-catalog.js";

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

test("DPI_PROVIDER=grove selects the grove provider", async () => {
  const home = await tempHome();
  try {
    const config = loadConfig([], {
      DPI_HOME: home,
      DPI_ENV_FILE: join(home, "missing.env"),
      DPI_TOKEN: token,
      DPI_PROVIDER: "grove",
    });
    assert.equal(config.provider, "grove");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("every Grove model resolves a pi-ai template and the gateway path of its api", () => {
  const gateway = "https://grove.example.test";
  const models = groveModelList(gateway);
  assert.equal(models.length, groveModels.length);
  for (const m of models) {
    assert.equal(m.provider, "grove");
    const path = m.api === "anthropic-messages" ? "/anthropic" : "/openai/v1";
    assert.equal(m.baseUrl, `${gateway}${path}`, m.id);
    assert.ok(m.contextWindow > 0, m.id);
    assert.equal((m.compat as Record<string, unknown>).allowedFallbackModels, undefined, m.id);
  }
});

test("GROVE_BASE_URL is required for the grove provider", () => {
  assert.throws(() => groveBaseUrl({}), /GROVE_BASE_URL/);
  assert.equal(groveBaseUrl({ GROVE_BASE_URL: "https://grove.example.test/" }), "https://grove.example.test");
});

test("a grove store routes and validates Grove model ids", async () => {
  const home = await tempHome();
  const previous = process.env.GROVE_BASE_URL;
  process.env.GROVE_BASE_URL = "https://grove.example.test";
  try {
    const store = await Store.open({
      dataDir: join(home, "data"),
      startDirs: [join(home, "work")],
      name: "test",
      provider: "grove",
    });
    try {
      assert.deepEqual(store.routedModel(undefined), { provider: "grove", modelId: groveDefaultModelId });
      const modelId = "gpt-6.2-sol";
      assert.deepEqual(store.validateModel({ provider: "grove", modelId }), { provider: "grove", modelId });
      await assert.rejects(
        async () => store.validateModel({ provider: "fireworks", modelId: "accounts/fireworks/models/glm-5p3" }),
        /Unknown model/,
      );
    } finally {
      await store.close();
    }
  } finally {
    if (previous === undefined) delete process.env.GROVE_BASE_URL;
    else process.env.GROVE_BASE_URL = previous;
    await rm(home, { recursive: true, force: true });
  }
});
