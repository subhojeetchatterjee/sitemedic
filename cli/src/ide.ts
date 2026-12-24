/**
 * Machine-readable mode for editor integrations (`--ide`).
 *
 * Events are JSON lines on file descriptor 3 (the editor opens it as a pipe);
 * the editor answers on stdin, one JSON object per line. The wrapped
 * command's output and SiteMedic's human-readable UI are unchanged on
 * stdout/stderr, so the editor can show them in a terminal or output panel.
 *
 * Protocol version 1:
 *   → {type:"hello", protocol:1, version, mode, command, root, model}
 *   → {type:"incident", id, kind, title, message, locations:[{file (absolute), line, column?}]}
 *   → {type:"step", id, text}
 *   → {type:"plan", id, source, summary, rootCause, explanation?, confidence, actions:[{type, description, reason}],
 *                    files:[{file (absolute), before (null = new file), after}], patch}
 *   → {type:"question", qid, id?, text, defaultYes}
 *   → {type:"status", id, status, summary?}
 *   → {type:"exit", code}
 *   ← {type:"answer", qid, yes}
 *   ← {type:"restart"}  ← {type:"stop"}
 */
import fs from "node:fs";
import path from "node:path";
import type { Signal } from "./detect.js";
import type { IncidentStatus } from "./history.js";
import { unifiedPatch } from "./patch.js";
import { describeAction, type PreparedPlan } from "./plan.js";
import type { ManagedProcess, Prompter } from "./runner.js";
import { stripAnsi } from "./ui.js";

export const IDE_PROTOCOL = 1;

export type IdeEvent =
  | { type: "hello"; protocol: number; version: string; mode: string; command: string; root: string; model: string | null }
  | { type: "incident"; id: string; kind: string; title: string; message: string; locations: Array<{ file: string; line: number; column?: number }> }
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
  | { type: "status"; id: string; status: IncidentStatus; summary?: string }
  | { type: "exit"; code: number };

export type IdeCommand = { type: "answer"; qid: number; yes: boolean } | { type: "restart" } | { type: "stop" };

export type Emit = (e: IdeEvent) => void;

export function incidentEvent(id: string, signal: Signal, root: string): IdeEvent {
  return {
    type: "incident",
    id,
    kind: signal.kind,
    title: signal.title,
    message: signal.message,
    locations: signal.locations.map((l) => ({ file: path.join(root, l.file), line: l.line, ...(l.column !== undefined ? { column: l.column } : {}) })),
  };
}

export function planEvent(id: string, prepared: PreparedPlan, root: string): IdeEvent {
  const { plan } = prepared;
  return {
    type: "plan",
    id,
    source: plan.source,
    summary: plan.summary,
    rootCause: plan.rootCause,
    ...(plan.explanation ? { explanation: plan.explanation } : {}),
    confidence: plan.confidence,
    actions: plan.actions.map((a) => ({ type: a.type, description: stripAnsi(describeAction(a)), reason: a.reason })),
    files: prepared.files.map((f) => ({ file: path.join(root, f.file), before: f.before, after: f.after })),
    patch: unifiedPatch(prepared.files.map((f) => ({ file: f.file, before: f.before, after: f.after }))),
  };
}

/** The fd-3 event channel plus the stdin command reader. */
export class IdeChannel {
  private qid = 0;
  private waiting = new Map<number, (yes: boolean) => void>();
  private buffer = "";
  onRestart?: () => void;
  onStop?: () => void;
  /** Incident the next question belongs to (set by the engine). */
  currentIncident?: string;

  constructor(
    private write: (line: string) => void = fdWriter(3),
    input: NodeJS.ReadableStream | null = process.stdin,
  ) {
    input?.on("data", (d: Buffer | string) => this.onData(String(d)));
    input?.on("end", () => {
      // The editor went away: answer "no" to anything pending and stop.
      for (const resolve of this.waiting.values()) resolve(false);
      this.waiting.clear();
      this.onStop?.();
    });
  }

  emit: Emit = (e) => {
    try {
      this.write(`${JSON.stringify(e)}\n`);
    } catch {
      /* editor closed the channel */
    }
  };

  ask(text: string, defaultYes: boolean): Promise<boolean> {
    const qid = ++this.qid;
    return new Promise((resolve) => {
      this.waiting.set(qid, resolve);
      this.emit({ type: "question", qid, ...(this.currentIncident ? { id: this.currentIncident } : {}), text: stripAnsi(text), defaultYes });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let cmd: IdeCommand;
      try {
        cmd = JSON.parse(line) as IdeCommand;
      } catch {
        continue;
      }
      if (cmd.type === "answer") {
        const resolve = this.waiting.get(cmd.qid);
        if (resolve) {
          this.waiting.delete(cmd.qid);
          resolve(cmd.yes === true);
        }
      } else if (cmd.type === "restart") this.onRestart?.();
      else if (cmd.type === "stop") this.onStop?.();
    }
  }
}

function fdWriter(fd: number): (line: string) => void {
  let ok = true;
  try {
    fs.fstatSync(fd);
  } catch {
    ok = false;
  }
  if (!ok) throw new Error(`--ide needs file descriptor ${fd} open for events (the editor extension provides it)`);
  return (line) => fs.writeSync(fd, line);
}

/** Questions go to the editor; the answer is the user's click there. */
export class IdePrompter implements Prompter {
  readonly interactive = true;
  target: { proc: ManagedProcess | null; onRestart?: () => void } = { proc: null };
  constructor(private channel: IdeChannel) {}
  confirm(question: string, defaultYes: boolean): Promise<boolean> {
    return this.channel.ask(question, defaultYes);
  }
}
