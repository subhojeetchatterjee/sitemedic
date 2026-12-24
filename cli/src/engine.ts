/**
 * One incident, end to end:
 *   warn → diagnose (built-in quick fix or the model) → show plan → ask
 *   → apply (with backup) → verify → offer undo → write report.
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { kindLabel } from "./detect.js";
import { diagnose, type CheckCommand, type Diagnosis, type Incident, type TraceStep } from "./diagnose.js";
import { History, type IncidentRecord, type IncidentStatus } from "./history.js";
import { incidentEvent, planEvent, type Emit } from "./ide.js";
import type { ChatModel } from "./llm.js";
import { describeAction, preparePlan, renderDiff, type PreparedPlan } from "./plan.js";
import { formatCost, formatTokens, totalTokens } from "./pricing.js";
import { NO_MODEL_HINT } from "./providers.js";
import { quickFix } from "./quickfix.js";
import { applyPlan, restoreFromManifest, type ApplyResult } from "./remediate.js";
import type { Prompter } from "./runner.js";
import { c, truncate, type Reporter } from "./ui.js";
import type { Workspace } from "./workspace.js";

/** Notes the developer writes for SiteMedic (conventions, how to run things); sent with every diagnosis. */
export const NOTES_FILE = "SITEMEDIC.md";

export type VerifyResult = { status: "verified" | "unverified" | "still_failing"; detail: string };

export interface HandleOptions {
  /** Called after a fix is applied. Omit to let the caller verify (run mode). */
  verify?: (applied: ApplyResult) => Promise<VerifyResult>;
  /** Called when the plan asks for a restart and there is no verify step. */
  restart?: () => Promise<void>;
  /** The command run_check may re-run (used only when config.allowCheckRuns). */
  check?: CheckCommand;
}

export interface Outcome {
  status: IncidentStatus;
  record: IncidentRecord;
  applied?: ApplyResult;
  summary?: string;
}

export interface EngineDeps {
  ws: Workspace;
  config: Config;
  reporter: Reporter;
  prompter: Prompter;
  history: History;
  /** null when no model is configured. */
  model: ChatModel | null;
  /** Editor integration events (`--ide`). */
  emit?: Emit;
}

export class Engine {
  constructor(private d: EngineDeps) {}

  alert(incident: Incident): void {
    const { signal } = incident;
    const body = [c.bold(truncate(signal.message, 300))];
    const loc = signal.locations[0];
    if (loc) body.push(c.gray(`at ${loc.file}:${loc.line}${loc.column ? `:${loc.column}` : ""}`));
    if (signal.locations.length > 1) body.push(c.gray(`  +${signal.locations.length - 1} more location(s)`));
    body.push(c.gray(`incident ${incident.id}`));
    this.d.reporter.panel(`${kindLabel(signal.kind)} — ${signal.title}`, body);
  }

  /** What SiteMedic remembers about this kind of failure, and the developer's project notes. */
  private recall(incident: Incident): Incident {
    const { history, ws } = this.d;
    const past = history
      .all()
      .filter((r) => r.fingerprint === incident.signal.fingerprint && r.id !== incident.id)
      .slice(-5)
      .map((r) => `${r.createdAt.slice(0, 10)} (incident ${r.id}): ${r.status}${r.summary ? ` — ${r.summary}` : ""}`);
    let projectNotes: string | undefined;
    try {
      const notes = path.join(ws.root, NOTES_FILE);
      if (fs.existsSync(notes)) projectNotes = fs.readFileSync(ws.resolve(NOTES_FILE, "read"), "utf8").slice(0, 8000);
    } catch {
      /* unreadable or protected: ignore */
    }
    return { ...incident, pastIncidents: past.length ? past : undefined, projectNotes };
  }

