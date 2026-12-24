import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { matchesGlob } from "../src/glob.js";
import { Redactor } from "../src/redact.js";
import { AccessError, Workspace, installCommand, pythonRequirementFor } from "../src/workspace.js";
import { tempProject } from "./helpers.js";

// A made-up Google-API-key-shaped string, built at runtime so secret scanners
// don't flag a literal: it was never issued and grants no access.
const FAKE_GOOGLE_KEY = ["AIza", "SyA", "1234567890", "abcdefghijklmnopqrstuv"].join("");

describe("glob", () => {
  it("matches gitignore-style patterns", () => {
    expect(matchesGlob(".env", ".env")).toBe(true);
    expect(matchesGlob("config/.env", ".env")).toBe(true);
    expect(matchesGlob(".env.local", ".env.*")).toBe(true);
    expect(matchesGlob("node_modules/x/index.js", "node_modules/**")).toBe(true);
    expect(matchesGlob("node_modules", "node_modules/**")).toBe(true);
    expect(matchesGlob("src/node_modules.ts", "node_modules/**")).toBe(false);
    expect(matchesGlob("src/a/b.ts", "src/**/*.ts")).toBe(true);
    expect(matchesGlob("lib/a.ts", "src/**/*.ts")).toBe(false);
    expect(matchesGlob("keys/prod.pem", "*.pem")).toBe(true);
  });
});

describe("Redactor", () => {
  it("scrubs env secret values and common token shapes", () => {
    const r = new Redactor({ STRIPE_SECRET_KEY: "sk_live_abcdefghijklmnop", HOME: "/home/me" });
    const out = r.redact(
      [
        "using sk_live_abcdefghijklmnop for payments",
        "home is /home/me",
        `const apiKey = "${FAKE_GOOGLE_KEY}"`,
        "DATABASE_URL=postgres://admin:hunter2pass@db:5432/app",
        "password: supersecretvalue",
      ].join("\n"),
    );
    expect(out).toContain("[REDACTED:STRIPE_SECRET_KEY]");
    expect(out).toContain("home is /home/me");
    expect(out).not.toContain("AIzaSy");
    expect(out).not.toContain("hunter2pass");
    expect(out).not.toContain("supersecretvalue");
  });
});

describe("Workspace", () => {
  // Creating symlinks needs admin rights or developer mode on Windows.
  it.skipIf(process.platform === "win32")("refuses paths outside the project, secrets, and symlink escapes", () => {
    const root = tempProject({ "src/a.js": "x", ".env": "SECRET=1", ".env.example": "SECRET=", "id_rsa": "k" });
    const outside = path.join(path.dirname(root), `outside-${path.basename(root)}.txt`);
    fs.writeFileSync(outside, "nope");
    fs.symlinkSync(outside, path.join(root, "src/link.txt"));
    const ws = new Workspace(root);
    expect(() => ws.readFile("../etc/passwd")).toThrow(AccessError);
    expect(() => ws.readFile("/etc/passwd")).toThrow(AccessError);
    expect(() => ws.readFile(".env")).toThrow(/protected/);
    expect(() => ws.readFile("id_rsa")).toThrow(/protected/);
    expect(() => ws.readFile("src/link.txt")).toThrow(/outside/);
    expect(ws.readFile(".env.example")).toContain("SECRET=");
    expect(ws.readFile("src/a.js")).toContain("1| x");
  });

  it("allows reading but not writing dependencies and lockfiles", () => {
    const root = tempProject({ "node_modules/x/index.js": "y", "package-lock.json": "{}" });
    const ws = new Workspace(root);
    expect(ws.readFile("node_modules/x/index.js")).toContain("y");
    expect(() => ws.resolve("node_modules/x/index.js", "write")).toThrow(/must not be edited/);
    expect(() => ws.resolve("package-lock.json", "write")).toThrow(/must not be edited/);
  });

  it("honours user protectedPaths", () => {
    const root = tempProject({ "infra/prod.tf": "x" });
    const ws = new Workspace(root, { protectedPaths: ["infra/**"] });
    expect(() => ws.readFile("infra/prod.tf")).toThrow(/protected/);
  });

  it("reads line ranges with numbered lines", () => {
    const root = tempProject({ "a.py": Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") });
    const out = new Workspace(root).readFile("a.py", 3, 4);
    expect(out).toContain("a.py lines 3-4 of 10");
    expect(out).toContain("3| line3");
    expect(out).toContain("4| line4");
    expect(out).not.toContain("line5");
  });

  it("searches with git grep, skipping protected files", () => {
    const root = tempProject({ "src/a.js": "const token = getUser();\n", ".env": "getUser=1\n", ".gitignore": ".env\n" }, { git: true });
    const out = new Workspace(root).searchCode("getUser");
    expect(out).toContain("src/a.js:1:");
    expect(out).not.toContain(".env");
  });

  it("searches without git too", () => {
    const root = tempProject({ "src/a.js": "function getUser() {}\n", "node_modules/z.js": "getUser" });
    const out = new Workspace(root).searchCode("getUser");
    expect(out).toContain("src/a.js:1:");
    expect(out).not.toContain("node_modules");
  });

  it("reports git changes", () => {
    const root = tempProject({ "a.js": "one\n" }, { git: true });
    fs.writeFileSync(path.join(root, "a.js"), "two\n");
    const out = new Workspace(root).gitChanges();
    expect(out).toContain("init");
    expect(out).toContain("-one");
    expect(out).toContain("+two");
  });
});

describe("package managers", () => {
  it("builds install commands for the detected manager", () => {
    expect(installCommand(tempProject({ "package.json": "{}" }), "node", ["zod"])).toEqual(["npm", "install", "zod"]);
    expect(installCommand(tempProject({ "pnpm-lock.yaml": "" }), "node", ["vitest"], true)).toEqual(["pnpm", "add", "-D", "vitest"]);
    expect(installCommand(tempProject({ "yarn.lock": "" }), "node", [])).toEqual(["yarn", "install"]);
    expect(installCommand(tempProject({ "uv.lock": "" }), "python", ["httpx"])).toEqual(["uv", "add", "httpx"]);
    const pip = installCommand(tempProject({ "requirements.txt": "" }), "python", []);
    expect(pip.slice(1)).toEqual(["-m", "pip", "install", "-r", "requirements.txt"]);
  });

  it("finds declared Python requirements by import name", () => {
    const root = tempProject({ "requirements.txt": "# deps\nPyYAML>=6.0\nrequests==2.31.0 ; python_version > '3.8'\n" });
    expect(pythonRequirementFor(root, "requests")).toBe("requests==2.31.0");
    expect(pythonRequirementFor(root, "flask")).toBeNull();
  });
});
