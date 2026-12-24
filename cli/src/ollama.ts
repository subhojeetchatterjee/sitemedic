/**
 * Local models through Ollama's chat API (http://127.0.0.1:11434 by default,
 * or OLLAMA_HOST). Nothing leaves the machine. Tool calling quality depends on
 * the model; pick one that supports tools (e.g. qwen2.5-coder, llama3.1).
 */
import type { ChatModel, ChatSession, SendOptions, ToolCall, ToolResult, ToolSpec, Turn } from "./llm.js";
import type { Usage } from "./pricing.js";

type Fetch = typeof fetch;

interface OllamaToolCall {
  function: { name: string; arguments: Record<string, unknown> | string };
}

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
  thinking?: string;
}

interface OllamaChatResponse {
  message?: OllamaMessage;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

export function ollamaHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434";
  const withScheme = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
  return withScheme.replace(/\/+$/, "");
}

export class OllamaModel implements ChatModel {
  readonly local = true;
  private host: string;
  private fetch: Fetch;

  constructor(
    readonly name: string,
    opts: { host?: string; fetch?: Fetch } = {},
  ) {
    this.host = opts.host ?? ollamaHost();
    this.fetch = opts.fetch ?? fetch;
  }

  session(systemPrompt: string, tools: ToolSpec[]): ChatSession {
    return new OllamaSession(this.fetch, this.host, this.name, systemPrompt, tools);
  }

  /** Is the server up and the model pulled? */
  async check(): Promise<string | null> {
    try {
      const res = await this.fetch(`${this.host}/api/tags`);
      if (!res.ok) return `Ollama at ${this.host} answered ${res.status}`;
      const body = (await res.json()) as { models?: Array<{ name: string }> };
      const names = (body.models ?? []).map((m) => m.name);
      const want = this.name.includes(":") ? this.name : `${this.name}:latest`;
      if (!names.includes(want) && !names.includes(this.name)) return `model ${this.name} is not pulled (run: ollama pull ${this.name})`;
      return null;
    } catch (err) {
      return `cannot reach Ollama at ${this.host} (${(err as Error).message}); start it with \`ollama serve\``;
    }
  }
}

class OllamaSession implements ChatSession {
  private messages: OllamaMessage[];
  private tools: unknown[];
  /** Ollama has no call ids; results are matched by order, ids are synthetic. */
  private seq = 0;

  constructor(
    private fetch: Fetch,
    private host: string,
    private model: string,
    system: string,
    specs: ToolSpec[],
  ) {
    this.messages = [{ role: "system", content: system }];
    this.tools = specs.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  start(userMessage: string): Promise<Turn> {
    this.messages.push({ role: "user", content: userMessage });
    return this.generate();
  }

  reply(results: ToolResult[], opts?: SendOptions): Promise<Turn> {
    for (const r of results) {
      const { output, error } = r.response as { output?: unknown; error?: unknown };
      const content = error !== undefined ? `ERROR: ${String(error)}` : typeof output === "string" ? output : JSON.stringify(r.response);
      this.messages.push({ role: "tool", tool_name: r.name, content });
    }
    if (opts?.onlyTools || !results.length) {
      this.messages.push({ role: "user", content: `Finish now by calling ${(opts?.onlyTools ?? ["propose_fix", "cannot_fix"]).join(" or ")}.` });
    }
    return this.generate();
  }

  private async generate(): Promise<Turn> {
    let res: Response;
    try {
      res = await this.fetch(`${this.host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, messages: this.messages, tools: this.tools, stream: false, options: { temperature: 0.2 } }),
      });
    } catch (err) {
      throw new Error(`cannot reach Ollama at ${this.host} (${(err as Error).message}); start it with \`ollama serve\``);
    }
    const body = (await res.json().catch(() => ({}))) as OllamaChatResponse;
    if (!res.ok || body.error) {
      const msg = body.error ?? `HTTP ${res.status}`;
      if (/not found/i.test(msg)) throw new Error(`Ollama model ${this.model} not found (run: ollama pull ${this.model})`);
      if (/does not support tools/i.test(msg)) throw new Error(`Ollama model ${this.model} does not support tool calling; pick one that does (e.g. qwen2.5-coder)`);
      throw new Error(`Ollama request failed: ${msg}`);
    }
    const message = body.message ?? { role: "assistant", content: "" };
    // Keep the assistant turn as returned (with its tool calls) so results line up.
    this.messages.push({ role: "assistant", content: message.content ?? "", ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) });
    const calls: ToolCall[] = (message.tool_calls ?? []).map((tc) => {
      const id = `call_${++this.seq}`;
      return { id, name: tc.function.name, args: parseArgs(tc.function.arguments) };
    });
    const usage: Usage = { inputTokens: body.prompt_eval_count ?? 0, outputTokens: body.eval_count ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    return { calls, text: (message.content ?? "").trim(), usage };
  }
}

function parseArgs(raw: Record<string, unknown> | string | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    // Invalid JSON: diagnose.ts validates arguments and tells the model what was wrong.
    return { __invalid_json: raw };
  }
}
