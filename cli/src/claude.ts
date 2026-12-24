/**
 * Claude implementation of ChatModel, on @anthropic-ai/sdk.
 *
 * A manual tool loop (the diagnosis loop owns tool execution and the human
 * approval comes after it). Rules this follows:
 * - History is append-only and every assistant turn is pushed back verbatim:
 *   thinking blocks are bound to the conversation and must not be edited.
 * - Forced tool_choice is rejected by current models, so a conclusion is
 *   requested in text instead (see reply()).
 * - Requests stream (finalMessage()) with eager_input_streaming on each tool,
 *   so tool inputs are NOT validated by the API: diagnose.ts validates every
 *   call against its schema before running it, and calls are only handed out
 *   when stop_reason is "tool_use".
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Effort } from "./config.js";
import type { ChatModel, ChatSession, SendOptions, ToolResult, ToolSpec, Turn } from "./llm.js";
import { addUsage, emptyUsage, type Usage } from "./pricing.js";

type StreamParams = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];
type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;
type BetaTextBlockParam = Anthropic.Beta.BetaTextBlockParam;
type BetaToolUseBlock = Anthropic.Beta.BetaToolUseBlock;

/** The slice of the SDK client this module uses (tests pass a fake). */
export interface ClaudeClient {
  beta: { messages: { stream(params: StreamParams): { finalMessage(): Promise<BetaMessage> } } };
}

/** Server-side refusal fallback: on a policy decline, the API re-runs the request on a suitable model. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;
/** Models that take adaptive thinking + output_config.effort. */
const ADAPTIVE_MODELS = /^claude-(fable|mythos|opus-(5|4-[678])|sonnet-(5|4-6)|haiku-5)/;

const MAX_TOKENS = 64_000;
const MAX_REISSUES = 2;
const MAX_PAUSES = 5;

export class ClaudeModel implements ChatModel {
  private client: ClaudeClient;

  constructor(
    readonly name: string,
    private opts: { effort: Effort; client?: ClaudeClient } = { effort: "medium" },
  ) {
    // Zero-arg client: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile.
    this.client = opts.client ?? new Anthropic({ maxRetries: 3 });
  }

  session(systemPrompt: string, tools: ToolSpec[]): ChatSession {
    return new ClaudeSession(this.client, this.name, this.opts.effort, systemPrompt, tools);
  }
}

class ClaudeSession implements ChatSession {
  private messages: BetaMessageParam[] = [];
  /** Results owed for tool_use blocks that were not handed to the loop (must still be answered). */
  private unanswered: BetaToolResultBlockParam[] = [];
  private tools: Anthropic.Beta.BetaTool[];

