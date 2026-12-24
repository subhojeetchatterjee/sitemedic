import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeModel, type ClaudeClient } from "../src/claude.js";
import { classify } from "../src/detect.js";
import { TOOLS, diagnose, validateArgs, type Incident } from "../src/diagnose.js";
import type { ToolSpec } from "../src/llm.js";
import { Workspace } from "../src/workspace.js";
import { tempProject } from "./helpers.js";

type Reply = Partial<Anthropic.Beta.BetaMessage> | Error;

/** Records each request (deep-copied: the session mutates its history) and replays scripted responses. */
class FakeClaude implements ClaudeClient {
  readonly requests: any[] = [];
  constructor(private replies: Reply[]) {}
  beta = {
    messages: {
      stream: (params: any) => {
        this.requests.push(structuredClone(params));
        const next = this.replies.shift();
        return {
          finalMessage: async () => {
            if (!next) throw new Error("script exhausted");
            if (next instanceof Error) throw next;
            return { content: [], stop_reason: "end_turn", stop_details: null, ...next } as Anthropic.Beta.BetaMessage;
          },
        };
      },
    },
  };
}

const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as any;
const text = (t: string) => ({ type: "text", text: t, citations: null }) as any;
const thinking = { type: "thinking", thinking: "", signature: "sig-abc" } as any;
const specs: ToolSpec[] = [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];

describe("ClaudeSession", () => {
  it("sends adaptive thinking, effort, eager input streaming, caching and refusal fallbacks — and never forces tool_choice", async () => {
    const fake = new FakeClaude([{ content: [thinking, toolUse("t1", "read_file", { path: "a.js" })], stop_reason: "tool_use" }]);
    const turn = await new ClaudeModel("claude-opus-5-6", { effort: "high", client: fake }).session("SYS", specs).start("hello");
    expect(turn.calls).toEqual([{ id: "t1", name: "read_file", args: { path: "a.js" } }]);
    const p = fake.requests[0];
    expect(p.model).toBe("claude-opus-5-6");
    expect(p.system).toBe("SYS");
    expect(p.thinking).toEqual({ type: "adaptive" });
    expect(p.output_config).toEqual({ effort: "high" });
    expect(p.cache_control).toEqual({ type: "ephemeral" });
    expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(p.fallbacks).toBe("default");
    expect(p.tool_choice).toBeUndefined();
    expect(p.tools.every((t: any) => t.eager_input_streaming === true && t.input_schema.type === "object")).toBe(true);
    expect(p.max_tokens).toBe(64000);
  });

  it("keeps history append-only: the assistant turn (thinking included) goes back verbatim, results map to tool_use ids", async () => {
    const fake = new FakeClaude([
      { content: [thinking, text("Let me look."), toolUse("t1", "read_file", { path: "a.js" }), toolUse("t2", "read_file", { path: ".env" })], stop_reason: "tool_use" },
      { content: [text("done")], stop_reason: "end_turn" },
    ]);
    const s = new ClaudeModel("claude-opus-5-6", { effort: "medium", client: fake }).session("SYS", specs);
    const first = await s.start("hello");
    expect(first.text).toBe("Let me look.");
    await s.reply([
      { id: "t1", name: "read_file", response: { output: "1| const a = 1;" } },
      { id: "t2", name: "read_file", response: { error: ".env is protected" } },
    ]);
    const msgs = fake.requests[1].messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toEqual(fake.requests[0].messages[0]);
    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].content[0]).toEqual(thinking);
    expect(msgs[2].content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "1| const a = 1;" },
      { type: "tool_result", tool_use_id: "t2", is_error: true, content: ".env is protected" },
    ]);
  });

  it("asks for a conclusion in text (no forced tool_choice) when the budget runs out or no tool was called", async () => {
    const fake = new FakeClaude([
      { content: [toolUse("t1", "read_file", { path: "a.js" })], stop_reason: "tool_use" },
      { content: [text("I think it's a typo.")], stop_reason: "end_turn" },
      { content: [text("ok")], stop_reason: "end_turn" },
    ]);
    const s = new ClaudeModel("claude-opus-5-6", { effort: "medium", client: fake }).session("SYS", specs);
    await s.start("hello");
    const noCall = await s.reply([{ id: "t1", name: "read_file", response: { output: "x" } }], { onlyTools: ["propose_fix", "cannot_fix"] });
    expect(fake.requests[1].messages.at(-1).content.at(-1)).toEqual({ type: "text", text: "Investigation is over. Finish now by calling propose_fix or cannot_fix." });
    expect(fake.requests[1].tool_choice).toBeUndefined();
    expect(noCall.calls).toEqual([]);
    await s.reply([]);
    expect(fake.requests[2].messages.at(-1).content).toEqual([{ type: "text", text: "Continue by calling a tool. When you are done, call propose_fix or cannot_fix." }]);
  });

  it("never runs tool calls from a non-tool_use stop, but still answers them", async () => {
    const fake = new FakeClaude([
      { content: [toolUse("t9", "read_file", { path: "a.js" }), text("…")], stop_reason: "end_turn" },
      { content: [text("ok")], stop_reason: "end_turn" },
    ]);
    const s = new ClaudeModel("claude-opus-5-6", { effort: "medium", client: fake }).session("SYS", specs);
    expect((await s.start("hi")).calls).toEqual([]);
    await s.reply([]);
    expect(fake.requests[1].messages.at(-1).content[0]).toEqual({ type: "tool_result", tool_use_id: "t9", is_error: true, content: "This call was not run." });
  });

  it("refuses to hand out a tool call cut off by max_tokens, and reports refusals", async () => {
    const cut = new FakeClaude([{ content: [toolUse("t1", "read_file", { path: "a" })], stop_reason: "max_tokens" }]);
    await expect(new ClaudeModel("claude-opus-5-6", { effort: "medium", client: cut }).session("S", specs).start("x")).rejects.toThrow(/cut off/);
    const refused = new FakeClaude([{ content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as any }]);
    await expect(new ClaudeModel("claude-opus-5-6", { effort: "medium", client: refused }).session("S", specs).start("x")).rejects.toThrow(/declined.*cyber/);
  });

  it("re-issues a turn after an unparseable tool input, without appending anything; API errors are not retried here", async () => {
    const fake = new FakeClaude([new SyntaxError("Unexpected token in JSON"), { content: [toolUse("t1", "read_file", { path: "a" })], stop_reason: "tool_use" }]);
    const turn = await new ClaudeModel("claude-opus-5-6", { effort: "medium", client: fake }).session("S", specs).start("x");
    expect(turn.calls).toHaveLength(1);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].messages).toEqual(fake.requests[0].messages);

    const auth = new Anthropic.AuthenticationError(401, { type: "error" }, "invalid x-api-key", new Headers());
    const failing = new FakeClaude([auth, { content: [], stop_reason: "end_turn" }]);
    await expect(new ClaudeModel("claude-opus-5-6", { effort: "medium", client: failing }).session("S", specs).start("x")).rejects.toThrow(/ant auth login/);
    expect(failing.requests).toHaveLength(1);
  });

  it("omits adaptive thinking, effort and fallbacks for models that don't take them", async () => {
    const fake = new FakeClaude([{ content: [text("hi")], stop_reason: "end_turn" }]);
    await new ClaudeModel("claude-haiku-4-5", { effort: "medium", client: fake }).session("S", specs).start("x");
    const p = fake.requests[0];
    expect(p.thinking).toBeUndefined();
    expect(p.output_config).toBeUndefined();
    expect(p.fallbacks).toBeUndefined();
    expect(p.betas).toBeUndefined();
  });
});

