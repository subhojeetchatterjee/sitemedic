/**
 * Sandboxed view of the user's project. Every path the model asks for goes
 * through `resolve()`, which refuses anything outside the project root,
 * symlink escapes, and files that usually hold secrets.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRIVATE, DEFAULT_READ_ONLY, PRIVATE_EXCEPTIONS } from "./config.js";
import { matchesAny } from "./glob.js";
import { Redactor } from "./redact.js";

export const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".sitemedic",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "coverage",
  "target",
  "vendor",
  ".gradle",
  ".idea",
  ".vscode",
]);

const MAX_FILE_BYTES = 1_000_000;
const MAX_READ_LINES = 400;

export class AccessError extends Error {}

export class Workspace {
  readonly root: string;
  readonly redactor: Redactor;
  private privateGlobs: string[];
  private readOnlyGlobs: string[];
  private gitAvailable: boolean | null = null;

  constructor(root: string, opts: { protectedPaths?: string[]; redactor?: Redactor } = {}) {
    this.root = fs.realpathSync(path.resolve(root));
    this.redactor = opts.redactor ?? new Redactor();
    this.privateGlobs = [...DEFAULT_PRIVATE, ...(opts.protectedPaths ?? [])];
    this.readOnlyGlobs = DEFAULT_READ_ONLY;
  }

  /** Project-relative POSIX path for display. */
  rel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join("/") || ".";
  }

  isPrivate(rel: string): boolean {
    const base = path.posix.basename(rel);
    if (PRIVATE_EXCEPTIONS.includes(base)) return false;
    return matchesAny(rel, this.privateGlobs);
  }

  isReadOnly(rel: string): boolean {
    return matchesAny(rel, this.readOnlyGlobs);
  }

  /** Resolve a model-supplied path to an absolute path inside the root. */
  resolve(p: string, mode: "read" | "write" = "read"): string {
    if (typeof p !== "string" || !p.trim()) throw new AccessError("path is required");
    const cleaned = p.trim().replace(/^file:\/\//, "");
    const abs = path.resolve(this.root, cleaned);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new AccessError(`${p} is outside the project`);
    }
    // Follow symlinks for existing paths (or the nearest existing parent).
    let probe = abs;
    while (!fs.existsSync(probe) && probe !== this.root) probe = path.dirname(probe);
    const real = fs.realpathSync(probe);
    const realRel = path.relative(this.root, real);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new AccessError(`${p} resolves outside the project`);
    }
    const relPosix = rel.split(path.sep).join("/");
    if (this.isPrivate(relPosix)) throw new AccessError(`${relPosix} is protected (may contain secrets)`);
    if (mode === "write" && this.isReadOnly(relPosix)) {
      throw new AccessError(`${relPosix} must not be edited by a fix`);
    }
    return abs;
  }

  exists(p: string): boolean {
    try {
      return fs.existsSync(this.resolve(p));
    } catch {
      return false;
    }
  }

  readText(p: string): string {
    const abs = this.resolve(p);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) throw new AccessError(`${p} is a directory`);
    if (stat.size > MAX_FILE_BYTES) throw new AccessError(`${p} is too large (${stat.size} bytes)`);
    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 8000).includes(0)) throw new AccessError(`${p} looks like a binary file`);
    return buf.toString("utf8");
  }

  // ── Tools offered to the model (read-only) ────────────────────────────────

  readFile(p: string, start?: number, end?: number): string {
    const lines = this.readText(p).split("\n");
    const s = Math.max(1, Math.floor(start ?? 1));
    const e = Math.min(lines.length, Math.floor(end ?? s + MAX_READ_LINES - 1), s + MAX_READ_LINES - 1);
    const width = String(e).length;
    const body = lines
      .slice(s - 1, e)
      .map((l, i) => `${String(s + i).padStart(width)}| ${l}`)
      .join("\n");
    const more = e < lines.length ? `\n… (${lines.length - e} more lines; file has ${lines.length} lines)` : "";
    return this.redactor.redact(`${this.rel(this.resolve(p))} lines ${s}-${e} of ${lines.length}:\n${body}${more}`);
  }

  listFiles(p = "."): string {
    const abs = this.resolve(p);
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((d) => !(d.isDirectory() && SKIP_DIRS.has(d.name)))
      .filter((d) => !this.isPrivate(this.rel(path.join(abs, d.name))))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 200)
      .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
    return `${this.rel(abs)}/\n${entries.join("\n") || "(empty)"}`;
  }

  searchCode(query: string, opts: { regex?: boolean; glob?: string } = {}): string {
    if (!query) throw new AccessError("query is required");
    const max = 60;
    const results: string[] = [];
    if (this.hasGit()) {
      const args = ["grep", "-n", "-I", "--no-color", "--untracked", opts.regex ? "-E" : "-F", "-e", query];
      if (opts.glob) args.push("--", opts.glob);
      const r = spawnSync("git", args, { cwd: this.root, encoding: "utf8", maxBuffer: 10_000_000 });
      for (const line of (r.stdout ?? "").split("\n")) {
        if (!line) continue;
        const file = line.split(":")[0] ?? "";
        if (this.isPrivate(file) || file.split("/").some((seg) => SKIP_DIRS.has(seg))) continue;
        results.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
        if (results.length >= max) break;
      }
    } else {
      const re = opts.regex ? new RegExp(query) : null;
      this.walk((rel, abs) => {
        if (results.length >= max) return false;
        if (opts.glob && !matchesAny(rel, [opts.glob])) return true;
        let text: string;
        try {
          if (fs.statSync(abs).size > MAX_FILE_BYTES) return true;
          const buf = fs.readFileSync(abs);
          if (buf.subarray(0, 8000).includes(0)) return true;
          text = buf.toString("utf8");
        } catch {
          return true;
        }
        text.split("\n").forEach((l, i) => {
          if (results.length < max && (re ? re.test(l) : l.includes(query))) {
            results.push(`${rel}:${i + 1}:${l.length > 300 ? `${l.slice(0, 300)}…` : l}`);
          }
        });
        return true;
      });
    }
    if (!results.length) return `No matches for ${JSON.stringify(query)}.`;
    const suffix = results.length >= max ? `\n… (stopped at ${max} matches)` : "";
    return this.redactor.redact(results.join("\n") + suffix);
  }

  gitChanges(p?: string): string {
    if (!this.hasGit()) return "Not a git repository; no change history available.";
    const target = p ? this.rel(this.resolve(p)) : undefined;
    const run = (args: string[]) =>
      spawnSync("git", args, { cwd: this.root, encoding: "utf8", maxBuffer: 10_000_000 }).stdout ?? "";
    const log = run(["log", "-5", "--format=%h %ar %s"]).trim();
    const status = run(["status", "--short", "--untracked-files=normal"])
      .split("\n")
      .filter((l) => l.trim() && !this.isPrivate(l.slice(3).trim()))
      .join("\n");
    const diffArgs = ["diff", "HEAD", "--no-color", "--no-ext-diff"];
    diffArgs.push("--", ...(target ? [target] : ["."]), ...this.privateGlobs.map((g) => `:(exclude,glob)**/${g}`));
    let diff = run(diffArgs);
    if (diff.length > 12000) diff = `${diff.slice(0, 12000)}\n… (diff truncated)`;
    return this.redactor.redact(
      [`Recent commits:\n${log || "(none)"}`, `Uncommitted changes:\n${status || "(clean)"}`, diff ? `Diff vs HEAD:\n${diff}` : ""]
        .filter(Boolean)
        .join("\n\n"),
    );
  }

  /** Short summary used in the initial prompt. */
  changedFiles(): string[] {
    if (!this.hasGit()) return [];
    const r = spawnSync("git", ["status", "--short"], { cwd: this.root, encoding: "utf8" });
    return (r.stdout ?? "")
      .split("\n")
      .map((l) => l.slice(3).trim())
      .filter((f) => f && !this.isPrivate(f))
      .slice(0, 30);
  }

  hasGit(): boolean {
    if (this.gitAvailable === null) {
      const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: this.root, encoding: "utf8" });
      this.gitAvailable = r.status === 0 && r.stdout.trim() === "true";
    }
    return this.gitAvailable;
  }

  private walk(visit: (rel: string, abs: string) => boolean, dir = this.root, budget = { files: 5000 }): boolean {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const d of entries) {
      if (budget.files-- <= 0) return false;
      const abs = path.join(dir, d.name);
      const rel = this.rel(abs);
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        if (!this.walk(visit, abs, budget)) return false;
      } else if (d.isFile() && !this.isPrivate(rel)) {
        if (!visit(rel, abs)) return false;
      }
    }
    return true;
  }
}

