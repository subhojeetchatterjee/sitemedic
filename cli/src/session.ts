/**
 * The two ways to run SiteMedic around a command:
 *   watch — long-running (dev servers, test watchers): handle each incident
 *           as it appears, restart crashed processes, keep going.
 *   run   — one-shot (test suites, builds): run, fix, re-run until green.
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { Monitor, classify, primarySignal, type Signal } from "./detect.js";
import type { Incident } from "./diagnose.js";
import { Engine, type VerifyResult } from "./engine.js";
import { History, newIncidentId, type IncidentStatus } from "./history.js";
import type { ChatModel } from "./llm.js";
import { restoreFromManifest, runCommand, type ApplyResult } from "./remediate.js";
import type { Emit } from "./ide.js";
import { ManagedProcess, type Prompter } from "./runner.js";
import { c, type Reporter } from "./ui.js";
import { SKIP_DIRS, type Workspace } from "./workspace.js";

export interface SessionDeps {
  argv: string[];
  shell: boolean;
  ws: Workspace;
  config: Config;
  reporter: Reporter;
  prompter: Prompter & { target?: { proc: ManagedProcess | null; onRestart?: () => void } };
  model: ChatModel | null;
  /** Mirror the child's output (tests turn this off). */
  passthrough?: boolean;
  /** Editor integration events (`--ide`). */
  emit?: Emit;
}

const UNRESOLVED: IncidentStatus[] = ["reported", "no_fix", "diagnosis_failed", "rejected", "still_failing", "undone", "apply_failed"];

function shellCommand(cmd: string, cwd: string): Promise<number> {
  return process.platform === "win32" ? runCommand(["cmd", "/c", cmd], cwd) : runCommand(["sh", "-c", cmd], cwd);
}

// ── run ─────────────────────────────────────────────────────────────────────

export async function runSession(d: SessionDeps): Promise<number> {
  const { ws, config, reporter, prompter } = d;
  const history = new History(ws.root);
  const engine = new Engine({ ws, config, reporter, prompter, history, model: d.model, emit: d.emit });
  const display = d.argv.join(" ");
  const previousAttempts: string[] = [];
  let lastFix: { id: string; fingerprint: string; summary: string; filesWritten: string[] } | null = null;
  const setStatus = (id: string, status: IncidentStatus) => {
    history.update(id, { status });
    d.emit?.({ type: "status", id, status });
  };

  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) reporter.info(`re-running ${c.bold(display)}…`);
    const { code, signals, tail, interrupted } = await runOnce(d);
    if (interrupted) return 130;

    if (code === 0) {
      if (lastFix) {
        setStatus(lastFix.id, "verified");
        reporter.ok(`${c.bold(display)} passes now (fixed by incident ${lastFix.id}).`);
      }
      if (signals.length) reporter.warn(`command succeeded but logged ${signals.length} error(s); not treating as a failure.`);
      return 0;
    }

    const primary = failureSignal(code, signals, tail, ws.root);

    if (lastFix) {
      const same = primary.fingerprint === lastFix.fingerprint;
      setStatus(lastFix.id, same ? "still_failing" : "verified");
      if (same) {
        reporter.fail(`the fix from incident ${lastFix.id} did not resolve the failure.`);
        previousAttempts.push(lastFix.summary);
        if (lastFix.filesWritten.length && (await prompter.confirm("Undo that fix before trying again?", true))) {
          const undo = restoreFromManifest(ws, history, lastFix.id, true);
          setStatus(lastFix.id, "undone");
          reporter.info(`restored ${undo.restored.join(", ")}`);
          previousAttempts[previousAttempts.length - 1] += " (undone)";
        }
      } else {
        reporter.ok(`the previous failure is fixed; a different one remains.`);
      }
    }

    if (attempt >= config.maxAttempts) {
      reporter.fail(`still failing after ${config.maxAttempts} fix attempt(s); stopping.`);
      return code ?? 1;
    }

    const incident: Incident = {
      id: newIncidentId(),
      signal: primary,
      command: display,
      outputTail: tail,
      previousAttempts: [...previousAttempts],
    };
    if (signals.length > 1) reporter.note(`${signals.length} problems detected; starting with the most fundamental.`);
    const outcome = await engine.handle(incident, { check: { argv: d.argv, shell: d.shell } });
    if (outcome.status !== "applied") return code ?? 1;
    lastFix = {
      id: incident.id,
      fingerprint: primary.fingerprint,
      summary: outcome.summary ?? primary.title,
      filesWritten: outcome.applied?.filesWritten ?? [],
    };
  }
}

