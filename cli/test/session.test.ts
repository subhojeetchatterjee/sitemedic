import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { History } from "../src/history.js";
import type { ChatModel } from "../src/llm.js";
import { ScriptedPrompter } from "../src/runner.js";
import { runSession, watchSession } from "../src/session.js";
import { BufferOutput, Reporter, setColor } from "../src/ui.js";
import { Workspace } from "../src/workspace.js";
import { FakeModel, tempProject } from "./helpers.js";

setColor(false);

const CALC_BUGGY = "exports.add = (a, b) => a - b;\n";
const TEST_JS = [
  "const assert = require('node:assert');",
  "const { add } = require('./calc.js');",
  "assert.strictEqual(add(2, 3), 5);",
  "console.log('all tests passed');",
  "",
].join("\n");

const fixAdd = {
  name: "propose_fix",
  args: {
    summary: "add() subtracts instead of adding",
    root_cause: "The operator in add() is '-' instead of '+'.",
    confidence: 0.95,
    actions: [{ type: "edit_file", file: "calc.js", reason: "use +", edits: [{ find: "a - b", replace: "a + b" }] }],
  },
};

function deps(root: string, argv: string[], model: ChatModel | null, answers: boolean[], config: Partial<Config> = {}) {
  const out = new BufferOutput();
  const prompter = new ScriptedPrompter(answers);
  return {
    out,
    prompter,
    d: {
      argv,
      shell: false,
      ws: new Workspace(root),
      config: { ...DEFAULT_CONFIG, ...config },
      reporter: new Reporter(out),
      prompter,
      model,
      passthrough: false,
    },
  };
}

describe("run mode", () => {
  it("detects a failing test, proposes a fix, applies it on approval, and verifies by re-running", async () => {
    const root = tempProject({ "calc.js": CALC_BUGGY, "test.js": TEST_JS });
    const model = new FakeModel([[{ name: "read_file", args: { path: "calc.js" } }], [fixAdd]]);
    const { d, out, prompter } = deps(root, ["node", "test.js"], model, [true]);

    const code = await runSession(d);

    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(root, "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");
    expect(prompter.asked).toEqual(["Apply this fix?"]);
    const text = out.text;
    expect(text).toContain("AssertionError");
    expect(text).toContain("- exports.add = (a, b) => a - b;");
    expect(text).toContain("+ exports.add = (a, b) => a + b;");
    expect(text).toContain("passes now");
    // The model saw the real error and the code location.
    expect(model.sessions[0]!.received[0]!.message).toContain("test.js:3");

    const [rec] = new History(root).all();
    expect(rec!.status).toBe("verified");
    expect(fs.readFileSync(rec!.report!, "utf8")).toContain("The operator in add()");
  });

  it("changes nothing when the fix is declined", async () => {
    const root = tempProject({ "calc.js": CALC_BUGGY, "test.js": TEST_JS });
    const { d } = deps(root, ["node", "test.js"], new FakeModel([[fixAdd]]), [false]);
    expect(await runSession(d)).toBe(1);
    expect(fs.readFileSync(path.join(root, "calc.js"), "utf8")).toBe(CALC_BUGGY);
    expect(new History(root).all()[0]!.status).toBe("rejected");
  });

  it("offers to undo a fix that did not help, and stops at maxAttempts", async () => {
    const root = tempProject({ "calc.js": CALC_BUGGY, "test.js": TEST_JS });
    const uselessFix = {
      name: "propose_fix",
      args: { ...fixAdd.args, actions: [{ type: "edit_file", file: "calc.js", reason: "", edits: [{ find: "exports.add", replace: "module.exports.add" }] }] },
    };
    const { d, prompter } = deps(root, ["node", "test.js"], new FakeModel([[uselessFix]]), [true, true], { maxAttempts: 1 });
    expect(await runSession(d)).toBe(1);
    expect(prompter.asked).toEqual(["Apply this fix?", "Undo that fix before trying again?"]);
    expect(fs.readFileSync(path.join(root, "calc.js"), "utf8")).toBe(CALC_BUGGY);
    expect(new History(root).all()[0]!.status).toBe("undone");
  });

  it("only warns (never edits) without a model", async () => {
    const root = tempProject({ "calc.js": CALC_BUGGY, "test.js": TEST_JS });
    const { d, out, prompter } = deps(root, ["node", "test.js"], null, []);
    expect(await runSession(d)).toBe(1);
    expect(prompter.asked).toEqual([]);
    expect(out.text).toContain("GEMINI_API_KEY");
    expect(fs.readFileSync(path.join(root, "calc.js"), "utf8")).toBe(CALC_BUGGY);
  });

  const hasLsof = process.platform !== "win32" && spawnSync("lsof", ["-v"]).error === undefined;
  it.skipIf(!hasLsof)("frees a busy port with the built-in fix (no model needed) and re-runs", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const blocker = spawn(process.execPath, ["-e", `require('http').createServer().listen(${port}, () => console.log('up'))`], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => blocker.stdout!.once("data", r));
    const root = tempProject({
      "server.js": `const s = require('http').createServer(); s.listen(${port}, () => { console.log('listening'); s.close(); });\n`,
    });
    const { d, out } = deps(root, ["node", "server.js"], null, [true]);
    try {
      const code = await runSession(d);
      expect(out.text).toContain(`Port ${port} is already in use`);
      expect(out.text).toContain("(built-in)");
      expect(code).toBe(0);
      expect(blocker.exitCode !== null || blocker.signalCode !== null).toBe(true);
    } finally {
      blocker.kill("SIGKILL");
    }
  });
});

describe("watch mode", () => {
  it("catches a startup crash, fixes it, restarts the server, and verifies it stays up", async () => {
    const root = tempProject({
      "config.js": "module.exports = { server: { port: 0 } };\n",
      "server.js": [
        "const config = require('./config.js');",
        "const port = config.sever.port;",
        "require('http').createServer((q, r) => r.end('ok')).listen(port, () => console.log('listening'));",
        "",
      ].join("\n"),
    });
    const fix = {
      name: "propose_fix",
      args: {
        summary: "Typo: config.sever should be config.server",
        root_cause: "server.js reads config.sever, which is undefined.",
        confidence: 0.97,
        actions: [
          { type: "edit_file", file: "server.js", reason: "fix the typo", edits: [{ find: "config.sever.port", replace: "config.server.port" }] },
          { type: "restart", reason: "the server crashed on startup" },
        ],
      },
    };
    const { d, out } = deps(root, ["node", "server.js"], new FakeModel([[fix]]), [true], { verifyWindowMs: 1000 });
    const handle = watchSession(d);
    const history = new History(root);
    try {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && history.all()[0]?.status !== "verified") await new Promise((r) => setTimeout(r, 100));
      expect(history.all()[0]?.status).toBe("verified");
      expect(out.text).toContain("Cannot read properties of undefined (reading 'port')");
      expect(out.text).toContain("restarting node server.js");
      expect(fs.readFileSync(path.join(root, "server.js"), "utf8")).toContain("config.server.port");
    } finally {
      await handle.stop();
    }
    expect(await handle.done).toBe(0);
  });
});
