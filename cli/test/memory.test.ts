import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { classify } from "../src/detect.js";
import { diagnose, type Incident } from "../src/diagnose.js";
import { Engine } from "../src/engine.js";
import { History } from "../src/history.js";
import { estimateCost, priceFor } from "../src/pricing.js";
import { quickFix } from "../src/quickfix.js";
import { ScriptedPrompter } from "../src/runner.js";
import { BufferOutput, Reporter } from "../src/ui.js";
import { Workspace, detectNodeManager, installCommand, packageDirFor } from "../src/workspace.js";
import { FakeModel, tempProject } from "./helpers.js";

const cannotFix = { name: "cannot_fix", args: { summary: "s", root_cause: "r" } };
const read = { name: "read_file", args: { path: "a.js" } };

function incidentIn(root: string): Incident {
  const signal = classify(["TypeError: boom", `    at f (${root}/a.js:1:1)`], { root })!;
  return { id: "i-now", signal, command: "node a.js", outputTail: [] };
}

describe("pricing", () => {
  it("matches the longest model prefix and prices cache tokens", () => {
    expect(priceFor("claude-opus-5-6")?.input).toBe(4);
    expect(priceFor("gemini-2.5-flash-lite")?.input).toBe(0.1);
    expect(priceFor("some-local-model")).toBeNull();
    const cost = estimateCost("claude-opus-5-6", { inputTokens: 1e6, outputTokens: 1e5, cacheReadTokens: 1e6, cacheWriteTokens: 0 });
    expect(cost).toBeCloseTo(4 + 2 + 0.2);
    expect(estimateCost("my-model", { inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, { "my-": { input: 1, output: 2 } })).toBe(1);
  });
});

describe("cost cap", () => {
  it("reports spend and forces a conclusion once the cap is reached", async () => {
    const root = tempProject({ "a.js": "x\n" });
    // 100k input tokens per turn on Opus 5.6 = $0.40 per turn.
    const model = new FakeModel([[read], [read], [cannotFix]], "claude-opus-5-6", { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const d = await diagnose(incidentIn(root), new Workspace(root), model, { maxSteps: 10, maxCost: 0.5 });
    expect(d.kind).toBe("no_fix");
    expect(d.spend?.usage.inputTokens).toBe(300_000);
    expect(d.spend?.cost).toBeCloseTo(1.2);
    const s = model.sessions[0]!;
    // Turn 2 pushed spend to $0.80 ≥ $0.50: the reply after it demands a conclusion.
    expect(s.received[2]?.opts?.onlyTools).toEqual(["propose_fix", "cannot_fix"]);
    expect(d.trace.some((t) => t.tool === "budget")).toBe(true);
  });
});

describe("project memory", () => {
  it("sends SITEMEDIC.md and earlier incidents with the same fingerprint to the model", async () => {
    const root = tempProject({ "a.js": "x\n", "SITEMEDIC.md": "Run tests with `npm test`. Prices are in cents." });
    const incident = incidentIn(root);
    const history = new History(root);
    history.upsert({
      id: "i-old", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", command: "node a.js",
      kind: incident.signal.kind, title: "t", message: "m", fingerprint: incident.signal.fingerprint, status: "verified", summary: "renamed qty",
    });
    const model = new FakeModel([[cannotFix]]);
    const out = new BufferOutput();
    const engine = new Engine({ ws: new Workspace(root), config: DEFAULT_CONFIG, reporter: new Reporter(out), prompter: new ScriptedPrompter([]), history, model });
    await engine.handle(incident);
    const msg = model.sessions[0]!.received[0]!.message!;
    expect(msg).toContain("Prices are in cents.");
    expect(msg).toContain("incident i-old): verified — renamed qty");
    expect(out.text).toContain("seen 1 time before");
  });
});

describe("monorepos", () => {
  it("installs a declared dependency in the package that owns the failing file", () => {
    const root = tempProject({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
      "pnpm-lock.yaml": "",
      "packages/api/package.json": JSON.stringify({ name: "api", dependencies: { express: "^4" } }),
      "packages/api/src/server.js": "require('express')\n",
    });
    expect(packageDirFor(root, "packages/api/src/server.js", "node")).toBe("packages/api");
    expect(detectNodeManager(root, "packages/api")).toBe("pnpm");
    expect(installCommand(root, "node", ["zod"], false, "packages/api")).toEqual(["pnpm", "add", "zod"]);
    const signal = classify(["Error: Cannot find module 'express'", `    at Object.<anonymous> (${root}/packages/api/src/server.js:1:1)`], { root })!;
    const plan = quickFix(signal, root);
    expect(plan?.actions[0]).toMatchObject({ type: "install_dependency", packages: [], dir: "packages/api" });
    expect(plan?.summary).toContain("packages/api/package.json");
  });

  // The venv layout differs on Windows (Scripts\\python.exe).
  it.skipIf(process.platform === "win32")("finds a Python package's own virtualenv", () => {
    const root = tempProject({ "svc/pyproject.toml": "[project]\nname='svc'\n", "svc/.venv/bin/python": "", "svc/app/main.py": "" });
    expect(packageDirFor(root, "svc/app/main.py", "python")).toBe("svc");
    const argv = installCommand(root, "python", ["requests"], false, "svc");
    expect(argv[0]).toBe(path.join(root, "svc/.venv/bin/python"));
    expect(fs.existsSync(argv[0]!)).toBe(true);
  });
});

describe("run_check (opt-in)", () => {
  it("re-runs the developer's command for the model, redacted and capped at 3 runs", async () => {
    const root = tempProject({ "a.js": "x\n" });
    const ws = new Workspace(root, { redactor: new (await import("../src/redact.js")).Redactor({ API_TOKEN: "tok_abcdefghijkl" }) });
    // A script file, not `node -e`: inline code needs different quoting on Windows.
    fs.writeFileSync(path.join(root, "check.js"), "console.log('expected 3 got 2 tok_abcdefghijkl'); process.exit(3);\n");
    const check = { argv: [process.execPath, path.join(root, "check.js")], shell: false };
    const run = { name: "run_check", args: {} };
    const model = new FakeModel([[run], [run], [run], [run], [cannotFix]]);
    const d = await diagnose(incidentIn(root), ws, model, { maxSteps: 10, check });
    expect(d.kind).toBe("no_fix");
    const s = model.sessions[0]!;
    const first = s.received[1]!.results![0]!.response as { output: string };
    expect(first.output).toMatch(/^exit code 3/);
    expect(first.output).toContain("expected 3 got 2");
    expect(first.output).not.toContain("tok_abcdefghijkl");
    expect(s.received[4]!.results![0]!.response).toEqual({ error: "run_check limit reached." });
    expect(d.trace.filter((t) => t.tool === "run_check")).toHaveLength(3);
  });

  it("is not offered unless enabled", async () => {
    const root = tempProject({ "a.js": "x\n" });
    const model = new FakeModel([[{ name: "run_check", args: {} }], [cannotFix]]);
    let tools: string[] = [];
    const spy = { ...model, name: model.name, session: (p: string, t: { name: string }[]) => ((tools = t.map((x) => x.name)), model.session(p)) };
    await diagnose(incidentIn(root), new Workspace(root), spy, { maxSteps: 5 });
    expect(tools).not.toContain("run_check");
    expect(model.sessions[0]!.received[1]!.results![0]!.response).toEqual({ error: "run_check is not enabled." });
  });
});
