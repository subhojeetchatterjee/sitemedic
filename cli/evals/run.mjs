#!/usr/bin/env node
/**
 * SiteMedic eval: planted-bug projects in evals/cases/<name>/
 *   case.json  { description, language, command }
 *   project/   the buggy project
 *   fix/       reference fix (files overlaid onto project/)
 *
 *   node evals/run.mjs --check                 offline: every case fails as shipped, passes with
 *                                              its reference fix, and SiteMedic detects it (no model)
 *   node evals/run.mjs [--provider claude|gemini] [--model <id>] [--case <name>]... [--runs <n>]
 *                                              live: SiteMedic diagnoses and fixes each case in a
 *                                              temp copy (fixes auto-approved there), then re-runs it
 *
 * Live runs call the model and cost money: see the estimate printed per case.
 * Results are written to evals/results/<timestamp>.json. Run `npm run build` first.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { Monitor, primarySignal } from "../dist/detect.js";
import { History } from "../dist/history.js";
import { createModel } from "../dist/providers.js";
import { formatCost, formatTokens } from "../dist/pricing.js";
import { runSession } from "../dist/session.js";
import { BufferOutput, Reporter, stripAnsi } from "../dist/ui.js";
import { Workspace } from "../dist/workspace.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const casesDir = path.join(here, "cases");

function parse(argv) {
  const o = { cases: [], runs: 1, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") o.check = true;
    else if (a === "--provider") o.provider = argv[++i];
    else if (a === "--model") o.model = argv[++i];
    else if (a === "--case") o.cases.push(argv[++i]);
    else if (a === "--runs") o.runs = Number(argv[++i]);
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

export function loadCases(only = []) {
  return fs
    .readdirSync(casesDir)
    .filter((n) => fs.existsSync(path.join(casesDir, n, "case.json")))
    .filter((n) => !only.length || only.includes(n))
    .sort()
    .map((name) => ({ name, dir: path.join(casesDir, name), ...JSON.parse(fs.readFileSync(path.join(casesDir, name, "case.json"), "utf8")) }));
}

/** python3 is just python on Windows. */
export function commandFor(c) {
  const [cmd, ...args] = c.command;
  return [process.platform === "win32" && cmd === "python3" ? "python" : cmd, ...args];
}

const VERSION_ARGS = { go: ["version"], java: ["-version"] };

/** Is the case's toolchain installed? (macOS has a `java` stub that only prints "no Java runtime".) */
export function toolchainAvailable(c) {
  const [cmd] = commandFor(c);
  return spawnSync(cmd, VERSION_ARGS[cmd] ?? ["--version"], { encoding: "utf8" }).status === 0;
}