  async handle(incident: Incident, opts: HandleOptions = {}): Promise<Outcome> {
    const { reporter, prompter, history, config, ws } = this.d;
    incident = this.recall(incident);
    const { signal } = incident;
    const now = new Date().toISOString();
    let record: IncidentRecord = {
      id: incident.id,
      createdAt: now,
      updatedAt: now,
      command: incident.command,
      kind: signal.kind,
      title: signal.title,
      message: signal.message,
      fingerprint: signal.fingerprint,
      status: "detected",
    };
    history.upsert(record);
    this.alert(incident);
    const emit = this.d.emit;
    emit?.(incidentEvent(incident.id, signal, ws.root));
    const step = (text: string) => {
      reporter.step(text);
      emit?.({ type: "step", id: incident.id, text });
    };
    if (incident.pastIncidents?.length) {
      const n = incident.pastIncidents.length;
      reporter.note(`seen ${n} time${n === 1 ? "" : "s"} before; last: ${incident.pastIncidents[n - 1]}`);
    }

    const finish = (status: IncidentStatus, extra: Partial<IncidentRecord> = {}, diag?: Diagnosis, applied?: ApplyResult, verify?: VerifyResult): Outcome => {
      record = { ...record, ...extra, status };
      record.report = history.writeReport(incident.id, renderReport(incident, record, diag, applied, verify));
      history.upsert(record);
      emit?.({ type: "status", id: incident.id, status, ...(record.summary ? { summary: record.summary } : {}) });
      return { status, record, applied, summary: extra.summary };
    };

    // 1. Diagnose.
    let diag: Diagnosis | undefined;
    const builtin = quickFix(signal, ws.root);
    if (builtin) {
      try {
        diag = { kind: "fix", prepared: preparePlan(builtin, ws), trace: [] };
      } catch {
        diag = undefined;
      }
    }
    if (!diag) {
      if (config.diagnose === "off") {
        reporter.note("diagnosis is off (diagnose: \"off\"); fix it manually or run with diagnosis enabled.");
        return finish("reported");
      }
      if (!this.d.model) {
        reporter.note(NO_MODEL_HINT);
        return finish("reported");
      }
      if (config.diagnose === "ask" && !(await prompter.confirm(c.bold(`Investigate with ${this.d.model.name}?`), true))) {
        return finish("reported");
      }
      reporter.info(`investigating with ${c.bold(this.d.model.name)}…`);
      diag = await diagnose(incident, ws, this.d.model, {
        maxSteps: config.maxSteps,
        maxCost: config.maxCostPerIncident,
        check: config.allowCheckRuns ? opts.check : undefined,
        prices: config.prices,
        onStep: (s: TraceStep) => (s.tool === "propose_fix" && !s.error ? undefined : step(s.summary)),
      });
      if (diag.spend) {
        const steps = diag.trace.filter((t) => !["propose_fix", "cannot_fix", "budget"].includes(t.tool)).length;
        const tokens = totalTokens(diag.spend.usage);
        reporter.note(`${steps} step${steps === 1 ? "" : "s"} · ${formatTokens(tokens)} tokens · ${formatCost(diag.spend.cost)}`);
        record = { ...record, model: this.d.model.name, steps, tokens, cost: diag.spend.cost };
      }
    }

    if (diag.kind === "error") {
      reporter.fail(`diagnosis failed: ${diag.message}`);
      return finish("diagnosis_failed", {}, diag);
    }
    if (diag.kind === "no_fix") {
      reporter.warn(`no confident fix. ${diag.summary}`);
      if (diag.rootCause) reporter.note(`likely cause: ${diag.rootCause}`);
      for (const s of diag.suggestions) reporter.note(`• ${s}`);
      return finish("no_fix", { summary: diag.summary, rootCause: diag.rootCause }, diag);
    }

    // 2. Show the plan and ask.
    const { prepared } = diag;
    this.showPlan(prepared);
    emit?.(planEvent(incident.id, prepared, ws.root));
    const extra = { summary: prepared.plan.summary, rootCause: prepared.plan.rootCause };
    if (!prompter.interactive) {
      reporter.note("not an interactive terminal: fixes need your approval, so nothing was changed.");
      return finish("reported", extra, diag);
    }
    if (!(await prompter.confirm(c.bold("Apply this fix?"), false))) {
      reporter.info("fix not applied.");
      return finish("rejected", extra, diag);
    }

    // 3. Apply.
    const applied = await applyPlan(prepared, ws, history, incident.id, {
      onStep: (t) => step(t),
      onOutput: (chunk) => {
        for (const l of chunk.split("\n")) if (l.trim()) reporter.note(`  ${truncate(l, 200)}`);
      },
    });
    const files = { ...extra, files: applied.filesWritten };
    if (!applied.ok) {
      reporter.fail(`could not apply the fix: ${applied.error}`);
      if (applied.filesWritten.length) {
        restoreFromManifest(ws, history, incident.id, true);
        reporter.note("file changes were rolled back.");
      }
      return finish("apply_failed", files, diag, applied);
    }
    reporter.ok(`fix applied${applied.filesWritten.length ? ` (undo: ${c.bold(`sitemedic undo ${incident.id}`)})` : ""}`);

    // 4. Verify.
    if (!opts.verify) {
      if (applied.restartRequested && opts.restart) await opts.restart();
      return finish("applied", files, diag, applied);
    }
    reporter.info("verifying…");
    const verify = await opts.verify(applied);
    if (verify.status === "verified") reporter.ok(`verified: ${verify.detail}`);
    else if (verify.status === "unverified") reporter.warn(`no recurrence so far: ${verify.detail}`);
    else {
      reporter.fail(`still failing: ${verify.detail}`);
      if (applied.filesWritten.length && (await prompter.confirm("Undo the fix?", true))) {
        const undo = restoreFromManifest(ws, history, incident.id, true);
        reporter.info(`restored ${undo.restored.join(", ")}`);
        return finish("undone", files, diag, applied, verify);
      }
    }
    return finish(verify.status, files, diag, applied, verify);
  }

