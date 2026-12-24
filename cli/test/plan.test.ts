import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { History } from "../src/history.js";
import { PlanError, planFromArgs, preparePlan, renderDiff, type FixPlan } from "../src/plan.js";
import { applyPlan, restoreFromManifest } from "../src/remediate.js";
import { setColor, stripAnsi } from "../src/ui.js";
import { Workspace } from "../src/workspace.js";
import { tempProject } from "./helpers.js";

setColor(false);

const plan = (actions: FixPlan["actions"]): FixPlan => ({ summary: "s", rootCause: "r", confidence: 0.9, actions, source: "gemini" });

describe("preparePlan", () => {
  const root = tempProject({ "src/a.js": "const a = 1;\nconst b = a + 1;\nconst c = a + 1;\n", "package-lock.json": "{}" });
  const ws = new Workspace(root);

  it("applies edits in order and keeps the original", () => {
    const p = preparePlan(plan([{ type: "edit_file", file: "./src/a.js", reason: "", edits: [{ find: "const a = 1;", replace: "const a = 2;" }, { find: "const b = a + 1;", replace: "const b = a + 2;" }] }]), ws);
    expect(p.files).toHaveLength(1);
    expect(p.files[0]!.file).toBe("src/a.js");
    expect(p.files[0]!.after).toBe("const a = 2;\nconst b = a + 2;\nconst c = a + 1;\n");
    expect(p.files[0]!.before).toContain("const a = 1;");
  });

  it("rejects edits whose find text is missing or ambiguous, with actionable messages", () => {
    expect(() => preparePlan(plan([{ type: "edit_file", file: "src/a.js", reason: "", edits: [{ find: "nope", replace: "x" }] }]), ws)).toThrow(/not found/);
    expect(() => preparePlan(plan([{ type: "edit_file", file: "src/a.js", reason: "", edits: [{ find: "a + 1;", replace: "a + 3;" }] }]), ws)).toThrow(/occurs 2 times/);
    expect(() => preparePlan(plan([{ type: "edit_file", file: "src/a.js", reason: "", edits: [{ find: "const a = 1;", replace: "const a = 1;" }] }]), ws)).toThrow(/identical/);
  });

  it("rejects writes outside the project, to lockfiles, and invalid packages", () => {
    expect(() => preparePlan(plan([{ type: "create_file", file: "../evil.js", content: "", reason: "" }]), ws)).toThrow(PlanError);
    expect(() => preparePlan(plan([{ type: "edit_file", file: "package-lock.json", reason: "", edits: [{ find: "{}", replace: "[]" }] }]), ws)).toThrow(/must not be edited/);
    expect(() => preparePlan(plan([{ type: "install_dependency", ecosystem: "node", packages: ["zod; rm -rf /"], reason: "" }]), ws)).toThrow(/valid package/);
    expect(() => preparePlan(plan([{ type: "free_port", port: 70000, reason: "" }]), ws)).toThrow(/invalid port/);
    expect(() => preparePlan(plan([]), ws)).toThrow(/no actions/);
  });

  it("accepts scoped and versioned package names", () => {
    expect(() => preparePlan(plan([{ type: "install_dependency", ecosystem: "node", packages: ["@types/node@^20", "zod"], reason: "" }]), ws)).not.toThrow();
    expect(() => preparePlan(plan([{ type: "install_dependency", ecosystem: "python", packages: ["PyYAML>=6.0", "uvicorn[standard]"], reason: "" }]), ws)).not.toThrow();
  });

  it("preserves CRLF line endings", () => {
    const r = tempProject({ "w.js": "a\r\nb\r\n" });
    const p = preparePlan(plan([{ type: "edit_file", file: "w.js", reason: "", edits: [{ find: "a\nb", replace: "a\nc" }] }]), new Workspace(r));
    expect(p.files[0]!.after).toBe("a\r\nc\r\n");
  });
});

describe("planFromArgs", () => {
  it("normalises model output", () => {
    const p = planFromArgs({ summary: " s ", root_cause: "r", confidence: 85, actions: [{ type: "restart", reason: "x" }] });
    expect(p.confidence).toBe(0.85);
    expect(p.summary).toBe("s");
    expect(() => planFromArgs({ actions: [{ type: "rm_rf" }] })).toThrow(/unknown action/);
  });
});

describe("renderDiff", () => {
  it("shows only changed lines with context", () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
    const after = before.replace("l10", "L10");
    const out = renderDiff(before, after, 1).map(stripAnsi);
    expect(out).toEqual(["@@ line 9", "  l9", "- l10", "+ L10", "  l11"]);
  });
});

describe("applyPlan / undo", () => {
  it("backs up, writes, and restores exactly; refuses undo after later edits unless forced", async () => {
    const root = tempProject({ "src/a.js": "const a = 1;\n" });
    const ws = new Workspace(root);
    const history = new History(root);
    const prepared = preparePlan(
      plan([
        { type: "edit_file", file: "src/a.js", reason: "", edits: [{ find: "1", replace: "2" }] },
        { type: "create_file", file: "src/new.js", content: "export {};\n", reason: "" },
        { type: "restart", reason: "" },
      ]),
      ws,
    );
    const res = await applyPlan(prepared, ws, history, "inc1");
    expect(res.ok).toBe(true);
    expect(res.restartRequested).toBe(true);
    expect(res.filesWritten.sort()).toEqual(["src/a.js", "src/new.js"]);
    expect(fs.readFileSync(path.join(root, "src/a.js"), "utf8")).toBe("const a = 2;\n");

    // The state dir ignores itself.
    expect(fs.readFileSync(path.join(root, ".sitemedic/.gitignore"), "utf8")).toBe("*\n");

    fs.writeFileSync(path.join(root, "src/a.js"), "const a = 3;\n");
    const blocked = restoreFromManifest(ws, history, "inc1");
    expect(blocked.ok).toBe(false);
    expect(blocked.conflicts).toEqual(["src/a.js"]);

    const forced = restoreFromManifest(ws, history, "inc1", true);
    expect(forced.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, "src/a.js"), "utf8")).toBe("const a = 1;\n");
    expect(fs.existsSync(path.join(root, "src/new.js"))).toBe(false);
  });

  it("does not apply when the file changed after the plan was prepared", async () => {
    const root = tempProject({ "a.js": "x = 1\n" });
    const ws = new Workspace(root);
    const prepared = preparePlan(plan([{ type: "edit_file", file: "a.js", reason: "", edits: [{ find: "1", replace: "2" }] }]), ws);
    fs.writeFileSync(path.join(root, "a.js"), "x = 5\n");
    const res = await applyPlan(prepared, ws, new History(root), "inc2");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/changed since/);
    expect(fs.readFileSync(path.join(root, "a.js"), "utf8")).toBe("x = 5\n");
  });
});