/** The signal that best explains a failed run (falls back to the exit code). */
export function failureSignal(code: number | null, signals: Signal[], tail: string[], root: string): Signal {
  return (
    primarySignal(signals) ??
    classify(tail, { root, exitCode: code }) ?? {
      kind: "crash",
      language: "unknown",
      title: `exited with code ${code}`,
      message: `exit code ${code}`,
      excerpt: tail.slice(-40),
      locations: [],
      exitCode: code,
      fingerprint: `exit-${code}`,
    }
  );
}

export interface RunResult {
  code: number | null;
  signals: Signal[];
  tail: string[];
  interrupted?: boolean;
}

/** Run the command once, collecting signals. */
export function runOnce(d: Pick<SessionDeps, "argv" | "shell" | "ws" | "config" | "prompter" | "passthrough">): Promise<RunResult> {
  return new Promise((resolve) => {
    const signals: Signal[] = [];
    const monitor = new Monitor({ root: d.ws.root, ignore: d.config.ignoreOutput.map((r) => new RegExp(r)) });
    monitor.on("signal", (s) => signals.push(s));
    const proc = new ManagedProcess(d.argv, {
      cwd: d.ws.root,
      shell: d.shell,
      passthrough: d.passthrough,
      onLine: (line) => monitor.push(line),
    });
    if (d.prompter.target) d.prompter.target.proc = proc;
    const onSigint = () => proc.kill("SIGINT");
    process.on("SIGINT", onSigint);
    proc.on("exit", (code, _signal, intentional) => {
      process.off("SIGINT", onSigint);
      if (d.prompter.target) d.prompter.target.proc = null;
      if (intentional) {
        // Interrupted by the user: report nothing, just stop.
        resolve({ code: code ?? 130, signals: [], tail: [], interrupted: true });
        return;
      }
      monitor.processExited(code);
      resolve({ code, signals, tail: monitor.tail(120) });
    });
    proc.start();
  });
}

// ── watch ───────────────────────────────────────────────────────────────────

interface Verifier {
  fingerprint: string;
  onSignal(sig: Signal): boolean;
  onExit(code: number | null): void;
}

export interface WatchHandle {
  done: Promise<number>;
  stop(): Promise<void>;
}