  private showPlan(prepared: PreparedPlan): void {
    const { reporter } = this.d;
    const { plan } = prepared;
    const pct = Math.round(plan.confidence * 100);
    const confColor = pct >= 75 ? c.green : pct >= 50 ? c.yellow : c.red;
    reporter.line();
    reporter.line(`  ${c.bold("Diagnosis")} ${c.gray(`(${plan.source === "builtin" ? "built-in" : (this.d.model?.name ?? plan.source)})`)}  ${confColor(`confidence ${pct}%`)}`);
    reporter.line(`  ${c.bold("Cause:")} ${plan.rootCause}`);
    reporter.line(`  ${c.bold("Fix:")}   ${plan.summary}`);
    if (plan.explanation) reporter.line(`  ${c.gray(plan.explanation)}`);
    reporter.line();
    for (const action of plan.actions) {
      reporter.line(`  ${c.cyan("◆")} ${describeAction(action)}${action.reason ? c.gray(` — ${action.reason}`) : ""}`);
      if (action.type === "edit_file" || action.type === "create_file") {
        const f = prepared.files.find((x) => x.file === matchFile(action.file, prepared));
        if (f) for (const l of renderDiff(f.before ?? "", f.after)) reporter.line(`      ${l}`);
      }
    }
    reporter.line();
  }
}

/** Match an action's path to a prepared file entry (actions may use ./ or different separators). */
function matchFile(file: string, prepared: PreparedPlan): string {
  const norm = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return prepared.files.find((f) => f.file === norm)?.file ?? norm;
}

// ── Report ──────────────────────────────────────────────────────────────────

function renderReport(
  incident: Incident,
  record: IncidentRecord,
  diag?: Diagnosis,
  applied?: ApplyResult,
  verify?: VerifyResult,
): string {
  const { signal } = incident;
  const lines: string[] = [];
  lines.push(`# ${kindLabel(signal.kind)}: ${signal.title}`, "");
  lines.push(`- **Incident:** ${record.id}`);
  lines.push(`- **When:** ${record.createdAt}`);
  lines.push(`- **Command:** \`${incident.command}\``);
  if (record.model) lines.push(`- **Model:** ${record.model} (${formatTokens(record.tokens ?? 0)} tokens, ${formatCost(record.cost ?? null)})`);
  lines.push(`- **Status:** ${record.status}`, "");
  lines.push("## What broke", "", "```", ...signal.excerpt.slice(0, 120), "```", "");
  if (diag?.kind === "fix") {
    const { plan } = diag.prepared;
    lines.push("## Diagnosis", "", `**Root cause:** ${plan.rootCause}`, "", `**Fix:** ${plan.summary}`, "");
    if (plan.explanation) lines.push(plan.explanation, "");
    lines.push(`Confidence ${Math.round(plan.confidence * 100)}% (${plan.source}).`, "");
    lines.push("## Proposed actions", "");
    for (const a of plan.actions) lines.push(`- ${describeAction(a)} — ${a.reason}`);
    for (const f of diag.prepared.files) {
      const diff = renderDiff(f.before ?? "", f.after, 3, 400).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
      lines.push("", `\`${f.file}\``, "", "```diff", ...diff, "```");
    }
    lines.push("");
  } else if (diag?.kind === "no_fix") {
    lines.push("## Diagnosis", "", diag.summary, "", `**Likely cause:** ${diag.rootCause}`, "");
    for (const s of diag.suggestions) lines.push(`- ${s}`);
    lines.push("");
  } else if (diag?.kind === "error") {
    lines.push("## Diagnosis", "", `Diagnosis failed: ${diag.message}`, "");
  }
  if (applied) {
    lines.push("## Remediation", "", ...applied.log.map((l) => `- ${l}`));
    if (applied.error) lines.push(`- **Error:** ${applied.error}`);
    lines.push("");
  }
  if (verify) lines.push("## Verification", "", `${verify.status}: ${verify.detail}`, "");
  if (diag && diag.trace.length) {
    lines.push("## Investigation", "", ...diag.trace.map((t, i) => `${i + 1}. ${t.summary}`), "");
  }
  return lines.join("\n");
}
