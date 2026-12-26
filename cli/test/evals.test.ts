/**
 * The eval set (evals/cases) must stay valid: each project fails as shipped,
 * passes with its reference fix, and SiteMedic detects the failure with a
 * project location. `node evals/run.mjs` runs the same cases against a model.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Monitor, primarySignal, type Signal } from "../src/detect.js";
import { stripAnsi } from "../src/ui.js";

const casesDir = path.join(__dirname, "..", "evals", "cases");
const cases = fs.readdirSync(casesDir).filter((n) => fs.existsSync(path.join(casesDir, n, "case.json")));
const python = ["python3", "python"].find((p) => spawnSync(p, ["--version"]).status === 0);
/** Go, Rust and Java cases run only where that toolchain is installed (CI runners have all three). */
const VERSION_ARGS: Record<string, string[]> = { go: ["version"], java: ["-version"] };
const installed = (cmd: string) => spawnSync(cmd, VERSION_ARGS[cmd] ?? ["--version"]).status === 0;

function prepare(name: string, withFix: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sitemedic-evalcase-${name}-`));
  fs.cpSync(path.join(casesDir, name, "project"), dir, { recursive: true });
  if (withFix) fs.cpSync(path.join(casesDir, name, "fix"), dir, { recursive: true });
  return fs.realpathSync(dir);
}

function run(argv: string[], cwd: string) {
  // A first cargo build can take a while on a cold runner.
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8", timeout: 120_000 });
  return { code: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("eval cases", () => {
  it("has cases for Node, Python, Go, Rust and Java", () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
    const languages = new Set(cases.map((n) => (JSON.parse(fs.readFileSync(path.join(casesDir, n, "case.json"), "utf8")) as { language: string }).language));
    expect([...languages].sort()).toEqual(["go", "java", "node", "python", "rust"]);
  });

  for (const name of cases) {
    const meta = JSON.parse(fs.readFileSync(path.join(casesDir, name, "case.json"), "utf8")) as { language: string; command: string[] };
    const argv = meta.command[0] === "python3" ? [python ?? "python3", ...meta.command.slice(1)] : meta.command;
    const missing = meta.language === "python" ? !python : !installed(argv[0]!);
    it.skipIf(missing)(`${name}: fails as shipped, is detected, passes with the reference fix`, { timeout: 300_000 }, () => {
      const buggy = prepare(name, false);
      const before = run(argv, buggy);
      expect(before.code, before.output).not.toBe(0);
      const signals: Signal[] = [];
      const monitor = new Monitor({ root: buggy });
      monitor.on("signal", (s) => signals.push(s));
      for (const line of before.output.split(/\r?\n/)) monitor.push(stripAnsi(line));
      monitor.processExited(before.code);
      const signal = primarySignal(signals);
      expect(signal, before.output).toBeDefined();
      expect(signal!.locations.length, before.output).toBeGreaterThan(0);

      const fixed = prepare(name, true);
      const after = run(argv, fixed);
      expect(after.code, after.output).toBe(0);
    });
  }
});
