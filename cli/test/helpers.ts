import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ChatModel, ChatSession, SendOptions, ToolCall, ToolResult, Turn } from "../src/llm.js";
import type { Usage } from "../src/pricing.js";

type Script = Array<ToolCall[] | ((results: ToolResult[]) => ToolCall[])>;

/** A scripted model: each entry is the tool calls for one turn. */
export class FakeModel implements ChatModel {
  readonly sessions: FakeSession[] = [];
  constructor(
    private turns: Script,
    readonly name = "fake-model",
    /** Usage reported with every turn. */
    private usage?: Usage,
  ) {}
  session(systemPrompt: string): ChatSession {
    const s = new FakeSession(this.turns, systemPrompt, this.usage);
    this.sessions.push(s);
    return s;
  }
}

export class FakeSession implements ChatSession {
  readonly received: Array<{ message?: string; results?: ToolResult[]; opts?: SendOptions }> = [];
  private i = 0;
  constructor(
    private turns: Script,
    readonly systemPrompt: string,
    private usage?: Usage,
  ) {}
  async start(message: string, opts?: SendOptions): Promise<Turn> {
    this.received.push({ message, opts });
    return this.next([]);
  }
  async reply(results: ToolResult[], opts?: SendOptions): Promise<Turn> {
    this.received.push({ results, opts });
    return this.next(results);
  }
  private next(results: ToolResult[]): Turn {
    const t = this.turns[this.i++];
    if (!t) throw new Error("FakeModel script exhausted");
    return { calls: typeof t === "function" ? t(results) : t, text: "", usage: this.usage };
  }
}

export function tempProject(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sitemedic-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (opts.git) {
    const run = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    run("init", "-q");
    run("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
    run("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  }
  return fs.realpathSync(dir);
}
