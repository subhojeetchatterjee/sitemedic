/**
 * `sitemedic ci -- <command>`: run once in CI; on failure, diagnose and
 * publish the proposed fix (job summary, a patch file, and optionally a PR
 * review with suggestions). Never changes the checkout. Exits with the
 * command's own exit code, so the job still fails.
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { kindLabel, type Signal } from "./detect.js";
import { diagnose, type Diagnosis } from "./diagnose.js";
import { GitHubClient, buildReview, pullRequestFromEnv } from "./github.js";
import { History, newIncidentId } from "./history.js";
import type { ChatModel } from "./llm.js";
import { replacements, unifiedPatch, type FileChange, type Replacement } from "./patch.js";
import { describeAction, preparePlan } from "./plan.js";
import { formatCost, formatTokens, totalTokens } from "./pricing.js";
import { NO_MODEL_HINT } from "./providers.js";
import { quickFix } from "./quickfix.js";
import type { Prompter } from "./runner.js";
import { failureSignal, runOnce } from "./session.js";
import type { Reporter } from "./ui.js";
import type { Workspace } from "./workspace.js";

export interface CiDeps {
  argv: string[];
  shell: boolean;
  ws: Workspace;
  config: Config;
  reporter: Reporter;
  model: ChatModel | null;
  /** Post a review to the pull request (GitHub Actions). */
  github?: boolean;
  /** Where to write the report and patch (default .sitemedic/ci). */
  outDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  passthrough?: boolean;
}

export interface CiResult {
  code: number;
  signal?: Signal;
  diagnosis?: Diagnosis;
  reportPath?: string;
  patchPath?: string;
  reviewUrl?: string;
}

const NEVER: Prompter = { interactive: false, confirm: async () => false };

