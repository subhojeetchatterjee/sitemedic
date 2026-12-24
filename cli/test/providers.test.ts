import { describe, expect, it } from "vitest";
import { ClaudeModel } from "../src/claude.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { GeminiModel } from "../src/llm.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { antProfileExists, createModel, resolveModelName, resolveProvider } from "../src/providers.js";

/** An env with no Anthropic profile on disk, whatever this machine has. */
const NO_PROFILE = { ANTHROPIC_CONFIG_DIR: path.join(os.tmpdir(), "sitemedic-no-such-dir") };
const env = (e: Record<string, string> = {}) => ({ ...NO_PROFILE, ...e });

describe("provider selection", () => {
  it("auto prefers Gemini, falls back to Claude credentials, else none", () => {
    expect(resolveProvider({ provider: "auto" }, env({ GEMINI_API_KEY: "g" }))).toBe("gemini");
    expect(resolveProvider({ provider: "auto" }, env({ ANTHROPIC_API_KEY: "a" }))).toBe("claude");
    expect(resolveProvider({ provider: "auto" }, env({ ANTHROPIC_AUTH_TOKEN: "a" }))).toBe("claude");
    expect(resolveProvider({ provider: "auto" }, env({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" }))).toBe("gemini");
    expect(resolveProvider({ provider: "auto" }, env({}))).toBeNull();
  });

  it("an explicit provider wins (Claude may be signed in via `ant auth login`, invisible to env)", () => {
    expect(resolveProvider({ provider: "claude" }, env({}))).toBe("claude");
    expect(resolveProvider({ provider: "claude" }, env({ GEMINI_API_KEY: "g" }))).toBe("claude");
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
    const claude = createModel({ ...DEFAULT_CONFIG, provider: "claude" }, env({}));
    expect(claude.model).toBeInstanceOf(ClaudeModel);
    expect(claude.model?.name).toBe("claude-opus-5-6");
    const gemini = createModel({ ...DEFAULT_CONFIG }, env({ GEMINI_API_KEY: "g" }));
    expect(gemini.model).toBeInstanceOf(GeminiModel);
    expect(createModel({ ...DEFAULT_CONFIG, diagnose: "off" }, env({ GEMINI_API_KEY: "g" })).model).toBeNull();
    expect(createModel({ ...DEFAULT_CONFIG, provider: "gemini" }, env({})).warning).toMatch(/GEMINI_API_KEY/);
  });

  it("auto picks Claude when an `ant auth login` profile exists (checked by file name only)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sitemedic-ant-"));
    expect(antProfileExists({ ANTHROPIC_CONFIG_DIR: dir })).toBe(false);
    fs.mkdirSync(path.join(dir, "configs"));
    fs.writeFileSync(path.join(dir, "configs", "default.json"), "{}");
    expect(antProfileExists({ ANTHROPIC_CONFIG_DIR: dir })).toBe(true);
    expect(resolveProvider({ provider: "auto" }, { ANTHROPIC_CONFIG_DIR: dir })).toBe("claude");
    expect(resolveProvider({ provider: "auto" }, { ANTHROPIC_CONFIG_DIR: dir, GEMINI_API_KEY: "g" })).toBe("gemini");
  });
});
