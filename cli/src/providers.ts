/**
 * Picks the model provider (Gemini or Claude) and builds the ChatModel.
 *
 * provider "auto": Gemini if its credentials are set, else Claude if
 * Anthropic credentials are in the environment or an `ant auth login`
 * profile exists.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeModel } from "./claude.js";
import { DEFAULT_MODELS, type Config } from "./config.js";
import { GeminiModel, geminiCredentialsFromEnv, type ChatModel } from "./llm.js";
import { OllamaModel } from "./ollama.js";

/** "ollama" (local models) is never picked by auto: set it explicitly. */
export type Provider = "gemini" | "claude" | "ollama";

const PROVIDER_LABEL: Record<Provider, string> = { gemini: "Gemini", claude: "Claude", ollama: "Ollama" };

export function claudeCredentialsInEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return true;
  // Workload Identity Federation
  return Boolean(env.ANTHROPIC_FEDERATION_RULE_ID && env.ANTHROPIC_ORGANIZATION_ID && (env.ANTHROPIC_IDENTITY_TOKEN_FILE || env.ANTHROPIC_IDENTITY_TOKEN));
}

/** Where the Anthropic SDK and `ant` keep profiles (same lookup order as the SDK). */
export function anthropicConfigDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  if (env.ANTHROPIC_CONFIG_DIR) return env.ANTHROPIC_CONFIG_DIR;
  if (platform === "win32") {
    if (env.APPDATA) return path.join(env.APPDATA, "Anthropic");
    if (env.USERPROFILE) return path.join(env.USERPROFILE, "AppData", "Roaming", "Anthropic");
    return null;
  }
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "anthropic");
  const home = env.HOME || os.homedir();
  return home ? path.join(home, ".config", "anthropic") : null;
}

/**
 * Has `ant auth login` set up a profile? Only checks that a profile config
 * file exists (configs/<profile>.json); credentials are never read here.
 */
export function antProfileExists(env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = anthropicConfigDir(env);
  if (!dir) return false;
  try {
    return fs.readdirSync(path.join(dir, "configs")).some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}

export function resolveProvider(
  config: Pick<Config, "provider">,
  env: NodeJS.ProcessEnv = process.env,
  hasAntProfile: () => boolean = () => antProfileExists(env),
): Provider | null {
  if (config.provider !== "auto") return config.provider;
  if (geminiCredentialsFromEnv(env)) return "gemini";
  if (claudeCredentialsInEnv(env) || hasAntProfile()) return "claude";
  return null;
}

/** The model name for a provider; a model meant for the other provider is ignored. */
export function resolveModelName(provider: Provider, configured?: string): { name: string; warning?: string } {
  if (!configured) return { name: DEFAULT_MODELS[provider] };
  const family: Provider | null = /^claude-/.test(configured) ? "claude" : /^gemini-/.test(configured) ? "gemini" : null;
  // Hosted model ids are prefixed; anything else is taken as an Ollama tag.
  const mismatch = provider === "ollama" ? family !== null : family !== null && family !== provider;
  if (mismatch) {
    return {
      name: DEFAULT_MODELS[provider],
      warning: `model "${configured}" is not a${provider === "ollama" ? "n" : ""} ${PROVIDER_LABEL[provider]} model; using ${DEFAULT_MODELS[provider]}`,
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
  if (provider === "ollama") return { provider, model: new OllamaModel(name), warning };
  // The SDK resolves Claude credentials itself (env vars or an `ant auth login` profile).
  return { provider, model: new ClaudeModel(name, { effort: config.effort }), warning };
}

export const NO_MODEL_HINT = "Set GEMINI_API_KEY, or run `ant auth login` (or set ANTHROPIC_API_KEY), to let SiteMedic diagnose and fix this.";
