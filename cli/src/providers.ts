/**
 * Picks the model provider (Gemini or Claude) and builds the ChatModel.
 *
 * provider "auto": Gemini if its credentials are set, else Claude if
 * Anthropic credentials are in the environment. An `ant auth login`
 * profile is not visible from the environment, so with only that sign-in,
 * set "provider": "claude".
 */
import { ClaudeModel } from "./claude.js";
import { DEFAULT_MODELS, type Config } from "./config.js";
import { GeminiModel, geminiCredentialsFromEnv, type ChatModel } from "./llm.js";

export type Provider = "gemini" | "claude";

export function claudeCredentialsInEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return true;
  // Workload Identity Federation
  return Boolean(env.ANTHROPIC_FEDERATION_RULE_ID && env.ANTHROPIC_ORGANIZATION_ID && (env.ANTHROPIC_IDENTITY_TOKEN_FILE || env.ANTHROPIC_IDENTITY_TOKEN));
}

export function resolveProvider(config: Pick<Config, "provider">, env: NodeJS.ProcessEnv = process.env): Provider | null {
  if (config.provider !== "auto") return config.provider;
  if (geminiCredentialsFromEnv(env)) return "gemini";
  if (claudeCredentialsInEnv(env)) return "claude";
  return null;
}

/** The model name for a provider; a model meant for the other provider is ignored. */
export function resolveModelName(provider: Provider, configured?: string): { name: string; warning?: string } {
  if (!configured) return { name: DEFAULT_MODELS[provider] };
  const looksClaude = /^claude-/.test(configured);
  const looksGemini = /^gemini-/.test(configured);
  if ((provider === "claude" && looksGemini) || (provider === "gemini" && looksClaude)) {
    return {
      name: DEFAULT_MODELS[provider],
      warning: `model "${configured}" is not a ${provider === "claude" ? "Claude" : "Gemini"} model; using ${DEFAULT_MODELS[provider]}`,
    };
  }
  return { name: configured };
}

export interface ModelChoice {
  provider: Provider | null;
  model: ChatModel | null;
  warning?: string;
}

export function createModel(config: Config, env: NodeJS.ProcessEnv = process.env): ModelChoice {
  if (config.diagnose === "off") return { provider: null, model: null };
  const provider = resolveProvider(config, env);
  if (!provider) return { provider: null, model: null };
  const { name, warning } = resolveModelName(provider, config.model);
  if (provider === "gemini") {
    const creds = geminiCredentialsFromEnv(env);
    if (!creds) return { provider, model: null, warning: "provider is gemini but GEMINI_API_KEY is not set" };
    return { provider, model: new GeminiModel(name, creds), warning };
  }
  // The SDK resolves Claude credentials itself (env vars or an `ant auth login` profile).
  return { provider, model: new ClaudeModel(name, { effort: config.effort }), warning };
}

export const NO_MODEL_HINT =
  "Set GEMINI_API_KEY, or ANTHROPIC_API_KEY (or run `ant auth login` and set \"provider\": \"claude\"), to let SiteMedic diagnose and fix this.";
