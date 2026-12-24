import { describe, expect, it } from "vitest";
import { ClaudeModel } from "../src/claude.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { GeminiModel } from "../src/llm.js";
import { createModel, resolveModelName, resolveProvider } from "../src/providers.js";

describe("provider selection", () => {
  it("auto prefers Gemini, falls back to Claude credentials, else none", () => {
    expect(resolveProvider({ provider: "auto" }, { GEMINI_API_KEY: "g" })).toBe("gemini");
    expect(resolveProvider({ provider: "auto" }, { ANTHROPIC_API_KEY: "a" })).toBe("claude");
    expect(resolveProvider({ provider: "auto" }, { ANTHROPIC_AUTH_TOKEN: "a" })).toBe("claude");
    expect(resolveProvider({ provider: "auto" }, { GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" })).toBe("gemini");
    expect(resolveProvider({ provider: "auto" }, {})).toBeNull();
  });

  it("an explicit provider wins (Claude may be signed in via `ant auth login`, invisible to env)", () => {
    expect(resolveProvider({ provider: "claude" }, {})).toBe("claude");
    expect(resolveProvider({ provider: "claude" }, { GEMINI_API_KEY: "g" })).toBe("claude");
  });

  it("uses per-provider default models and ignores a model meant for the other provider", () => {
    expect(resolveModelName("claude")).toEqual({ name: "claude-opus-5-6" });
    expect(resolveModelName("gemini")).toEqual({ name: "gemini-2.5-pro" });
    expect(resolveModelName("claude", "claude-sonnet-5-6")).toEqual({ name: "claude-sonnet-5-6" });
    const mismatch = resolveModelName("claude", "gemini-2.5-pro");
    expect(mismatch.name).toBe("claude-opus-5-6");
    expect(mismatch.warning).toMatch(/not a Claude model/);
  });

  it("builds the right model", () => {
    const claude = createModel({ ...DEFAULT_CONFIG, provider: "claude" }, {});
    expect(claude.model).toBeInstanceOf(ClaudeModel);
    expect(claude.model?.name).toBe("claude-opus-5-6");
    const gemini = createModel({ ...DEFAULT_CONFIG }, { GEMINI_API_KEY: "g" });
    expect(gemini.model).toBeInstanceOf(GeminiModel);
    expect(createModel({ ...DEFAULT_CONFIG, diagnose: "off" }, { GEMINI_API_KEY: "g" }).model).toBeNull();
    expect(createModel({ ...DEFAULT_CONFIG, provider: "gemini" }, {}).warning).toMatch(/GEMINI_API_KEY/);
  });
});