export async function ciSession(d: CiDeps): Promise<CiResult> {
  const { ws, config, reporter } = d;
  const env = d.env ?? process.env;
  const display = d.argv.join(" ");
  const run = await runOnce({ argv: d.argv, shell: d.shell, ws, config, prompter: NEVER, passthrough: d.passthrough });
  const code = run.code ?? 1;
  if (code === 0) {
    reporter.ok(`${display} passed`);
    return { code: 0 };
  }

  const signal = failureSignal(run.code, run.signals, run.tail, ws.root);
  reporter.fail(`${display} failed (exit ${code}): ${kindLabel(signal.kind)} — ${signal.title}`);

  let diagnosis: Diagnosis | undefined;
  const builtin = quickFix(signal, ws.root);
  if (builtin) {
    try {
      diagnosis = { kind: "fix", prepared: preparePlan(builtin, ws), trace: [] };
    } catch {
      /* fall through to the model */
    }
  }
  const history = new History(ws.root);
  const id = newIncidentId();
  if (!diagnosis && d.model && config.diagnose !== "off") {
    reporter.info(`investigating with ${d.model.name}…`);
    const past = history
      .all()
      .filter((r) => r.fingerprint === signal.fingerprint)
      .slice(-5)
      .map((r) => `${r.createdAt.slice(0, 10)}: ${r.status}${r.summary ? ` — ${r.summary}` : ""}`);
    diagnosis = await diagnose(
      { id, signal, command: display, outputTail: run.tail, pastIncidents: past.length ? past : undefined },
      ws,
      d.model,
      {
        maxSteps: config.maxSteps,
        maxCost: config.maxCostPerIncident,
        prices: config.prices,
        check: config.allowCheckRuns ? { argv: d.argv, shell: d.shell } : undefined,
        onStep: (s) => reporter.step(s.summary),
      },
    );
  } else if (!diagnosis) {
    reporter.note(d.model ? "diagnosis is off." : NO_MODEL_HINT);
  }

  const changes: FileChange[] = diagnosis?.kind === "fix" ? diagnosis.prepared.files.map((f) => ({ file: f.file, before: f.before, after: f.after })) : [];
  const patch = unifiedPatch(changes);
  const outDir = path.resolve(ws.root, d.outDir ?? path.join(".sitemedic", "ci"));
  fs.mkdirSync(outDir, { recursive: true });
  history.ensureDir();
  const patchPath = patch ? path.join(outDir, "fix.patch") : undefined;
  if (patchPath) fs.writeFileSync(patchPath, patch);
  const report = renderCiReport({ signal, display, code, diagnosis, patch, model: d.model, ws, patchFile: patchPath && path.relative(ws.root, patchPath) });
  const reportPath = path.join(outDir, "report.md");
  fs.writeFileSync(reportPath, report);
  history.upsert({
    id,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    command: display,
    kind: signal.kind,
    title: signal.title,
    message: signal.message,
    fingerprint: signal.fingerprint,
    status: diagnosis?.kind === "fix" ? "reported" : diagnosis?.kind === "no_fix" ? "no_fix" : diagnosis ? "diagnosis_failed" : "reported",
    summary: diagnosis?.kind === "fix" ? diagnosis.prepared.plan.summary : diagnosis?.kind === "no_fix" ? diagnosis.summary : undefined,
    ...(diagnosis?.spend && d.model ? { model: d.model.name, tokens: totalTokens(diagnosis.spend.usage), cost: diagnosis.spend.cost } : {}),
  });
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${report}\n`);
  reporter.info(`report: ${path.relative(process.cwd(), reportPath)}${patchPath ? ` · patch: ${path.relative(process.cwd(), patchPath)} (git apply)` : ""}`);

  let reviewUrl: string | undefined;
  if (d.github) {
    const ctx = pullRequestFromEnv(env);
    if (typeof ctx === "string") reporter.warn(`no PR review: ${ctx}`);
    else {
      try {
        const gh = new GitHubClient(ctx, d.fetch);
        const marker = `<!-- sitemedic:${signal.fingerprint}:${ctx.headSha} -->`;
        if (await gh.hasReview(marker)) reporter.note("this failure was already reviewed on this commit; not posting again.");
        else {
          const reps = changes.flatMap(replacements);
          const review = buildReview("", reps, await gh.prFiles(), () => "**SiteMedic** suggests this change:");
          review.body = `${renderCiReport({ signal, display, code, diagnosis, patch, model: d.model, ws, unplaced: review.unplaced, placed: review.comments.length, forReview: true })}\n${marker}`;
          reviewUrl = await gh.postReview(review);
          reporter.ok(`posted a review with ${review.comments.length} suggestion(s): ${reviewUrl}`);
        }
      } catch (err) {
        // A missing permission must not hide the test failure itself.
        reporter.warn(`could not post the PR review: ${(err as Error).message}`);
      }
    }
  }
  return { code, signal, diagnosis, reportPath, patchPath, reviewUrl };
}

interface ReportInput {
  signal: Signal;
  display: string;
  code: number;
  diagnosis?: Diagnosis;
  patch: string;
  model: ChatModel | null;
  ws: Workspace;
  patchFile?: string;
  /** PR review body: suggestions are inline, only unplaced edits are shown. */
  forReview?: boolean;
  placed?: number;
  unplaced?: Replacement[];
}

export function renderCiReport(r: ReportInput): string {
  const red = (s: string) => r.ws.redactor.redact(s);
  const out: string[] = [];
  const loc = r.signal.locations[0];
  out.push(`### SiteMedic: ${kindLabel(r.signal.kind)} — ${red(r.signal.title)}`, "");
  out.push(`\`${red(r.display)}\` exited with code ${r.code}${loc ? ` at \`${loc.file}:${loc.line}\`` : ""}.`, "");
  out.push("<details><summary>Output</summary>", "", "```", ...r.signal.excerpt.slice(0, 80).map(red), "```", "", "</details>", "");
  const d = r.diagnosis;
  if (!d) {
    out.push(r.model ? "_Diagnosis is off._" : "_No model configured, so no diagnosis. Set GEMINI_API_KEY or ANTHROPIC_API_KEY in the workflow._");
  } else if (d.kind === "error") {
    out.push(`_Diagnosis failed: ${red(d.message)}_`);
  } else if (d.kind === "no_fix") {
    out.push(`**No confident fix.** ${red(d.summary)}`, "", `**Likely cause:** ${red(d.rootCause)}`);
    for (const s of d.suggestions) out.push(`- ${red(s)}`);
  } else {
    const { plan } = d.prepared;
    out.push(`**Root cause:** ${red(plan.rootCause)}`, "", `**Proposed fix** (${Math.round(plan.confidence * 100)}% confidence): ${red(plan.summary)}`, "");
    if (plan.explanation) out.push(red(plan.explanation), "");
    const ops = plan.actions.filter((a) => a.type !== "edit_file" && a.type !== "create_file");
    for (const a of ops) out.push(`- ${describeAction(a)} — ${red(a.reason)}`);
    if (ops.length) out.push("");
    if (r.forReview) {
      if (r.placed) out.push(`${r.placed} inline suggestion${r.placed === 1 ? "" : "s"} below: review and click **Commit suggestion** to apply.`, "");
      if (r.unplaced?.length) {
        out.push("These edits are outside this PR's diff, so they can't be inline suggestions:", "");
        const files = [...new Set(r.unplaced.map((u) => u.file))];
        const changes = d.prepared.files.filter((f) => files.includes(f.file)).map((f) => ({ file: f.file, before: f.before, after: f.after }));
        out.push("```diff", unifiedPatch(changes).trimEnd(), "```", "");
      }
    } else if (r.patch) {
      out.push("```diff", r.patch.trimEnd(), "```", "");
      if (r.patchFile) out.push(`Apply locally with \`git apply ${r.patchFile}\` (or download the patch artifact).`, "");
    }
  }
  if (d?.spend && r.model) {
    const steps = d.trace.filter((t) => !["propose_fix", "cannot_fix", "budget"].includes(t.tool)).length;
    out.push("", `<sub>${r.model.name} · ${steps} steps · ${formatTokens(totalTokens(d.spend.usage))} tokens · ${formatCost(d.spend.cost)} · nothing was changed in this checkout</sub>`);
  }
  return `${out.join("\n")}\n`;
}
