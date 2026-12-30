// The Grove AI gateway as a pi-ai provider (DPI_PROVIDER=grove): GROVE_BASE_URL is the gateway's
// origin, GROVE_API_KEY its key. One provider, two gateway paths: each model carries the baseUrl of
// the API it is called with (<origin>/anthropic, <origin>/openai/v1).
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { groveModels } from "./model-catalog.js";

type GroveApi = (typeof groveModels)[number]["api"];

const API_PATH: Record<GroveApi, string> = {
  "anthropic-messages": "/anthropic",
  "openai-completions": "/openai/v1",
  "openai-responses": "/openai/v1",
};

/** The gateway origin from GROVE_BASE_URL, without a trailing slash. */
export function groveBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.GROVE_BASE_URL?.trim().replace(/\/+$/, "");
  if (!url) throw Error("DPI_PROVIDER=grove needs GROVE_BASE_URL, the Grove gateway origin (https://<host>)");
  return url;
}

const templateSources: Record<string, () => Provider> = {
  anthropic: () => anthropicProvider(),
  fireworks: fireworksProvider,
  openai: openaiProvider,
};

/** The catalog entry a Grove model copies cost, context and thinking levels from. */
function template(from: string): Model<any> {
  const [source, ...rest] = from.split(":");
  const id = rest.join(":");
  const model = templateSources[source]?.().getModels().find((m) => m.id === id);
  if (!model) throw Error(`Grove model template ${from} is not in the pi-ai catalog`);
  return model;
}

export function groveModelList(baseUrl = groveBaseUrl()): Model<GroveApi>[] {
  return groveModels.map((entry) => {
    const base = template(entry.from);
    // The gateway rejects Anthropic's server-side model fallbacks ("omit fallbacks").
    const { allowedFallbackModels: _, ...compat } = (base.compat ?? {}) as Record<string, unknown>;
    return {
      ...base,
      id: entry.id,
      name: entry.name,
      provider: "grove",
      api: entry.api,
      baseUrl: `${baseUrl}${API_PATH[entry.api]}`,
      compat,
    } as Model<GroveApi>;
  });
}

export function groveProvider(baseUrl = groveBaseUrl()): Provider<GroveApi> {
  return createProvider({
    id: "grove",
    name: "Grove",
    baseUrl,
    auth: { apiKey: envApiKeyAuth("Grove API key", ["GROVE_API_KEY"]) },
    models: groveModelList(baseUrl),
    api: {
      "anthropic-messages": anthropicMessagesApi(),
      "openai-completions": openAICompletionsApi(),
      "openai-responses": openAIResponsesApi(),
    },
  });
}
