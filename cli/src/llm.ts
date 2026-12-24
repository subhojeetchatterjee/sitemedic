/**
 * The model behind diagnosis. `ChatSession` is a tiny interface so the
 * ReAct loop can be tested with a scripted fake; `GeminiSession` is the real
 * implementation on top of @google/genai.
 */
import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type FunctionDeclaration,
  type GenerateContentConfig,
} from "@google/genai";
import type { Usage } from "./pricing.js";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id?: string;
  name: string;
  response: Record<string, unknown>;
}

export interface Turn {
  calls: ToolCall[];
  text: string;
  /** Tokens spent producing this turn (all requests it took). */
  usage?: Usage;
}

export interface SendOptions {
  /** Restrict the next turn to these tools (used to force a conclusion). */
  onlyTools?: string[];
}

export interface ChatSession {
  start(userMessage: string, opts?: SendOptions): Promise<Turn>;
  reply(results: ToolResult[], opts?: SendOptions): Promise<Turn>;
}

export interface ChatModel {
  readonly name: string;
  /** Runs on this machine (no per-token cost). */
  readonly local?: boolean;
  session(systemPrompt: string, tools: ToolSpec[]): ChatSession;
}

// ── Gemini ──────────────────────────────────────────────────────────────────

export interface GeminiCredentials {
  apiKey?: string;
  vertex?: { project: string; location: string };
}

/** Credentials from the environment, or null when none are configured. */
export function geminiCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): GeminiCredentials | null {
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (apiKey) return { apiKey };
  if (/^(1|true|yes)$/i.test(env.GOOGLE_GENAI_USE_VERTEXAI ?? "") && env.GOOGLE_CLOUD_PROJECT) {
    return { vertex: { project: env.GOOGLE_CLOUD_PROJECT, location: env.GOOGLE_CLOUD_LOCATION || "us-central1" } };
  }
  return null;
}

export class GeminiModel implements ChatModel {
  private client: GoogleGenAI;

  constructor(
    readonly name: string,
    creds: GeminiCredentials,
  ) {
    this.client = creds.apiKey
      ? new GoogleGenAI({ apiKey: creds.apiKey })
      : new GoogleGenAI({ vertexai: true, project: creds.vertex!.project, location: creds.vertex!.location });
  }

  session(systemPrompt: string, tools: ToolSpec[]): ChatSession {
    return new GeminiSession(this.client, this.name, systemPrompt, tools);
  }
}

class GeminiSession implements ChatSession {
  private contents: Content[] = [];
  private declarations: FunctionDeclaration[];

  constructor(
    private client: GoogleGenAI,
    private model: string,
    private systemPrompt: string,
    tools: ToolSpec[],
  ) {
    this.declarations = tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parameters,
    }));
  }

  start(userMessage: string, opts?: SendOptions): Promise<Turn> {
    this.contents.push({ role: "user", parts: [{ text: userMessage }] });
    return this.generate(opts);
  }

  reply(results: ToolResult[], opts?: SendOptions): Promise<Turn> {
    const parts = results.map((r) => ({ functionResponse: { id: r.id, name: r.name, response: r.response } }));
    this.contents.push({
      role: "user",
      // A turn with no calls to answer still needs a user turn: ask for a conclusion.
      parts: parts.length ? parts : [{ text: "Finish now by calling propose_fix or cannot_fix." }],
    });
    return this.generate(opts);
  }

  private async generate(opts?: SendOptions): Promise<Turn> {
    const config: GenerateContentConfig = {
      systemInstruction: this.systemPrompt,
      temperature: 0.2,
      tools: [{ functionDeclarations: this.declarations }],
      toolConfig: {
        functionCallingConfig: {
          // Every turn must be a tool call, so the loop always ends in an
          // explicit propose_fix / cannot_fix instead of free text.
          mode: FunctionCallingConfigMode.ANY,
          ...(opts?.onlyTools ? { allowedFunctionNames: opts.onlyTools } : {}),
        },
      },
    };

    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await this.client.models.generateContent({ model: this.model, contents: this.contents, config });
        const content = res.candidates?.[0]?.content;
        // Keep the model turn verbatim: it carries thought signatures that
        // Gemini needs to continue multi-step function calling.
        if (content) this.contents.push({ role: "model", parts: content.parts ?? [] });
        const parts = content?.parts ?? [];
        const text = parts
          .filter((p) => typeof p.text === "string" && !p.thought)
          .map((p) => p.text)
          .join("")
          .trim();
        const meta = res.usageMetadata;
        const cached = meta?.cachedContentTokenCount ?? 0;
        const usage: Usage = {
          inputTokens: Math.max(0, (meta?.promptTokenCount ?? 0) + (meta?.toolUsePromptTokenCount ?? 0) - cached),
          // Thinking tokens are billed as output.
          outputTokens: (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
        };
        const calls: ToolCall[] = parts
          .filter((p) => p.functionCall?.name)
          .map((p) => ({
            id: p.functionCall!.id,
            name: p.functionCall!.name!,
            args: (p.functionCall!.args ?? {}) as Record<string, unknown>,
          }));
        if (!calls.length && !text) {
          const reason = res.candidates?.[0]?.finishReason ?? res.promptFeedback?.blockReason ?? "empty response";
          throw new Error(`Gemini returned no tool call (${reason})`);
        }
        return { calls, text, usage };
      } catch (err) {
        lastErr = err;
        const status = (err as { status?: number }).status;
        const retryable = status === undefined ? /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(String(err)) : status === 429 || status >= 500;
        if (!retryable || attempt === 3) break;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    throw new Error(describeGeminiError(lastErr));
  }
}

function describeGeminiError(err: unknown): string {
  const status = (err as { status?: number }).status;
  const msg = err instanceof Error ? err.message : String(err);
  if (status === 400 && /API key/i.test(msg)) return "Gemini rejected the API key (check GEMINI_API_KEY).";
  if (status === 401 || status === 403) return `Gemini denied the request (${status}): ${msg}`;
  if (status === 404) return `Gemini model not found (${msg}). Set "model" in sitemedic.config.json or SITEMEDIC_MODEL.`;
  if (status === 429) return "Gemini rate limit or quota exceeded; try again shortly.";
  return `Gemini request failed: ${msg}`;
}
