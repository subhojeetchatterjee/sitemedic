import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { IdeChannel, IdePrompter, type IdeEvent } from "../src/ide.js";
import { runSession } from "../src/session.js";
import { BufferOutput, Reporter } from "../src/ui.js";
import { Workspace } from "../src/workspace.js";
import { FakeModel, tempProject } from "./helpers.js";

const CART = "exports.total = (items) => items.reduce((s, i) => s + i.price * i.quantity, 0);\n";
const TEST = `require("node:test")("total", () => require("node:assert").strictEqual(require("./cart").total([{ price: 2, qty: 3 }]), 6));\n`;
const fix = {
  name: "propose_fix",
  args: { summary: "Use qty", root_cause: "field name", confidence: 0.9, actions: [{ type: "edit_file", file: "cart.js", reason: "r", edits: [{ find: "i.quantity", replace: "i.qty" }] }] },
};

function editor(answer: (q: Extract<IdeEvent, { type: "question" }>) => boolean) {
  const events: IdeEvent[] = [];
  const input = new PassThrough();
  const channel = new IdeChannel((line) => {
    const e = JSON.parse(line) as IdeEvent;
    events.push(e);
    // The "editor" answers asynchronously, as a person clicking would.
    if (e.type === "question") setImmediate(() => input.write(`${JSON.stringify({ type: "answer", qid: e.qid, yes: answer(e) })}\n`));
  }, input);
  return { events, channel, input };
}

describe("--ide protocol", () => {
  it("streams incident, steps, plan with files and patch, and asks the editor before applying", async () => {
    const root = tempProject({ "cart.js": CART, "cart.test.js": TEST });
    const { events, channel } = editor((q) => /apply/i.test(q.text));
    const code = await runSession({
      argv: [process.execPath, "--test"],
      shell: false,
      ws: new Workspace(root),
      config: DEFAULT_CONFIG,
      reporter: new Reporter(new BufferOutput()),
      prompter: new IdePrompter(channel),
      model: new FakeModel([[{ name: "read_file", args: { path: "cart.js" } }], [fix]]),
      passthrough: false,
      emit: channel.emit,
    });
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(root, "cart.js"), "utf8")).toContain("i.qty");
    const types = events.map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(["incident", "step"]);
    const incident = events[0] as Extract<IdeEvent, { type: "incident" }>;
    expect(path.isAbsolute(incident.locations[0]!.file)).toBe(true);
    const plan = events.find((e) => e.type === "plan") as Extract<IdeEvent, { type: "plan" }>;
    expect(plan.files[0]).toMatchObject({ file: path.join(root, "cart.js"), before: CART });
    expect(plan.files[0]!.after).toContain("i.qty");
    expect(plan.patch).toContain("+exports.total");
    const question = events.find((e) => e.type === "question") as Extract<IdeEvent, { type: "question" }>;
    expect(question.text).toBe("Apply this fix?");
    expect(types.indexOf("question")).toBeGreaterThan(types.indexOf("plan"));
    expect(events.filter((e) => e.type === "status").map((e) => (e as { status: string }).status)).toEqual(["applied", "verified"]);
  });

  it("a rejection in the editor changes nothing", async () => {
    const root = tempProject({ "cart.js": CART, "cart.test.js": TEST });
    const { events, channel } = editor(() => false);
    const code = await runSession({
      argv: [process.execPath, "--test"],
      shell: false,
      ws: new Workspace(root),
      config: DEFAULT_CONFIG,
      reporter: new Reporter(new BufferOutput()),
      prompter: new IdePrompter(channel),
      model: new FakeModel([[fix]]),
      passthrough: false,
      emit: channel.emit,
    });
    expect(code).not.toBe(0);
    expect(fs.readFileSync(path.join(root, "cart.js"), "utf8")).toBe(CART);
    expect(events.at(-1)).toMatchObject({ type: "status", status: "rejected" });
  });

  it("answers no to pending questions when the editor disconnects", async () => {
    const { channel, input } = editor(() => true);
    // Replace the auto-answering editor with silence, then hang up.
    const silent = new IdeChannel(() => {}, input);
    const pending = silent.ask("Apply this fix?", false);
    input.end();
    expect(await pending).toBe(false);
    void channel;
  });
});