describe("diagnose with Claude", () => {
  it("validates streamed tool inputs before running them, then returns a validated fix", async () => {
    const root = tempProject({ "calc.js": "exports.add = (a, b) => a - b;\n" });
    const ws = new Workspace(root);
    const signal = classify(["TypeError: add is wrong", `    at add (${root}/calc.js:1:20)`], { root })!;
    const incident: Incident = { id: "i1", signal, command: "node test.js", outputTail: [] };
    const fix = {
      summary: "use +",
      root_cause: "wrong operator",
      confidence: 0.9,
      actions: [{ type: "edit_file", file: "calc.js", reason: "fix", edits: [{ find: "a - b", replace: "a + b" }] }],
    };
    const fake = new FakeClaude([
      // A truncated input: required "actions" missing.
      { content: [toolUse("t1", "propose_fix", { summary: "use +", root_cause: "wrong operator", confidence: 0.9 })], stop_reason: "tool_use" },
      { content: [toolUse("t2", "read_file", { path: 42 }), toolUse("t3", "read_file", { path: "calc.js" })], stop_reason: "tool_use" },
      { content: [toolUse("t4", "propose_fix", fix)], stop_reason: "tool_use" },
    ]);
    const d = await diagnose(incident, ws, new ClaudeModel("claude-opus-5-6", { effort: "medium", client: fake }), { maxSteps: 5 });
    expect(d.kind).toBe("fix");
    if (d.kind === "fix") expect(d.prepared.files[0]!.after).toBe("exports.add = (a, b) => a + b;\n");
    const r1 = fake.requests[1].messages.at(-1).content[0];
    expect(r1).toMatchObject({ tool_use_id: "t1", is_error: true });
    expect(r1.content).toMatch(/arguments\.actions is required/);
    const r2 = fake.requests[2].messages.at(-1).content;
    expect(r2[0]).toMatchObject({ tool_use_id: "t2", is_error: true });
    expect(r2[0].content).toMatch(/arguments\.path must be a string/);
    expect(r2[1]).toMatchObject({ tool_use_id: "t3" });
    expect(r2[1].content).toContain("1| exports.add");
  });
});

describe("validateArgs", () => {
  const propose = TOOLS.find((t) => t.name === "propose_fix")!.parameters;
  it("accepts a well-formed fix and rejects wrong types, bad enums, and missing fields", () => {
    const ok = { summary: "s", root_cause: "r", confidence: 0.5, actions: [{ type: "restart", reason: "x" }] };
    expect(validateArgs(propose, ok)).toBeNull();
    expect(validateArgs(propose, { ...ok, confidence: "high" })).toMatch(/confidence must be a number/);
    expect(validateArgs(propose, { ...ok, actions: [{ type: "rm", reason: "x" }] })).toMatch(/must be one of/);
    expect(validateArgs(propose, { ...ok, actions: [{ type: "edit_file", reason: "x", edits: [{ find: "a" }] }] })).toMatch(/edits\[0\]\.replace is required/);
    expect(validateArgs(propose, "nope")).toMatch(/must be an object/);
  });
});