// ── Package managers ──────────────────────────────────────────────────────

export type NodeManager = "npm" | "pnpm" | "yarn" | "bun";
export type PythonManager = "pip" | "uv" | "poetry";

const PACKAGE_MARKERS = {
  node: ["package.json"],
  python: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"],
  go: ["go.mod"],
  rust: ["Cargo.toml"],
};

/** Directories from `dir` up to `root` (both inclusive), nearest first. */
function upTo(root: string, dir: string): string[] {
  const out: string[] = [];
  let cur = path.resolve(root, dir);
  const top = path.resolve(root);
  if (cur !== top && !cur.startsWith(top + path.sep)) return [top];
  for (;;) {
    out.push(cur);
    if (cur === top) return out;
    cur = path.dirname(cur);
  }
}

/**
 * The package that owns `file` in a monorepo: the nearest directory (up to the
 * project root) with a package.json / pyproject.toml / go.mod / Cargo.toml. Returns a root-relative
 * path, "." for the root itself.
 */
export function packageDirFor(root: string, file: string | undefined, ecosystem: keyof typeof PACKAGE_MARKERS): string {
  if (!file) return ".";
  for (const d of upTo(root, path.dirname(file))) {
    if (PACKAGE_MARKERS[ecosystem].some((m) => fs.existsSync(path.join(d, m)))) {
      return path.relative(root, d).split(path.sep).join("/") || ".";
    }
  }
  return ".";
}

