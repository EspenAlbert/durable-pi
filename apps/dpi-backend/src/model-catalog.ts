// Source: https://agenticengineer.com/model-stack, retrieved 2026-10-05.
// Active S+, S, A and B models, matched to https://openrouter.ai/api/v1/models.
// Gemini 4 Argon is rolling out and has no OpenRouter listing at this snapshot.
export const curatedModels = [
  {
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    tier: "S+",
    icon: "anthropic.png",
  },
  {
    id: "anthropic/claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    tier: "S+",
    icon: "anthropic.png",
  },
  {
    id: "anthropic/claude-fable-5.1",
    name: "Claude Fable 5.1",
    tier: "S+",
    icon: "anthropic.png",
  },
  {
    id: "openai/gpt-6-astra",
    name: "GPT-6 Astra",
    tier: "S+",
    icon: "openai.png",
  },
  {
    id: "anthropic/claude-opus-5",
    name: "Opus 5",
    tier: "S+",
    icon: "anthropic.png",
  },
  {
    id: "openai/gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    tier: "S+",
    icon: "openai.png",
  },
  {
    id: "anthropic/claude-fable-5",
    name: "Fable 5",
    tier: "S",
    icon: "anthropic.png",
  },
  {
    id: "meta/muse-spark-1.3",
    name: "Muse Spark 1.3",
    tier: "S",
    icon: "meta.png",
  },
  {
    id: "openai/gpt-6-sol",
    name: "GPT-6 Sol",
    tier: "S",
    icon: "openai.png",
  },
  {
    id: "x-ai/grok-4.7",
    name: "Grok 4.7",
    tier: "S",
    icon: "grok.png",
  },
  {
    id: "xiaomi/mimo-v2.6-pro",
    name: "MiMo-V2.6-Pro",
    tier: "S",
    icon: "xiaomi.png",
  },
  {
    id: "x-ai/grok-4.6",
    name: "Grok 4.6",
    tier: "S",
    icon: "grok.png",
  },
  {
    id: "z-ai/glm-5.3",
    name: "GLM-5.3",
    tier: "A",
    icon: "zai.png",
  },
  {
    id: "moonshotai/kimi-k3",
    name: "Kimi K3",
    tier: "A",
    icon: "kimi.png",
  },
  {
    id: "openai/gpt-5.6-terra",
    name: "GPT 5.6 Terra",
    tier: "A",
    icon: "openai.png",
  },
  {
    id: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    tier: "A",
    icon: "gemini.png",
  },
  {
    id: "qwen/qwen3.8-2.4t-a95b",
    name: "Qwen3.8-2.4T-A95B",
    tier: "A",
    icon: "qwen.png",
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    tier: "A",
    icon: "deepseek.png",
  },
  {
    id: "google/gemini-3.7-flash",
    name: "Gemini 3.7 Flash",
    tier: "A",
    icon: "gemini.png",
  },
  {
    id: "anthropic/claude-sonnet-5",
    name: "Sonnet 5",
    tier: "A",
    icon: "anthropic.png",
  },
  {
    id: "openai/gpt-6-luna",
    name: "GPT-6 Luna",
    tier: "A",
    icon: "openai.png",
  },
  {
    id: "xiaomi/mimo-v2.6-flash",
    name: "MiMo-V2.6-Flash",
    tier: "A",
    icon: "xiaomi.png",
  },
  {
    id: "openai/gpt-5.6-luna",
    name: "GPT 5.6 Luna",
    tier: "A",
    icon: "openai.png",
  },
  {
    id: "deepseek/deepseek-v4-pro-0813",
    name: "DeepSeek V4 Pro 0813",
    tier: "A",
    icon: "deepseek.png",
  },
  {
    id: "z-ai/glm-5.2",
    name: "GLM-5.2",
    tier: "A",
    icon: "zai.png",
  },
  {
    id: "z-ai/glm-5.3-flash",
    name: "GLM-5.3-Flash",
    tier: "B",
    icon: "zai.png",
  },
  {
    id: "google/gemini-3.1-pro-preview",
    name: "Gemini 3.1 Pro",
    tier: "B",
    icon: "gemini.png",
  },
  {
    id: "minimax/minimax-m3",
    name: "MiniMax-M3",
    tier: "B",
    icon: "minimax.png",
  },
  {
    id: "google/gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash-Lite",
    tier: "B",
    icon: "gemini.png",
  },
] as const;
export const defaultModelId = "anthropic/claude-sonnet-5.5";

/** Chat models from @earendil-works/pi-ai's Fireworks catalog (pi-ai 1.10.0). */
export const fireworksModels = [
  {
    id: "accounts/fireworks/models/kimi-k3",
    name: "Kimi K3",
    tier: "A",
    icon: "kimi.png",
  },
  {
    id: "accounts/fireworks/models/glm-5p3",
    name: "GLM 5.3",
    tier: "A",
    icon: "zai.png",
  },
  {
    id: "accounts/fireworks/models/qwen3p8-max",
    name: "Qwen3.8 Max",
    tier: "A",
    icon: "qwen.png",
  },
  {
    id: "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    tier: "A",
    icon: "deepseek.png",
  },
  {
    id: "accounts/fireworks/models/minimax-m3",
    name: "MiniMax-M3",
    tier: "B",
    icon: "minimax.png",
  },
] as const;
export const fireworksDefaultModelId = "accounts/fireworks/models/deepseek-v4p1-flash-1017";

/**
 * Models served by the Grove AI gateway (GROVE_BASE_URL), ids as the gateway lists them.
 * `from` names the pi-ai 1.10.0 catalog entry that supplies cost, context and thinking levels.
 * `api` is how the gateway is called: Claude and Qwen through /anthropic, GPT through /openai/v1
 * Responses (Chat Completions rejects tools with reasoning_effort), the rest through /openai/v1
 * Chat Completions.
 */
export const groveModels = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", tier: "S+", icon: "anthropic.png", from: "anthropic:claude-opus-5-5", api: "anthropic-messages" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tier: "S+", icon: "anthropic.png", from: "anthropic:claude-sonnet-5-5", api: "anthropic-messages" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", tier: "S+", icon: "anthropic.png", from: "anthropic:claude-fable-5-2", api: "anthropic-messages" },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", tier: "S+", icon: "openai.png", from: "openai:gpt-6.3-astra", api: "openai-responses" },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", tier: "S", icon: "openai.png", from: "openai:gpt-6.2-sol", api: "openai-responses" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", tier: "A", icon: "kimi.png", from: "fireworks:accounts/fireworks/models/kimi-k3p1-pro", api: "openai-completions" },
  { id: "glm-5.3", name: "GLM-5.3", tier: "A", icon: "zai.png", from: "fireworks:accounts/fireworks/models/glm-5p3", api: "openai-completions" },
  { id: "qwen-4-max", name: "Qwen 4 Max", tier: "A", icon: "qwen.png", from: "fireworks:accounts/fireworks/models/qwen4-max", api: "anthropic-messages" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", tier: "B", icon: "anthropic.png", from: "anthropic:claude-haiku-5-5", api: "anthropic-messages" },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", tier: "B", icon: "openai.png", from: "openai:gpt-5.6-luna", api: "openai-responses" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", tier: "B", icon: "zai.png", from: "fireworks:accounts/fireworks/models/glm-5p3-flash", api: "openai-completions" },
] as const;
export const groveDefaultModelId = "claude-sonnet-5-5";
