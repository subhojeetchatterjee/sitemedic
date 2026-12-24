/**
 * Applies an approved plan. File changes are backed up first so
 * `sitemedic undo` can restore them exactly; commands run without a shell.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { History } from "./history.js";
import type { PreparedPlan } from "./plan.js";
import { installCommand, type Workspace } from "./workspace.js";

interface ManifestEntry {
  file: string;
  existed: boolean;
  afterHash: string;
}

interface Manifest {
  id: string;
  createdAt: string;
  files: ManifestEntry[];
}

export interface ApplyResult {
  ok: boolean;
  filesWritten: string[];
  restartRequested: boolean;
  log: string[];
  error?: string;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface ApplyHooks {
  /** Print command output as it runs (install output can be long). */
  onOutput?: (chunk: string) => void;
  onStep?: (text: string) => void;
}

export async function applyPlan(
  prepared: PreparedPlan,
  ws: Workspace,
  history: History,
  id: string,
  hooks: ApplyHooks = {},
): Promise<ApplyResult> {
  const log: string[] = [];
  const step = (t: string) => {
    log.push(t);
    hooks.onStep?.(t);
  };
  const result: ApplyResult = { ok: true, filesWritten: [], restartRequested: false, log };

  // 1. Back up, then write all file changes.
  if (prepared.files.length) {
    history.ensureDir();
    const dir = history.backupDir(id);
    fs.mkdirSync(path.join(dir, "files"), { recursive: true });
    const manifest: Manifest = { id, createdAt: new Date().toISOString(), files: [] };
    for (const f of prepared.files) {
      const abs = ws.resolve(f.file, "write");
      const existed = fs.existsSync(abs);
      // Re-read now: the file may have changed while the user was reading the plan.
      const current = existed ? fs.readFileSync(abs, "utf8") : null;
      if (current !== f.before) {
        return { ...result, ok: false, error: `${f.file} changed since the fix was proposed; not applying.` };
      }
      if (existed) {
        const backup = path.join(dir, "files", f.file);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.writeFileSync(backup, current!);
      }
      manifest.files.push({ file: f.file, existed, afterHash: sha(f.after) });
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));

    const written: string[] = [];
    try {
      for (const f of prepared.files) {
        const abs = ws.resolve(f.file, "write");
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.after);
        written.push(f.file);
        step(`${f.before === null ? "created" : "patched"} ${f.file}`);
      }
    } catch (err) {
      // Roll back partial writes.
      restoreFromManifest(ws, history, id, true);
      return { ...result, ok: false, error: `writing files failed: ${(err as Error).message}` };
    }
    result.filesWritten = written;
  }

  // 2. Operations, in plan order.
  for (const action of prepared.plan.actions) {
    if (action.type === "install_dependency") {
      const dir = action.dir ?? ".";
      const argv = installCommand(ws.root, action.ecosystem, action.packages, action.dev, dir);
      step(`running ${argv.join(" ")}${dir !== "." ? ` in ${dir}` : ""}`);
      const code = await runCommand(argv, dir === "." ? ws.root : ws.resolve(dir, "read"), hooks.onOutput);
      if (code !== 0) return { ...result, ok: false, error: `${argv.join(" ")} exited with code ${code}` };
    } else if (action.type === "free_port") {
      const pids = pidsOnPort(action.port);
      if (!pids.length) {
        step(`port ${action.port} is already free`);
        continue;
      }
      for (const pid of pids) {
        step(`stopping pid ${pid} (${processCommand(pid) ?? "unknown"}) on port ${action.port}`);
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* already gone */
        }
      }
      if (!(await waitForPortFree(action.port, 4000))) {
        for (const pid of pidsOnPort(action.port)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* ignore */
          }
        }
        if (!(await waitForPortFree(action.port, 2000))) {
          return { ...result, ok: false, error: `port ${action.port} is still in use` };
        }
      }
    } else if (action.type === "restart") {
      result.restartRequested = true;
    }
  }
  return result;
}

export interface UndoResult {
  ok: boolean;
  restored: string[];
  conflicts: string[];
  message?: string;
}

/** Restore files changed by incident `id`. Refuses files edited since, unless forced. */
export function restoreFromManifest(ws: Workspace, history: History, id: string, force = false): UndoResult {
  const dir = history.backupDir(id);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) return { ok: false, restored: [], conflicts: [], message: "no file backup for this incident" };
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Manifest;
  const conflicts: string[] = [];
  for (const entry of manifest.files) {
    const abs = path.join(ws.root, entry.file);
    const now = fs.existsSync(abs) ? sha(fs.readFileSync(abs, "utf8")) : null;
    if (now !== entry.afterHash) conflicts.push(entry.file);
  }
  if (conflicts.length && !force) return { ok: false, restored: [], conflicts, message: "files changed after the fix" };
  const restored: string[] = [];
  for (const entry of manifest.files) {
    const abs = path.join(ws.root, entry.file);
    if (entry.existed) {
      fs.writeFileSync(abs, fs.readFileSync(path.join(dir, "files", entry.file)));
    } else if (fs.existsSync(abs)) {
      fs.rmSync(abs);
    }
    restored.push(entry.file);
  }
  return { ok: true, restored, conflicts };
}

export function runCommand(argv: string[], cwd: string, onOutput?: (chunk: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
      env: process.env,
    });
    child.stdout?.on("data", (d: Buffer) => onOutput?.(d.toString()));
    child.stderr?.on("data", (d: Buffer) => onOutput?.(d.toString()));
    child.on("error", (err) => {
      onOutput?.(`${err.message}\n`);
      resolve(127);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

// ── Ports ───────────────────────────────────────────────────────────────────

export function pidsOnPort(port: number): number[] {
  if (process.platform === "win32") {
    const r = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" });
    const pids = new Set<number>();
    for (const line of (r.stdout ?? "").split("\n")) {
      const cols = line.trim().split(/\s+/);
      if (cols[1]?.endsWith(`:${port}`) && /LISTEN/i.test(cols[3] ?? "")) pids.add(Number(cols[4]));
    }
    return [...pids].filter((p) => p > 0);
  }
  const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  return [...new Set((r.stdout ?? "").split("\n").map(Number).filter((p) => p > 0 && p !== process.pid))];
}

export function processCommand(pid: number): string | null {
  if (process.platform === "win32") {
    // "node.exe","1234","Console","1","45,000 K"
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    const m = /^"([^"]+)","(\d+)"/.exec((r.stdout ?? "").trim());
    return m && Number(m[2]) === pid ? m[1]! : null;
  }
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  const out = (r.stdout ?? "").trim();
  return out ? (out.length > 120 ? `${out.slice(0, 120)}…` : out) : null;
}

async function waitForPortFree(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!pidsOnPort(port).length) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return !pidsOnPort(port).length;
}
