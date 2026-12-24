/**
 * Local incident log in .sitemedic/ (gitignored): history.json for the CLI,
 * one markdown report per incident, and file backups for undo.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import type { SignalKind } from "./detect.js";

export type IncidentStatus =
  | "detected"
  | "reported" // warned only (no model, diagnosis off, or not interactive)
  | "no_fix"
  | "diagnosis_failed"
  | "rejected"
  | "applied" // fix applied, not verified (run mode verifies on the next run)
  | "verified"
  | "unverified" // applied, no recurrence seen, but nothing proved it
  | "still_failing"
  | "apply_failed"
  | "undone";

export interface IncidentRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  command: string;
  kind: SignalKind;
  title: string;
  message: string;
  fingerprint: string;
  status: IncidentStatus;
  summary?: string;
  rootCause?: string;
  /** Files written by the applied fix (project-relative). */
  files?: string[];
  /** Model that diagnosed it, tokens used and estimated USD (null = unknown price). */
  model?: string;
  /** Investigation tool calls the model made. */
  steps?: number;
  tokens?: number;
  cost?: number | null;
  report?: string;
}

export function newIncidentId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export class History {
  readonly dir: string;
  private file: string;

  constructor(root: string) {
    this.dir = path.join(root, STATE_DIR);
    this.file = path.join(this.dir, "history.json");
  }

  ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const gi = path.join(this.dir, ".gitignore");
    // Self-ignoring state dir, so nothing here is committed even without `sitemedic init`.
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, "*\n");
  }

  all(): IncidentRecord[] {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as IncidentRecord[];
    } catch {
      return [];
    }
  }

  get(idOrPrefix: string): IncidentRecord | undefined {
    const all = this.all();
    return all.find((r) => r.id === idOrPrefix) ?? all.filter((r) => r.id.startsWith(idOrPrefix) || r.id.endsWith(idOrPrefix)).pop();
  }

  upsert(record: IncidentRecord): void {
    this.ensureDir();
    const all = this.all().filter((r) => r.id !== record.id);
    all.push({ ...record, updatedAt: new Date().toISOString() });
    // Keep the log bounded.
    const trimmed = all.slice(-500);
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2));
    fs.renameSync(tmp, this.file);
  }

  update(id: string, patch: Partial<IncidentRecord>): IncidentRecord | undefined {
    const current = this.all().find((r) => r.id === id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.upsert(next);
    return next;
  }

  backupDir(id: string): string {
    return path.join(this.dir, "backups", id);
  }

  reportPath(id: string): string {
    return path.join(this.dir, "incidents", `${id}.md`);
  }

  writeReport(id: string, markdown: string): string {
    const p = this.reportPath(id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, markdown);
    return p;
  }
}
