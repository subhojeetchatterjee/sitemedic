import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as path from "node:path";
import { EventStream, isApplyQuestion, resolveCli, sitemedicArgs, type IdeEvent } from "../src/protocol";

test("EventStream splits chunks into events and skips noise", () => {
  const got: IdeEvent[] = [];
  const s = new EventStream((e) => got.push(e));
  s.push('{"type":"hello","protocol":1');
  s.push(',"version":"0.1.0","mode":"watch","command":"npm run dev","root":"/p","model":null}\nnot json\n\n{"type":"exit","code":0}\n');
  assert.deepEqual(got.map((e) => e.type), ["hello", "exit"]);
});

test("resolveCli prefers an explicit path, then the project's install, then npx", () => {
  const root = "/proj";
  const local = path.join(root, "node_modules", "sitemedic", "dist", "cli.js");
  assert.deepEqual(resolveCli(root, { cliPath: "/x/cli.js" }, () => false), { argv: ["node", "/x/cli.js"], shell: false });
  assert.deepEqual(resolveCli(root, {}, (p) => p === local), { argv: ["node", local], shell: false });
  assert.deepEqual(resolveCli(root, {}, () => false, "linux"), { argv: ["npx", "--yes", "sitemedic"], shell: false });
  assert.equal(resolveCli(root, {}, () => false, "win32").shell, true);
});

test("sitemedicArgs passes the command as one argument after --", () => {
  assert.deepEqual(sitemedicArgs("watch", " npm run dev ", { provider: "claude" }), ["watch", "--ide", "--provider", "claude", "--", "npm run dev"]);
  assert.deepEqual(sitemedicArgs("run", "", {}), ["run", "--ide"]);
  assert.equal(isApplyQuestion("Apply this fix?"), true);
  assert.equal(isApplyQuestion("Undo the fix?"), false);
});
