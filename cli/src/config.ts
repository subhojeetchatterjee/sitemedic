import fs from "node:fs";
import path from "node:path";
import type { Price } from "./pricing.js";

export const CONFIG_FILE = "sitemedic.config.json";
export const STATE_DIR = ".sitemedic";

export type DiagnoseMode = "auto" | "ask" | "off";
export type ProviderSetting = "auto" | "gemini" | "claude" | "ollama";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const DEFAULT_MODELS = {
  gemini: "gemini-2.5-pro",
  claude: "claude-opus-5-6",
  ollama: "qwen2.5-coder:14b",
} as const;

export interface Config {
  /** Which model provider diagnoses: auto picks whichever has credentials (Gemini first). */
  provider: ProviderSetting;
  /** Model override; defaults to DEFAULT_MODELS for the active provider. */
  model?: string;
  /** Claude only: how much reasoning effort to spend per turn. */
  effort: Effort;
  /** auto: investigate every new issue; ask: prompt first; off: only warn. */
  diagnose: DiagnoseMode;
  /** Max investigation tool calls per incident. */
  maxSteps: number;
  /** `run` mode: how many fix → re-run cycles before giving up. */
  maxAttempts: number;
  /** `watch` mode: how long to watch for the same error after a fix. */
  verifyWindowMs: number;
  /** Optional command that must succeed for a fix to count as verified. */
  verifyCommand?: string;
  /** Default command for `sitemedic watch` when none is given. */
  command?: string;
  /** Extra paths SiteMedic must never read or modify (globs). */
  protectedPaths: string[];
  /** Stop investigating (and ask for a conclusion) once a diagnosis has cost this much, in USD. 0 = no cap. */
  maxCostPerIncident: number;
  /**
   * Let the model re-run the failing command while investigating (run_check).
   * Off by default: it runs your command (in `run` mode the wrapped command,
   * in `watch` mode only verifyCommand), which may have side effects.
   */
  allowCheckRuns: boolean;
  /** Price overrides, USD per million tokens, keyed by model-id prefix. */
  prices?: Record<string, Price>;
  /** Output lines (regex) that should never trigger an incident. */
  ignoreOutput: string[];
  /** `watch` mode: restart a crashed process when project files change. */
  restartOnChange: boolean;
}

export const DEFAULT_CONFIG: Config = {
  provider: "auto",
  effort: "medium",
  diagnose: "auto",
  maxSteps: 12,
  maxAttempts: 3,
  maxCostPerIncident: 1,
  allowCheckRuns: false,
  verifyWindowMs: 8000,
  protectedPaths: [],
  ignoreOutput: [],
  restartOnChange: true,
};

/** Never read, never written: files that usually hold secrets. */
export const DEFAULT_PRIVATE = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  "*credentials*.json",
  "*-key.json",
  "*service-account*.json",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git/**",
  `${STATE_DIR}/**`,
];

/** Readable but never written by a fix. */
export const DEFAULT_READ_ONLY = [
  "node_modules/**",
  ".venv/**",
  "venv/**",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "go.sum",
  "Cargo.lock",
  "vendor/**",
  "target/**",
];

/** Template env files are fine to read: they document variables without values. */
export const PRIVATE_EXCEPTIONS = [".env.example", ".env.sample", ".env.template", ".env.dist"];

export interface ConfigOverrides {
  provider?: ProviderSetting;
  model?: string;
  diagnose?: DiagnoseMode;
  verifyCommand?: string;
  maxAttempts?: number;
}

export function loadConfig(root: string, overrides: ConfigOverrides = {}): Config {
  const file = path.join(root, CONFIG_FILE);
  let fromFile: Partial<Config> = {};
  if (fs.existsSync(file)) {
    try {
      fromFile = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Config>;
    } catch (err) {
      throw new Error(`Could not parse ${CONFIG_FILE}: ${(err as Error).message}`);
    }
  }
  const fromEnv: Partial<Config> = {};
  if (process.env.SITEMEDIC_MODEL) fromEnv.model = process.env.SITEMEDIC_MODEL;
  if (process.env.SITEMEDIC_PROVIDER) fromEnv.provider = process.env.SITEMEDIC_PROVIDER as ProviderSetting;

  const merged: Config = { ...DEFAULT_CONFIG, ...fromFile, ...fromEnv };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) (merged as unknown as Record<string, unknown>)[k] = v;
  }
  if (!["auto", "ask", "off"].includes(merged.diagnose)) merged.diagnose = "auto";
  if (!["auto", "gemini", "claude", "ollama"].includes(merged.provider)) {
    throw new Error(`provider must be "auto", "gemini", "claude" or "ollama" (got ${JSON.stringify(merged.provider)})`);
  }
  if (!["low", "medium", "high", "xhigh", "max"].includes(merged.effort)) {
    throw new Error(`effort must be one of low, medium, high, xhigh, max (got ${JSON.stringify(merged.effort)})`);
  }
  return merged;
}
