/**
 * Token usage and cost estimates. Prices are list prices in USD per million
 * tokens and are approximate (long-context tiers, batch and regional pricing
 * are ignored). Override or add models with "prices" in sitemedic.config.json.
 */

export interface Usage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Price {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

export function addUsage(a: Usage, b: Usage | undefined): Usage {
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

export const totalTokens = (u: Usage) => u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/** Prices by model-id prefix; the longest matching prefix wins. */
export const DEFAULT_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4": { input: 5, output: 25 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.31 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.025 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.075 },
};

export function priceFor(model: string, overrides: Record<string, Price> = {}): Price | null {
  const table = { ...DEFAULT_PRICES, ...overrides };
  let best: string | null = null;
  for (const prefix of Object.keys(table)) {
    if (model.startsWith(prefix) && (!best || prefix.length > best.length)) best = prefix;
  }
  return best ? table[best]! : null;
}

/** Estimated cost in USD, or null when the model's price is unknown. */
export function estimateCost(model: string, u: Usage, overrides?: Record<string, Price>): number | null {
  const p = priceFor(model, overrides);
  if (!p) return null;
  // Defaults where a price is not listed: cache reads 10% of input, 5-minute cache writes 125%.
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  const cacheWrite = p.cacheWrite ?? p.input * 1.25;
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * cacheRead + u.cacheWriteTokens * cacheWrite) / 1e6;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export function formatCost(usd: number | null): string {
  if (usd === null) return "cost unknown";
  if (usd < 0.01) return "<$0.01";
  return `~$${usd.toFixed(2)}`;
}
