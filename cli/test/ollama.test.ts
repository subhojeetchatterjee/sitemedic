import { describe, expect, it } from "vitest";
import { classify } from "../src/detect.js";
import { diagnose, type Incident } from "../src/diagnose.js";
import { OllamaModel, ollamaHost } from "../src/ollama.js";
import { resolveModelName } from "../src/providers.js";
import { Workspace } from "../src/workspace.js";
import { tempProject } from "./helpers.js";

/** A fake Ollama server: records requests, replays assistant messages. */
function fakeOllama(replies: Array<Record<string, unknown>>) {
  const requests: any[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:14b" }] }));
    requests.push(JSON.parse(String(init!.body)));
    const message = replies.shift() ?? { role: "assistant", content: "" };
    return new Response(JSON.stringify({ message, done: true, prompt_eval_count: 1200, eval_count: 80 }));
  }) as typeof fetch;
  return { f, requests };
}

describe("Ollama provider", () => {
  it("runs the diagnosis loop with native tool calls, matching results by order", async () => {
    const root = tempProject({ "calc.js": "exports.add = (a, b) => a - b;\n" });
    const signal = classify(["TypeError: wrong", `    at add (${root}/calc.js:1:20)`], { root })!;
    const incident: Incident = { id: "i", signal, command: "node t.js", outputTail: [] };
    const { f, requests } = fakeOllama([
      { role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "calc.js" } } }] },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            function: {
              name: "propose_fix",
              // Some models send arguments as a JSON string.
              arguments: JSON.stringify({ summary: "use +", root_cause: "minus", confidence: 0.8, actions: [{ type: "edit_file", file: "calc.js", reason: "r", edits: [{ find: "a - b", replace: "a + b" }] }] }),
            },
          },
        ],
      },
    ]);
    const model = new OllamaModel("qwen2.5-coder:14b", { host: "http://ollama.test", fetch: f });
    const d = await diagnose(incident, new Workspace(root), model, { maxSteps: 5 });
    expect(d.kind).toBe("fix");
    expect(d.spend).toEqual({ usage: { inputTokens: 2400, outputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0 });
    expect(requests[0].tools.map((t: any) => t.function.name)).toContain("propose_fix");
    expect(requests[0].stream).toBe(false);
    const second = requests[1].messages;
    expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ function: { name: "read_file" } }] });
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_name: "read_file" });
    expect(second.at(-1).content).toContain("1| exports.add");
  });

  it("checks the server and the model, and explains missing ones", async () => {
    const { f } = fakeOllama([]);
    expect(await new OllamaModel("qwen2.5-coder:14b", { host: "http://x", fetch: f }).check()).toBeNull();
    expect(await new OllamaModel("llama3.1", { host: "http://x", fetch: f }).check()).toMatch(/ollama pull llama3.1/);
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await new OllamaModel("m", { host: "http://x", fetch: down }).check()).toMatch(/ollama serve/);
  });

  it("host and model naming", () => {
    expect(ollamaHost({})).toBe("http://127.0.0.1:11434");
    expect(ollamaHost({ OLLAMA_HOST: "0.0.0.0:11434/" })).toBe("http://0.0.0.0:11434");
    expect(resolveModelName("ollama", "llama3.1:8b")).toEqual({ name: "llama3.1:8b" });
    expect(resolveModelName("ollama", "claude-opus-5-6").warning).toMatch(/not an Ollama model/);
    expect(resolveModelName("claude", "my-gateway-model")).toEqual({ name: "my-gateway-model" });
  });
});
