import { describe, expect, it } from "vitest";
import { classify } from "../src/detect.js";
import { buildIncidentMessage, diagnose, type Incident } from "../src/diagnose.js";
import { Redactor } from "../src/redact.js";
import { Workspace } from "../src/workspace.js";
import { FakeModel, tempProject } from "./helpers.js";

function setup() {
  const root = tempProject({
    "src/cart.js": "export function total(items) {\n  return items.reduce((s, i) => s + i.price, 0) - 1;\n}\n",
    ".env": "SECRET=abc",
  });
  const ws = new Workspace(root, { redactor: new Redactor({ API_TOKEN: "tok_1234567890" }) });
  const signal = classify(["Error: total was wrong tok_1234567890", `    at total (${root}/src/cart.js:2:10)`], { root })!;
  const incident: Incident = { id: "i1", signal, command: "node test.js", outputTail: [] };
  return { root, ws, incident };
}

const fixCall = (find = "  return items.reduce((s, i) => s + i.price, 0) - 1;") => ({
  name: "propose_fix",
  args: {
    summary: "Remove the stray - 1",
    root_cause: "off by one",
    confidence: 0.9,
    actions: [{ type: "edit_file", file: "src/cart.js", reason: "fix", edits: [{ find, replace: "  return items.reduce((s, i) => s + i.price, 0);" }] }],
  },
});

describe("buildIncidentMessage", () => {
  it("includes the error, the code around the first location, and redacts secrets", () => {
    const { ws, incident } = setup();
    const msg = buildIncidentMessage(incident, ws);
    expect(msg).toContain("src/cart.js:2");
    expect(msg).toContain("2|   return items.reduce");
    expect(msg).not.toContain("tok_1234567890");
    expect(msg).toContain("[REDACTED:API_TOKEN]");
  });
});

describe("diagnose", () => {
  it("investigates with tools, then returns a validated fix", async () => {
    const { ws, incident } = setup();
    const model = new FakeModel([[{ name: "read_file", args: { path: "src/cart.js" } }], [fixCall()]]);
    const steps: string[] = [];
    const d = await diagnose(incident, ws, model, { maxSteps: 5, onStep: (s) => steps.push(s.summary) });
    expect(d.kind).toBe("fix");
    if (d.kind !== "fix") return;
    expect(d.prepared.files[0]!.after).toContain("0);\n}");
    expect(steps[0]).toBe("read src/cart.js");
    const toolResult = model.sessions[0]!.received[1]!.results![0]!;
    expect(String(toolResult.response.output)).toContain("1| export function total");
  });

  it("feeds validation errors back so the model can correct its fix", async () => {
    const { ws, incident } = setup();
    const model = new FakeModel([[fixCall("  return items.reduce((s,i)=>s+i.price,0) - 1;")], [fixCall()]]);
    const d = await diagnose(incident, ws, model, { maxSteps: 5 });
    expect(d.kind).toBe("fix");
    const feedback = model.sessions[0]!.received[1]!.results![0]!.response.error as string;
    expect(feedback).toMatch(/not found/);
  });

  it("returns tool errors to the model instead of failing (protected files, bad paths)", async () => {
    const { ws, incident } = setup();
    const model = new FakeModel([[{ name: "read_file", args: { path: ".env" } }, { name: "read_file", args: { path: "../../etc/passwd" } }], [fixCall()]]);
    const d = await diagnose(incident, ws, model, { maxSteps: 5 });
    expect(d.kind).toBe("fix");
    const results = model.sessions[0]!.received[1]!.results!;
    expect(results[0]!.response.error).toMatch(/protected/);
    expect(results[1]!.response.error).toMatch(/outside/);
  });

  it("forces a conclusion when the investigation budget runs out", async () => {
    const { ws, incident } = setup();
    const read = [{ name: "list_files", args: {} }];
    const model = new FakeModel([read, read, [{ name: "cannot_fix", args: { summary: "unclear", root_cause: "unknown", suggestions: ["add logging"] } }]]);
    const d = await diagnose(incident, ws, model, { maxSteps: 2 });
    expect(d.kind).toBe("no_fix");
    if (d.kind === "no_fix") expect(d.suggestions).toEqual(["add logging"]);
    const lastOpts = model.sessions[0]!.received[2]!.opts;
    expect(lastOpts?.onlyTools).toEqual(["propose_fix", "cannot_fix"]);
  });

  it("gives up after repeated invalid fixes", async () => {
    const { ws, incident } = setup();
    const bad = [fixCall("nope")];
    const d = await diagnose(incident, ws, new FakeModel([bad, bad, bad]), { maxSteps: 5 });
    expect(d.kind).toBe("error");
  });

  it("reports model failures as errors", async () => {
    const { ws, incident } = setup();
    const d = await diagnose(incident, ws, new FakeModel([]), { maxSteps: 5 });
    expect(d.kind).toBe("error");
  });
});