/** Lockfiles usually live at the workspace root, so look from `dir` upwards. */
export function detectNodeManager(root: string, dir = "."): NodeManager {
  for (const d of upTo(root, dir)) {
    if (fs.existsSync(path.join(d, "pnpm-lock.yaml"))) return "pnpm";
    if (fs.existsSync(path.join(d, "yarn.lock"))) return "yarn";
    if (fs.existsSync(path.join(d, "bun.lockb")) || fs.existsSync(path.join(d, "bun.lock"))) return "bun";
    if (fs.existsSync(path.join(d, "package-lock.json"))) return "npm";
  }
  return "npm";
}

export function detectPythonManager(root: string, dir = "."): PythonManager {
  for (const d of upTo(root, dir)) {
    if (fs.existsSync(path.join(d, "uv.lock"))) return "uv";
    if (fs.existsSync(path.join(d, "poetry.lock"))) return "poetry";
  }
  return "pip";
}

export function pythonExecutable(root: string, dir = "."): string {
  const win = process.platform === "win32";
  const inVenv = (d: string) => path.join(d, win ? "Scripts/python.exe" : "bin/python");
  if (process.env.VIRTUAL_ENV && fs.existsSync(inVenv(process.env.VIRTUAL_ENV))) return inVenv(process.env.VIRTUAL_ENV);
  for (const base of upTo(root, dir)) {
    for (const d of [".venv", "venv", "env"]) {
      const p = inVenv(path.join(base, d));
      if (fs.existsSync(p)) return p;
    }
  }
  return win ? "python" : "python3";
}

