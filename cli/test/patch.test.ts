import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { replacements, unifiedPatch, type FileChange } from "../src/patch.js";
import { tempProject } from "./helpers.js";

/** Apply a patch with real git and return the resulting files. */
function gitApply(files: Record<string, string>, patch: string): { ok: boolean; err: string; read: (f: string) => string } {
  const root = tempProject(files, { git: true });
  fs.writeFileSync(path.join(root, "fix.patch"), patch);
  const r = spawnSync("git", ["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "fix.patch"], { cwd: root, encoding: "utf8" });
  return { ok: r.status === 0, err: r.stderr, read: (f) => fs.readFileSync(path.join(root, f), "utf8") };
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

describe("unifiedPatch", () => {
  const cases: Array<[string, string | null, string]> = [
    ["single change", lines(20), lines(20).replace("line 10\n", "line ten\n")],
    ["two distant changes", lines(40), lines(40).replace("line 3\n", "LINE 3\n").replace("line 35\n", "LINE 35\n")],
    ["insertion at top", lines(5), "header\n" + lines(5)],
    ["insertion at end", lines(5), lines(5) + "footer\n"],
    ["deletion", lines(8), lines(8).replace("line 4\n", "")],
    ["no trailing newline before", "a\nb\nc", "a\nB\nc\n"],
    ["no trailing newline after", "a\nb\nc\n", "a\nb\nC"],
    ["new file", null, "export const x = 1;\n"],
  ];
  for (const [name, before, after] of cases) {
    it(`git apply accepts it: ${name}`, () => {
      const change: FileChange = { file: "src/f.js", before, after };
      const patch = unifiedPatch([change]);
      const res = gitApply(before === null ? { "README": "x\n" } : { "src/f.js": before }, patch);
      expect(res.ok, `${res.err}\n${patch}`).toBe(true);
      expect(res.read("src/f.js")).toBe(after);
    });
  }

  it("is empty when nothing changes", () => {
    expect(unifiedPatch([{ file: "a", before: "x\n", after: "x\n" }])).toBe("");
  });
});

describe("replacements (GitHub suggestions)", () => {
  it("covers exactly the changed lines", () => {
    const before = lines(10);
    const after = before.replace("line 4\nline 5\n", "four\nfive\nfive and a half\n");
    expect(replacements({ file: "f", before, after })).toEqual([{ file: "f", start: 4, end: 5, lines: ["four", "five", "five and a half"] }]);
  });

  it("anchors pure insertions to a neighbouring line", () => {
    const before = "a\nb\n";
    expect(replacements({ file: "f", before, after: "a\nnew\nb\n" })).toEqual([{ file: "f", start: 1, end: 1, lines: ["a", "new"] }]);
    expect(replacements({ file: "f", before, after: "top\na\nb\n" })).toEqual([{ file: "f", start: 1, end: 1, lines: ["top", "a"] }]);
  });

  it("a deletion is a replacement with nothing", () => {
    expect(replacements({ file: "f", before: "a\nb\nc\n", after: "a\nc\n" })).toEqual([{ file: "f", start: 2, end: 2, lines: [] }]);
  });
});