  constructor(
    private client: ClaudeClient,
    private model: string,
    private effort: Effort,
    private system: string,
    specs: ToolSpec[],
  ) {
    this.tools = specs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
      eager_input_streaming: true,
    }));
  }

  start(userMessage: string): Promise<Turn> {
    this.messages.push({ role: "user", content: userMessage });
    return this.generate();
  }

  reply(results: ToolResult[], opts?: SendOptions): Promise<Turn> {
    const content: Array<BetaToolResultBlockParam | BetaTextBlockParam> = [...this.unanswered, ...results.map(toResultBlock)];
    this.unanswered = [];
    if (opts?.onlyTools) {
      content.push({ type: "text", text: `Investigation is over. Finish now by calling ${opts.onlyTools.join(" or ")}.` });
    } else if (!content.length) {
      content.push({ type: "text", text: "Continue by calling a tool. When you are done, call propose_fix or cannot_fix." });
    }
    this.messages.push({ role: "user", content });
    return this.generate();
  }

  private params(): StreamParams {
    const adaptive = ADAPTIVE_MODELS.test(this.model);
    return {
      model: this.model,
      max_tokens: MAX_TOKENS,
      system: this.system,
      tools: this.tools,
      messages: this.messages,
      // Caches the growing conversation, so each turn re-reads the prefix from cache.
      cache_control: { type: "ephemeral" },
      ...(adaptive ? { thinking: { type: "adaptive" as const }, output_config: { effort: this.effort } } : {}),
      ...(FALLBACK_MODELS.test(this.model) ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
    };
  }

  private async generate(): Promise<Turn> {
    let reissues = 0;
    let pauses = 0;
    let usage = emptyUsage();
    for (;;) {
      let msg: BetaMessage;
      try {
        msg = await this.client.beta.messages.stream(this.params()).finalMessage();
      } catch (err) {
        // A tool input the SDK could not parse, or a dropped connection: re-issue
        // the same turn (nothing was appended). API errors were already retried by the SDK.
        const fatal = err instanceof Anthropic.APIError || err instanceof Anthropic.CredentialsError;
        if (fatal || reissues++ >= MAX_REISSUES) throw new Error(describeClaudeError(err));
        continue;
      }

      usage = addUsage(usage, usageOf(msg));
      const toolUses = msg.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
      const stop = msg.stop_reason as string | null;

      if (stop === "refusal") {
        const details = msg.stop_details;
        const category = details?.type === "refusal" ? details.category : null;
        throw new Error(`Claude declined to continue${category ? ` (${category})` : ""}.`);
      }
      if (stop === "model_context_window_exceeded") {
        throw new Error("the investigation outgrew Claude's context window.");
      }
      if (stop === "server_timeout") {
        // Nothing usable came back; re-issue the same turn.
        if (reissues++ >= MAX_REISSUES) throw new Error("Claude's request timed out on the server.");
        continue;
      }
      if (stop === "schema_enforcement_failed") {
        // Discard the response and run none of its calls; resending can succeed.
        if (reissues++ >= MAX_REISSUES) throw new Error("Claude's tool call never matched the schema.");
        continue;
      }
      if (stop === "max_tokens" && toolUses.length) {
        // A cut-off tool input can still parse as a valid partial object: never run it.
        throw new Error("Claude's response was cut off (max_tokens) in the middle of a tool call.");
      }

      this.messages.push({ role: "assistant", content: msg.content });

      if (stop === "pause_turn") {
        if (++pauses > MAX_PAUSES) throw new Error("Claude's turn stayed paused.");
        continue;
      }

      const text = msg.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
        .trim();

      if (stop === "tool_use") {
        return {
          text,
          usage,
          calls: toolUses.map((b) => ({
            id: b.id,
            name: b.name,
            args: b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : {},
          })),
        };
      }
      // end_turn (or similar) can still carry tool_use blocks, e.g. from a model
      // that declined before a fallback took over: don't run them, but answer them.
      this.unanswered = toolUses.map((b) => ({
        type: "tool_result" as const,
        tool_use_id: b.id,
        is_error: true,
        content: "This call was not run.",
      }));
      return { calls: [], text, usage };
    }
  }
}

function usageOf(msg: BetaMessage): Usage {
  const u = msg.usage;
  if (!u) return emptyUsage();
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

function toResultBlock(r: ToolResult): BetaToolResultBlockParam {
  if (!r.id) throw new Error(`tool result for ${r.name} has no tool_use id`);
  const { error, output } = r.response as { error?: unknown; output?: unknown };
  if (error !== undefined) return { type: "tool_result", tool_use_id: r.id, is_error: true, content: String(error) };
  return { type: "tool_result", tool_use_id: r.id, content: typeof output === "string" ? output : JSON.stringify(r.response) };
}

export function describeClaudeError(err: unknown): string {
  if (err instanceof Anthropic.CredentialsError) {
    return "no Claude credentials found. Run `ant auth login` or set ANTHROPIC_API_KEY.";
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return "Claude rejected the credentials. Run `ant auth login` or set ANTHROPIC_API_KEY.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) return `Claude denied the request: ${err.message}`;
  if (err instanceof Anthropic.NotFoundError) {
    return `Claude model not found (${err.message}). Set "model" in sitemedic.config.json or SITEMEDIC_MODEL.`;
  }
  if (err instanceof Anthropic.RateLimitError) return "Claude rate limit reached; try again shortly.";
  if (err instanceof Anthropic.BadRequestError) return `Claude rejected the request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return "Could not reach the Claude API (network error).";
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${err.message}`.trim();
  return `Claude request failed: ${err instanceof Error ? err.message : String(err)}`;
}