/** The argv that installs `packages` (or all declared deps when empty), run in `dir`. */
export function installCommand(
  root: string,
  ecosystem: "node" | "python" | "go" | "rust",
  packages: string[],
  dev = false,
  dir = ".",
): string[] {
  // Go: "go get mod@version" adds a module (and its go.sum entries); "go mod tidy" syncs go.mod/go.sum.
  if (ecosystem === "go") return packages.length ? ["go", "get", ...packages] : ["go", "mod", "tidy"];
  if (ecosystem === "rust") return packages.length ? ["cargo", "add", ...(dev ? ["--dev"] : []), ...packages] : ["cargo", "fetch"];
  if (ecosystem === "node") {
    const pm = detectNodeManager(root, dir);
    if (!packages.length) return [pm, "install"];
    const devFlag = { npm: "--save-dev", pnpm: "-D", yarn: "-D", bun: "-d" }[pm];
    const verb = pm === "npm" ? "install" : "add";
    return [pm, verb, ...(dev ? [devFlag] : []), ...packages];
  }
  const pm = detectPythonManager(root, dir);
  if (pm === "uv") return packages.length ? ["uv", "add", ...(dev ? ["--dev"] : []), ...packages] : ["uv", "sync"];
  if (pm === "poetry") {
    return packages.length ? ["poetry", "add", ...(dev ? ["--group", "dev"] : []), ...packages] : ["poetry", "install"];
  }
  const py = pythonExecutable(root, dir);
  if (!packages.length) {
    const req = fs.existsSync(path.join(root, dir, "requirements.txt")) ? ["-r", "requirements.txt"] : ["-e", "."];
    return [py, "-m", "pip", "install", ...req];
  }
  return [py, "-m", "pip", "install", ...packages];
}

/**
 * The go.mod requirement that provides a package, as "module@version"
 * (the longest required module path that is a prefix of the package path).
 */
export function goRequirementFor(root: string, pkg: string, dir = "."): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, dir, "go.mod"), "utf8");
  } catch {
    return null;
  }
  let best: { mod: string; version: string } | null = null;
  let inBlock = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\/\/.*/, "").trim();
    if (/^require\s*\($/.test(line)) inBlock = true;
    else if (inBlock && line === ")") inBlock = false;
    const m = (inBlock ? /^(\S+)\s+(v\S+)$/ : /^require\s+(\S+)\s+(v\S+)$/).exec(line);
    if (m && (pkg === m[1] || pkg.startsWith(`${m[1]}/`)) && (!best || m[1]!.length > best.mod.length)) best = { mod: m[1]!, version: m[2]! };
  }
  return best ? `${best.mod}@${best.version}` : null;
}

/** Is a Node package declared in package.json? */
export function nodeDependencyDeclared(root: string, pkg: string, dir = "."): boolean {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8")) as Record<string, Record<string, string>>;
    return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
      (k) => json[k] && Object.prototype.hasOwnProperty.call(json[k], pkg),
    );
  } catch {
    return false;
  }
}

/** Find a requirement spec for an import name in requirements*.txt / pyproject.toml. */
export function pythonRequirementFor(root: string, module: string, dir = "."): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/[-_.]+/g, "-");
  const want = norm(module);
  const base = path.join(root, dir);
  const files = fs.existsSync(base) ? fs.readdirSync(base).filter((f) => /^requirements.*\.txt$/.test(f) || f === "pyproject.toml") : [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(base, f), "utf8");
    for (const raw of text.split("\n")) {
      const line = raw.replace(/#.*/, "").trim().replace(/^["']|["'],?$/g, "");
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*([<>=!~;].*)?$/.exec(line);
      if (m && norm(m[1]!) === want) return line.split(";")[0]!.trim();
    }
  }
  return null;
}