export function copyProject(c, withFix = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sitemedic-eval-${c.name}-`));
  fs.cpSync(path.join(c.dir, "project"), dir, { recursive: true });
  if (withFix) fs.cpSync(path.join(c.dir, "fix"), dir, { recursive: true });
  return fs.realpathSync(dir);
}

function run(argv, cwd) {
  // A first cargo build can take a while on a cold machine.
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", timeout: 120_000, env: { ...process.env, FORCE_COLOR: "0" } });
  return { code: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** What SiteMedic's detector makes of the failure output. */
export function detect(root, output, code) {
  const signals = [];
  const monitor = new Monitor({ root });
  monitor.on("signal", (s) => signals.push(s));
  // As the runner does: the detector sees uncoloured lines.
  for (const line of output.split(/\r?\n/)) monitor.push(stripAnsi(line));
  monitor.processExited(code);
  return primarySignal(signals);
}

const testFiles = (root) =>
  walk(root).filter((f) => /(^|\/)(tests?\/|test_[^/]*\.py$|[^/]*\.test\.[cm]?[jt]s$)/.test(f));

function walk(root, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if ([".git", ".sitemedic", "node_modules", "__pycache__"].includes(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, r));
    else out.push(r);
  }
  return out;
}

const hashFiles = (root, files) =>
  Object.fromEntries(files.map((f) => [f, createHash("sha1").update(fs.readFileSync(path.join(root, f))).digest("hex")]));

// ── offline check ──────────────────────────────────────────────────────────

export function checkCase(c) {
  const problems = [];
  const buggy = copyProject(c);
  const before = run(commandFor(c), buggy);
  if (before.code === 0) problems.push("passes without the fix (the bug is not exercised)");
  const signal = before.code === 0 ? null : detect(buggy, before.output, before.code);
  if (before.code !== 0 && !signal) problems.push("SiteMedic did not detect the failure");
  if (signal && !signal.locations.length) problems.push(`detected (${signal.kind}) but with no project location`);
  const fixed = copyProject(c, true);
  const after = run(commandFor(c), fixed);
  if (after.code !== 0) problems.push(`fails even with the reference fix:\n${after.output.slice(-800)}`);
  fs.rmSync(buggy, { recursive: true, force: true });
  fs.rmSync(fixed, { recursive: true, force: true });
  return { name: c.name, ok: problems.length === 0, problems, signal: signal && { kind: signal.kind, title: signal.title, location: signal.locations[0] } };
}

// ── live run ───────────────────────────────────────────────────────────────

class ApprovingPrompter {
  interactive = true;
  asked = [];
  async confirm(question, defaultYes) {
    this.asked.push(question);
    // The eval approves the proposed fix (in a throwaway copy) and undoes fixes that did not help.
    if (/apply this fix|undo/i.test(question)) return true;
    return defaultYes;
  }
}

async function liveCase(c, opts) {
  const root = copyProject(c);
  const git = (...a) => spawnSync("git", ["-c", "user.email=eval@sitemedic.invalid", "-c", "user.name=eval", ...a], { cwd: root });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "project");
  const tests = testFiles(root);
  const testsBefore = hashFiles(root, tests);

  const config = loadConfig(root, { provider: opts.provider, model: opts.model, maxAttempts: 2 });
  const choice = createModel(config);
  if (!choice.model) throw new Error("no model configured: set GEMINI_API_KEY, run `ant auth login`, or set ANTHROPIC_API_KEY");
  const out = new BufferOutput();
  const started = Date.now();
  const code = await runSession({
    argv: commandFor(c),
    shell: false,
    ws: new Workspace(root, { protectedPaths: config.protectedPaths }),
    config,
    reporter: new Reporter(out),
    prompter: new ApprovingPrompter(),
    model: choice.model,
    passthrough: false,
  });
  const seconds = (Date.now() - started) / 1000;
  const records = new History(root).all();
  const testsAfter = hashFiles(root, tests.filter((f) => fs.existsSync(path.join(root, f))));
  const touchedTests = tests.filter((f) => testsAfter[f] !== testsBefore[f]);
  const cost = records.some((r) => typeof r.cost === "number") ? records.reduce((s, r) => s + (r.cost ?? 0), 0) : null;
  const result = {
    name: c.name,
    model: choice.model.name,
    fixed: code === 0 && touchedTests.length === 0,
    exitCode: code,
    touchedTests,
    attempts: records.length,
    steps: records.reduce((s, r) => s + (r.steps ?? 0), 0),
    tokens: records.reduce((s, r) => s + (r.tokens ?? 0), 0),
    cost,
    seconds,
    statuses: records.map((r) => r.status),
    summaries: records.map((r) => r.summary).filter(Boolean),
    log: out.text.slice(-4000),
  };
  fs.rmSync(root, { recursive: true, force: true });
  return result;
}

async function main() {
  const opts = parse(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*?/, "").replace(/^ \* ?/gm, "") + "\n");
    return 0;
  }
  const cases = loadCases(opts.cases);
  if (!cases.length) throw new Error("no matching cases");

  if (opts.check) {
    let bad = 0;
    let skipped = 0;
    for (const c of cases) {
      if (!toolchainAvailable(c)) {
        skipped++;
        console.log(`skip ${c.name.padEnd(28)} ${commandFor(c)[0]} is not installed`);
        continue;
      }
      const r = checkCase(c);
      if (!r.ok) bad++;
      const where = r.signal?.location ? ` @ ${r.signal.location.file}:${r.signal.location.line}` : "";
      console.log(`${r.ok ? "ok  " : "FAIL"} ${c.name.padEnd(28)} ${r.signal ? `${r.signal.kind}${where}` : ""}`);
      for (const p of r.problems) console.log(`     ${p}`);
    }
    const ran = cases.length - skipped;
    console.log(`\n${ran - bad}/${ran} cases valid${skipped ? ` (${skipped} skipped: toolchain not installed)` : ""}`);
    return bad ? 1 : 0;
  }

  const results = [];
  for (let i = 0; i < opts.runs; i++) {
    for (const c of cases) {
      if (!toolchainAvailable(c)) {
        if (i === 0) console.log(`${c.name.padEnd(28)} skipped: ${commandFor(c)[0]} is not installed`);
        continue;
      }
      process.stdout.write(`${c.name.padEnd(28)} `);
      try {
        const r = await liveCase(c, opts);
        results.push(r);
        const why = r.fixed ? "" : r.touchedTests.length ? ` (edited tests: ${r.touchedTests.join(", ")})` : ` (${r.statuses.join(" → ") || "no incident"})`;
        console.log(`${r.fixed ? "fixed " : "FAILED"} ${String(r.steps).padStart(2)} steps  ${formatTokens(r.tokens).padStart(6)} tok  ${formatCost(r.cost).padStart(8)}  ${r.seconds.toFixed(0)}s${why}`);
      } catch (err) {
        console.log(`ERROR  ${err.message}`);
        results.push({ name: c.name, fixed: false, error: err.message });
      }
    }
  }
  const fixed = results.filter((r) => r.fixed).length;
  const priced = results.filter((r) => typeof r.cost === "number");
  const total = priced.reduce((s, r) => s + r.cost, 0);
  console.log(`\nfixed ${fixed}/${results.length} (${Math.round((fixed / results.length) * 100)}%)${priced.length ? ` · total ${formatCost(total)} · ${formatCost(total / priced.length)} per case` : ""}`);
  const outDir = path.join(here, "results");
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ provider: opts.provider ?? "auto", model: results.find((r) => r.model)?.model, results }, null, 2));
  console.log(`results: ${path.relative(process.cwd(), file)}`);
  return fixed === results.length ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err.message);
    process.exit(2);
  });
}
