/**
 * The sitemedic `--ide` protocol (version 1), and the editor-independent
 * pieces of the extension (so they can be tested without VS Code).
 * Source of truth: cli/src/ide.ts.
 */
import * as path from "path";

export const PROTOCOL = 1;

export interface Location {
  file: string;
  line: number;
  column?: number;
}

export type IdeEvent =
  | { type: "hello"; protocol: number; version: string; mode: string; command: string; root: string; model: string | null }
  | { type: "incident"; id: string; kind: string; title: string; message: string; locations: Location[] }
  | { type: "step"; id: string; text: string }
  | {
      type: "plan";
      id: string;
      source: string;
      summary: string;
      rootCause: string;
      explanation?: string;
      confidence: number;
      actions: Array<{ type: string; description: string; reason: string }>;
      files: Array<{ file: string; before: string | null; after: string }>;
      patch: string;
    }
  | { type: "question"; qid: number; id?: string; text: string; defaultYes: boolean }
  | { type: "status"; id: string; status: string; summary?: string }
  | { type: "exit"; code: number };

export type IdeCommand = { type: "answer"; qid: number; yes: boolean } | { type: "restart" } | { type: "stop" };

/** Splits a byte stream into JSON events; ignores lines that are not JSON. */
export class EventStream {
  private buffer = "";
  constructor(private onEvent: (e: IdeEvent) => void) {}
  push(chunk: Buffer | string): void {
    this.buffer += chunk.toString();
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const e = JSON.parse(line) as IdeEvent;
        if (e && typeof e.type === "string") this.onEvent(e);
      } catch {
        /* not an event */
      }
    }
  }
}

export interface CliSettings {
  cliPath?: string;
  nodePath?: string;
  provider?: string;
}

/**
 * How to start sitemedic: an explicit cli.js, the project's own install, or npx.
 * Returns argv (without the sitemedic subcommand) and whether a shell is needed.
 */
export function resolveCli(root: string, s: CliSettings, exists: (p: string) => boolean, platform = process.platform): { argv: string[]; shell: boolean } {
  const node = s.nodePath || "node";
  if (s.cliPath) return { argv: [node, s.cliPath], shell: false };
  const local = path.join(root, "node_modules", "sitemedic", "dist", "cli.js");
  if (exists(local)) return { argv: [node, local], shell: false };
  // npx is npx.cmd on Windows, which needs a shell.
  return { argv: ["npx", "--yes", "sitemedic"], shell: platform === "win32" };
}

export function sitemedicArgs(mode: "watch" | "run", command: string, s: CliSettings): string[] {
  const args = [mode, "--ide"];
  if (s.provider) args.push("--provider", s.provider);
  if (command.trim()) args.push("--", command.trim());
  return args;
}

/** Is this the question that applies a proposed fix? */
export const isApplyQuestion = (text: string) => /apply this fix/i.test(text);

/** Statuses after which an incident's problems are no longer current. */
export const RESOLVED = new Set(["applied", "verified", "unverified"]);

export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}