export function watchSession(d: SessionDeps): WatchHandle {
  const { ws, config, reporter, prompter } = d;
  const history = new History(ws.root);
  const engine = new Engine({ ws, config, reporter, prompter, history, model: d.model, emit: d.emit });
  const display = d.argv.join(" ");

  const monitor = new Monitor({ root: ws.root, ignore: config.ignoreOutput.map((r) => new RegExp(r)) });
  const proc = new ManagedProcess(d.argv, {
    cwd: ws.root,
    shell: d.shell,
    passthrough: d.passthrough,
    onLine: (line) => monitor.push(line),
  });

  const queue: Signal[] = [];
  const seen = new Map<string, { id: string; status: IncidentStatus; at: number; summary?: string; noted?: number }>();
  let busy = false;
  let verifying: Verifier | null = null;
  let lastChangeAt = 0;
  let stopped = false;
  let restartTimer: NodeJS.Timeout | null = null;
  let resolveDone: (code: number) => void = () => {};
  const done = new Promise<number>((r) => (resolveDone = r));

  const restart = async () => {
    reporter.info(`restarting ${c.bold(display)}`);
    await proc.restart();
  };
  if (prompter.target) {
    prompter.target.proc = proc;
    prompter.target.onRestart = () => void restart();
  }

  const enqueue = (sig: Signal) => {
    if (queue.some((q) => q.fingerprint === sig.fingerprint)) return;
    const prev = seen.get(sig.fingerprint);
    if (prev && UNRESOLVED.includes(prev.status) && lastChangeAt < prev.at) {
      // Same unresolved problem and nothing changed since: don't nag.
      if (!prev.noted || Date.now() - prev.noted > 30_000) {
        reporter.note(`↻ still occurring: ${sig.title} (incident ${prev.id}) — edit the code or type rs to retry`);
        prev.noted = Date.now();
      }
      return;
    }
    queue.push(sig);
    void drain();
  };

  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (queue.length && !stopped) {
        const sig = queue.shift()!;
        const prev = seen.get(sig.fingerprint);
        const incident: Incident = {
          id: newIncidentId(),
          signal: sig,
          command: display,
          outputTail: monitor.tail(80),
          previousAttempts: prev?.summary && ["verified", "unverified", "applied", "still_failing", "undone"].includes(prev.status) ? [prev.summary] : [],
        };
        const outcome = await engine.handle(incident, {
          verify: (applied) => verify(sig.fingerprint, applied),
          // A dev server never exits, so only a separate verify command can be re-run.
          check: config.verifyCommand ? { argv: [config.verifyCommand], shell: true } : undefined,
        });
        seen.set(sig.fingerprint, { id: incident.id, status: outcome.status, at: Date.now(), summary: outcome.summary });
        // Anything queued before the fix came from the old code; if it still fails it will show up again.
        if (outcome.applied?.ok) queue.length = 0;
      }
    } finally {
      busy = false;
    }
    if (!proc.running && !stopped) {
      reporter.info(`${c.bold(display)} is not running — waiting for file changes${config.restartOnChange ? "" : " (restartOnChange is off)"}; type ${c.bold("rs")} to restart.`);
    }
  };

  const verify = async (fingerprint: string, applied: ApplyResult): Promise<VerifyResult> => {
    const needRestart = applied.restartRequested || !proc.running;
    if (needRestart) await restart();
    if (config.verifyCommand) {
      reporter.step(`running ${config.verifyCommand}`);
      const code = await shellCommand(config.verifyCommand, ws.root);
      return code === 0
        ? { status: "verified", detail: `\`${config.verifyCommand}\` passed` }
        : { status: "still_failing", detail: `\`${config.verifyCommand}\` exited with code ${code}` };
    }
    return new Promise<VerifyResult>((resolve) => {
      const finish = (r: VerifyResult) => {
        clearTimeout(timer);
        verifying = null;
        resolve(r);
      };
      verifying = {
        fingerprint,
        onSignal: (sig) => {
          if (sig.fingerprint !== fingerprint) return false;
          finish({ status: "still_failing", detail: "the same error occurred again" });
          return true;
        },
        onExit: (code) => {
          if (code === 0) finish({ status: "verified", detail: "the command completed successfully" });
          else finish({ status: "still_failing", detail: `the command exited with code ${code}` });
        },
      };
      const secs = Math.round(config.verifyWindowMs / 1000);
      const timer = setTimeout(
        () =>
          finish(
            needRestart
              ? { status: "verified", detail: `restarted and ran ${secs}s without the error` }
              : { status: "unverified", detail: `no recurrence in ${secs}s; exercise the failing code path to confirm` },
          ),
        config.verifyWindowMs,
      );
    });
  };

  monitor.on("signal", (sig) => {
    if (verifying?.onSignal(sig)) return;
    enqueue(sig);
  });

  proc.on("exit", (code, signal, intentional) => {
    if (stopped) return;
    if (intentional) {
      monitor.flush();
      return;
    }
    monitor.processExited(code);
    if (verifying) {
      verifying.onExit(code);
      return;
    }
    if (code === 0) reporter.info(`${c.bold(display)} exited cleanly — waiting for file changes; type ${c.bold("rs")} to run again.`);
    else if (signal && !busy) reporter.info(`${c.bold(display)} stopped (${signal}).`);
  });

  // Restart a stopped command when project files change (like nodemon).
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(ws.root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const rel = String(filename).split(path.sep).join("/");
      if (rel.split("/").some((seg) => SKIP_DIRS.has(seg)) || rel.endsWith("~") || /\.(swp|tmp)$/.test(rel)) return;
      lastChangeAt = Date.now();
      if (!config.restartOnChange || proc.running || busy || stopped) return;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = setTimeout(() => {
        if (!proc.running && !busy && !stopped) {
          reporter.info(`change detected in ${rel}`);
          void restart();
        }
      }, 400);
    });
  } catch {
    reporter.note("file watching unavailable on this platform; type rs to restart after a crash.");
  }

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    watcher?.close();
    if (restartTimer) clearTimeout(restartTimer);
    await proc.stop(2000);
    resolveDone(0);
  };

  reporter.info(`watching ${c.bold(display)}${d.model ? c.gray(` · ${d.model.name}`) : c.gray(" · no model configured: warnings and built-in fixes only")}`);
  proc.start();
  return { done, stop };
}
