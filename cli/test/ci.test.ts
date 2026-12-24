import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ciSession } from "../src/ci.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { buildReview, commentableRanges } from "../src/github.js";
import { BufferOutput, Reporter } from "../src/ui.js";
import { Workspace } from "../src/workspace.js";
import { FakeModel, tempProject } from "./helpers.js";

const CART = `function total(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
module.exports = { total };
`;
const TEST = `const test = require("node:test");
const assert = require("node:assert");
const { total } = require("./cart");
test("total", () => assert.strictEqual(total([{ price: 2, qty: 3 }]), 6));
`;
const fix = {
  name: "propose_fix",
  args: {
    summary: "Use qty",
    root_cause: "items have qty, not quantity",
    confidence: 0.9,
    actions: [{ type: "edit_file", file: "cart.js", reason: "field name", edits: [{ find: "item.quantity", replace: "item.qty" }] }],
  },
};

/** A fake GitHub REST API for one PR that touches cart.js lines 1-4. */
function fakeGitHub() {
  const posted: any[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/pulls/7/files")) {
      return new Response(JSON.stringify([{ filename: "cart.js", patch: "@@ -1,4 +1,4 @@\n function total(items) {\n-  old\n+  new\n }\n module.exports = { total };" }]));
    }
    if (u.pathname.endsWith("/pulls/7/reviews") && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify(posted.map((p) => ({ body: p.body }))));
    }
    if (u.pathname.endsWith("/pulls/7/reviews") && init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ html_url: "https://github.example/o/r/pull/7#review" }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, posted };
}

describe("sitemedic ci", () => {
  it("diagnoses a CI failure, writes a patch and summary, and posts suggestions — without touching the checkout", async () => {
    const root = tempProject({ "cart.js": CART, "cart.test.js": TEST, "package.json": "{}" }, { git: true });
    const eventPath = path.join(root, "..", `event-${path.basename(root)}.json`);
    fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, head: { sha: "abc123" } } }));
    const summary = path.join(root, "..", `summary-${path.basename(root)}.md`);
    const env = { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: "pull_request", GITHUB_API_URL: "https://api.github.example", GITHUB_STEP_SUMMARY: summary };
    const gh = fakeGitHub();
    const out = new BufferOutput();
    const deps = {
      argv: [process.execPath, "--test"],
      shell: false,
      ws: new Workspace(root),
      config: DEFAULT_CONFIG,
      reporter: new Reporter(out),
      model: new FakeModel([[fix], [fix]]),
      github: true,
      env,
      fetch: gh.f,
      passthrough: false,
    };
    const r = await ciSession(deps);

    expect(r.code).not.toBe(0);
    expect(fs.readFileSync(path.join(root, "cart.js"), "utf8")).toBe(CART);
    const patch = fs.readFileSync(r.patchPath!, "utf8");
    expect(patch).toContain("-  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);");
    expect(spawnSync("git", ["apply", "--check", r.patchPath!], { cwd: root }).status).toBe(0);
    expect(fs.readFileSync(summary, "utf8")).toContain("**Root cause:** items have qty, not quantity");

    expect(gh.posted).toHaveLength(1);
    const review = gh.posted[0];
    expect(review).toMatchObject({ commit_id: "abc123", event: "COMMENT" });
    expect(review.comments).toEqual([
      expect.objectContaining({ path: "cart.js", line: 2, side: "RIGHT", body: expect.stringContaining("```suggestion\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n```") }),
    ]);
    expect(review.body).toContain("1 inline suggestion below");

    // A re-run of the same failure on the same commit does not post again.
    await ciSession(deps);
    expect(gh.posted).toHaveLength(1);
    expect(out.text).toContain("already reviewed");
  });

  it("passes through a green run", async () => {
    const root = tempProject({ "ok.test.js": `require("node:test")("ok", () => {});\n` });
    const r = await ciSession({ argv: [process.execPath, "--test"], shell: false, ws: new Workspace(root), config: DEFAULT_CONFIG, reporter: new Reporter(new BufferOutput()), model: null, passthrough: false });
    expect(r.code).toBe(0);
    expect(r.reportPath).toBeUndefined();
  });
});

describe("review placement", () => {
  it("only places suggestions inside the PR's diff hunks", () => {
    expect(commentableRanges("@@ -10,3 +12,5 @@ x\n@@ -40 +44 @@")).toEqual([[12, 16], [44, 44]]);
    const files = new Map([["a.js", [[12, 16]] as Array<[number, number]>]]);
    const review = buildReview("b", [
      { file: "a.js", start: 13, end: 14, lines: ["x", "y"] },
      { file: "a.js", start: 30, end: 30, lines: ["z"] },
      { file: "b.js", start: 1, end: 1, lines: ["w"] },
    ], files);
    expect(review.comments).toEqual([expect.objectContaining({ path: "a.js", start_line: 13, line: 14, start_side: "RIGHT" })]);
    expect(review.unplaced.map((u) => `${u.file}:${u.start}`)).toEqual(["a.js:30", "b.js:1"]);
  });

  it("uses a longer fence when the suggestion contains backticks", () => {
    const review = buildReview("", [{ file: "a.md", start: 1, end: 1, lines: ["use ```js blocks"] }], new Map([["a.md", [[1, 3]]]]));
    expect(review.comments[0]!.body).toContain("````suggestion\nuse ```js blocks\n````");
  });
});
