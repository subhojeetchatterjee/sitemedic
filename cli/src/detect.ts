/**
 * Turns raw process output into structured signals.
 *
 * `Monitor` watches the line stream: when a trigger line appears it captures
 * the surrounding block until output goes quiet, then `classify()` decides
 * what kind of breakage it is.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";

export type SignalKind =
  | "port_in_use"
  | "missing_module"
  | "build_error"
  | "lint_error"
  | "test_failure"
  | "runtime_error"
  | "crash";

export type Language = "node" | "python" | "typescript" | "unknown";

export interface Location {
  file: string;
  line: number;
  column?: number;
}

export interface Signal {
  kind: SignalKind;
  language: Language;
  title: string;
  message: string;
  /** The captured output block that produced this signal. */
  excerpt: string[];
  /** Project-relative locations, most relevant first. */
  locations: Location[];
  port?: number;
  module?: string;
  exitCode?: number | null;
  fingerprint: string;
}

const KIND_LABEL: Record<SignalKind, string> = {
  port_in_use: "port already in use",
  missing_module: "missing dependency",
  build_error: "build error",
  lint_error: "lint error",
  test_failure: "test failure",
  runtime_error: "runtime error",
  crash: "process crashed",
};

export function kindLabel(kind: SignalKind): string {
  return KIND_LABEL[kind];
}

// ── Triggers ────────────────────────────────────────────────────────────────

const TRIGGERS: RegExp[] = [
  /^Traceback \(most recent call last\):/,
  /^\s*(?:Uncaught\s+)?(?:[A-Za-z_][\w.]*)?(?:Error|Exception)(?: \[[A-Z0-9_]+\])?: \S/,
  /^\s*FAIL\s+\S/,
  /^FAILED \S/,
  /^ERROR \S+\.py/,
  /^=+ (?:FAILURES|ERRORS) =+$/,
  /EADDRINUSE|[Aa]ddress already in use/,
  /error TS\d+:/,
  /Cannot find (?:module|package) ['"]/,
  /ModuleNotFoundError: No module named/,
  /Internal server error/i,
  /Unhandled(?:Promise)?Rejection|unhandled rejection/i,
  /^\s*⨯ /,
  /^\s*(?:×|✗|✕|✖) \S/,
  // unittest
  /^(?:FAIL|ERROR): \S+ \(/,
  // ESLint (stylish), ruff, mypy
  /^\s+\d+:\d+\s+error\s+\S/,
  /^Found \d+ errors?\b/,
  /^\S+\.pyi?:\d+(?::\d+)?: error: /,
  /^\S+\.pyi?:\d+:\d+: [A-Z]+\d+ /,
  // esbuild / Vite / webpack / Next.js
  /^\s*✘ \[ERROR\]/,
  /^\[vite\].*(?:error|Error)/,
  /^ERROR in \S/,
  /^Failed to compile/,
  /^error during build:/,
];

export function isTrigger(line: string): boolean {
  return TRIGGERS.some((re) => re.test(line));
}

// ── Location helpers ────────────────────────────────────────────────────────

const VENDOR_RE = /(^|[/\\])(node_modules|site-packages|dist-packages|\.venv|venv|lib[/\\]python\d|<frozen|node:internal|internal[/\\]modules)/;

function normalizeFile(raw: string, root: string): string | null {
  // file:///C:/x.js → C:/x.js on Windows; file:///home/x.js → /home/x.js elsewhere.
  let file = raw.trim().replace(/^file:\/\//, "").replace(/^\/([A-Za-z]:[\\/])/, "$1");
  if (file.startsWith("node:") || file.startsWith("<")) return null;
  try {
    file = decodeURIComponent(file);
  } catch {
    /* keep raw */
  }
  if (path.isAbsolute(file)) {
    const rel = path.relative(root, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    file = rel;
  }
  file = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (VENDOR_RE.test(file)) return null;
  return file;
}

const SOURCE_EXT = "(?:[cm]?[jt]sx?|py|vue|svelte|astro|json)";
// file:line:col, optionally wrapped in parens (Node stack frames, Vitest "❯").
const FILE_LINE_RE = new RegExp(
  String.raw`(?:file://)?((?:[A-Za-z]:)?[\w.@~/\\-]*[\w-]\.${SOURCE_EXT}):(\d+)(?::(\d+))?`,
  "g",
);
const PY_FRAME_RE = /^\s*File "([^"]+)", line (\d+)/;
const TSC_PAREN_RE = /^(.+?\.(?:[cm]?tsx?|vue))\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TSC_COLON_RE = /^(.+?\.(?:[cm]?tsx?|vue)):(\d+):(\d+) - error (TS\d+): (.*)$/;

function addLoc(locs: Location[], loc: Location | null): void {
  if (!loc) return;
  if (locs.some((l) => l.file === loc.file && l.line === loc.line)) return;
  locs.push(loc);
}

function genericLocations(lines: string[], root: string): Location[] {
  const locs: Location[] = [];
  for (const line of lines) {
    for (const m of line.matchAll(FILE_LINE_RE)) {
      const file = normalizeFile(m[1]!, root);
      if (file) addLoc(locs, { file, line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined });
    }
  }
  return locs;
}

function pythonLocations(lines: string[], root: string): Location[] {
  const frames: Location[] = [];
  for (const line of lines) {
    const m = PY_FRAME_RE.exec(line);
    if (m) {
      const file = normalizeFile(m[1]!, root);
      if (file) frames.push({ file, line: Number(m[2]) });
    }
  }
  // Python prints the innermost frame last.
  const locs: Location[] = [];
  for (const f of frames.reverse()) addLoc(locs, f);
  // pytest short tracebacks: "tests/test_x.py:12: AssertionError"
  for (const line of lines) {
    const m = /^([\w./\\-]+\.py):(\d+): /.exec(line);
    if (m) {
      const file = normalizeFile(m[1]!, root);
      if (file) addLoc(locs, { file, line: Number(m[2]) });
    }
  }
  return locs;
}

// ── Classification ──────────────────────────────────────────────────────────

const PY_EXC_RE = /^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Warning|Iteration|Fault))(?::\s?(.*))?$/;
const NODE_ERR_RE = /^\s*(?:Uncaught\s+)?((?:[A-Za-z_$][\w$]*)?(?:Error|Exception))(?: \[([A-Z0-9_]+)\])?: (.*)$/;

function packageFromSpecifier(spec: string): string | null {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || /^[A-Za-z]:[\\/]/.test(spec)) return null;
  // Path aliases (@/lib, ~/x) and package.json subpath imports (#x) are project code.
  if (/^(?:@\/|~\/|#)/.test(spec)) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? null);
}

interface Draft {
  kind: SignalKind;
  language: Language;
  title: string;
  message: string;
  locations: Location[];
  port?: number;
  module?: string;
}

function detectPort(text: string): Draft | null {
  if (!/EADDRINUSE|address already in use/i.test(text)) return null;
  const m =
    /EADDRINUSE[^\n]*?:(\d{2,5})\b/.exec(text) ??
    /address already in use[^\n]*?:(\d{2,5})\b/i.exec(text) ??
    /\(\s*'[^']*',\s*(\d{2,5})\s*\)/.exec(text) ??
    /port\s+(\d{2,5})/i.exec(text);
  const port = m ? Number(m[1]) : undefined;
  const python = /Traceback|OSError|\[Errno/.test(text);
  return {
    kind: "port_in_use",
    language: python ? "python" : "node",
    title: port ? `Port ${port} is already in use` : "Address already in use",
    message: text.split("\n").find((l) => /EADDRINUSE|address already in use/i.test(l))?.trim() ?? "Address already in use",
    locations: [],
    port,
  };
}

function detectMissingModule(lines: string[], root: string): Draft | null {
  for (const line of lines) {
    let m = /ModuleNotFoundError: No module named '([^']+)'/.exec(line);
    if (m) {
      const mod = m[1]!.split(".")[0]!;
      return {
        kind: "missing_module",
        language: "python",
        title: `Python module '${mod}' is not installed`,
        message: line.replace(/^E\s+/, "").trim(),
        locations: pythonLocations(lines, root),
        module: mod,
      };
    }
    m =
      /Cannot find (?:module|package) '([^']+)'/.exec(line) ??
      /Cannot find (?:module|package) "([^"]+)"/.exec(line) ??
      /Failed to resolve import "([^"]+)"/.exec(line) ??
      /Module not found: (?:Error: )?Can't resolve '([^']+)'/.exec(line);
    if (m) {
      const pkg = packageFromSpecifier(m[1]!);
      // A relative import that does not resolve is a code bug, not a missing package.
      if (!pkg) return null;
      return {
        kind: "missing_module",
        language: "node",
        title: `Package '${pkg}' cannot be found`,
        message: line.trim(),
        locations: genericLocations(lines, root),
        module: pkg,
      };
    }
  }
  return null;
}

function detectTsc(lines: string[], root: string): Draft | null {
  const errors: Array<{ loc: Location | null; code: string; msg: string }> = [];
  for (const line of lines) {
    const m = TSC_PAREN_RE.exec(line) ?? TSC_COLON_RE.exec(line);
    if (m) {
      const file = normalizeFile(m[1]!, root);
      errors.push({
        loc: file ? { file, line: Number(m[2]), column: Number(m[3]) } : null,
        code: m[4]!,
        msg: m[5]!,
      });
    }
  }
  if (!errors.length) return null;
  const first = errors[0]!;
  const locs: Location[] = [];
  for (const e of errors) addLoc(locs, e.loc);
  return {
    kind: "build_error",
    language: "typescript",
    title: errors.length === 1 ? `TypeScript error ${first.code}` : `${errors.length} TypeScript errors`,
    message: `${first.code}: ${first.msg}`,
    locations: locs,
  };
}

function detectUnittest(lines: string[], root: string): Draft | null {
  const failed: string[] = [];
  for (const line of lines) {
    const m = /^(?:FAIL|ERROR): (\S+) \(([^)]+)\)/.exec(line);
    if (m) failed.push(`${m[2]!.split(".").slice(-2, -1)[0] ?? m[2]}.${m[1]}`);
  }
  if (!failed.length || !lines.some((l) => /^(?:FAILED \((?:failures|errors)=|Ran \d+ tests?)/.test(l))) return null;
  // The exception line closing the first traceback ("AssertionError: 30.0 != 40.0").
  const start = lines.findIndex((l) => /^(?:FAIL|ERROR): /.test(l));
  const exc = lines.slice(start).find((l) => PY_EXC_RE.test(l.trim()));
  const unique = [...new Set(failed)];
  return {
    kind: "test_failure",
    language: "python",
    title: unique.length > 1 ? `${unique.length} unittest tests failed` : `unittest: ${unique[0]} failed`,
    message: exc?.trim() ?? unique[0]!,
    locations: pythonLocations(lines.slice(start), root),
  };
}

function detectLint(lines: string[], root: string): Draft | null {
  const errors: Array<{ loc: Location | null; msg: string; rule?: string }> = [];
  let language: Language = "node";
  let tool = "ESLint";
  let currentFile: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // ESLint stylish: a file header, then "  3:7  error  message  rule".
    if (/^(?:[A-Za-z]:)?[\/.]?[\w.@~/\\-]+\.[cm]?[jt]sx?$/.test(line.trim()) && !line.startsWith(" ")) {
      currentFile = normalizeFile(line.trim(), root);
      continue;
    }
    let m = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}(\S+))?\s*$/.exec(line);
    if (m && currentFile) {
      errors.push({ loc: { file: currentFile, line: Number(m[1]), column: Number(m[2]) }, msg: m[3]!, rule: m[4] });
      continue;
    }
    // mypy: "app.py:12: error: Incompatible return value type  [return-value]"
    m = /^(.+?\.pyi?):(\d+)(?::(\d+))?: error: (.+?)(?:\s+\[([\w-]+)\])?$/.exec(line);
    if (m) {
      language = "python";
      tool = "mypy";
      const file = normalizeFile(m[1]!, root);
      errors.push({ loc: file ? { file, line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined } : null, msg: m[4]!, rule: m[5] });
      continue;
    }
    // ruff (concise): "app.py:1:8: F401 [*] `os` imported but unused"
    m = /^(.+?\.pyi?):(\d+):(\d+): ([A-Z]+\d+) (?:\[\*\] )?(.*)$/.exec(line);
    if (m) {
      language = "python";
      tool = "ruff";
      const file = normalizeFile(m[1]!, root);
      errors.push({ loc: file ? { file, line: Number(m[2]), column: Number(m[3]) } : null, msg: m[5]!, rule: m[4] });
      continue;
    }
    // ruff (full): "F401 [*] `os` imported but unused" then " --> app.py:1:8"
    m = /^\s*-->\s+(.+?\.pyi?):(\d+):(\d+)/.exec(line);
    const head = /^([A-Z]+\d+) (?:\[\*\] )?(.*)$/.exec(lines[i - 1]?.trim() ?? "");
    if (m && head) {
      language = "python";
      tool = "ruff";
      const file = normalizeFile(m[1]!, root);
      errors.push({ loc: file ? { file, line: Number(m[2]), column: Number(m[3]) } : null, msg: head[2]!, rule: head[1] });
    }
  }
  if (!errors.length) return null;
  // Real type errors from mypy are build errors; lint findings are lint errors.
  const kind: SignalKind = tool === "mypy" ? "build_error" : "lint_error";
  const first = errors[0]!;
  const locs: Location[] = [];
  for (const e of errors) addLoc(locs, e.loc);
  return {
    kind,
    language,
    title: errors.length === 1 ? `${tool}: ${first.rule ?? "error"}` : `${errors.length} ${tool} errors`,
    message: `${first.msg}${first.rule ? ` (${first.rule})` : ""}`,
    locations: locs,
  };
}

function detectBundler(lines: string[], root: string): Draft | null {
  let message: string | null = null;
  let title = "Build failed";
  const locs: Location[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // esbuild (also Vite's dep optimizer): "✘ [ERROR] Expected ';'" then "    src/a.ts:3:8:"
    let m = /^\s*✘ \[ERROR\] (.*)$/.exec(line);
    if (m) {
      message ??= m[1]!.trim();
      title = "esbuild error";
      continue;
    }
    // Vite: "[vite] Internal server error: …" / "[plugin:vite:esbuild] Transform failed…"
    m = /^\[(?:vite|plugin:[\w:-]+)\]:? (?:Internal server error: )?(.*)$/.exec(line);
    if (m && /error|fail|unexpected|cannot|could not|does not/i.test(m[1]!)) {
      message ??= m[1]!.trim();
      title = "Vite error";
      continue;
    }
    // webpack: "ERROR in ./src/index.js 3:0-24" + next line; Next.js: "⨯ ./app/page.tsx:3:1"
    m = /^(?:ERROR in|\s*⨯) (\.{0,2}\/?[\w.@~/\\-]+\.[\w]+)(?::(\d+):(\d+)| (\d+):(\d+)(?:-\d+)?)?\s*$/.exec(line);
    if (m) {
      const file = normalizeFile(m[1]!, root);
      const ln = m[2] ?? m[4];
      const col = m[3] ?? m[5];
      if (file) addLoc(locs, { file, line: ln ? Number(ln) : 1, column: col ? Number(col) : undefined });
      const next = lines.slice(i + 1).find((l) => l.trim());
      message ??= next?.trim() ?? line.trim();
      title = line.trim().startsWith("ERROR in") ? "webpack error" : "Next.js build error";
      continue;
    }
    if (/^(?:Failed to compile|error during build:)/.test(line.trim())) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next && !message) message = next.trim();
    }
  }
  if (!message) return null;
  for (const l of genericLocations(lines, root)) addLoc(locs, l);
  return { kind: "build_error", language: "node", title, message, locations: locs };
}

function detectPytest(lines: string[], root: string): Draft | null {
  const failed: string[] = [];
  let reason = "";
  for (const line of lines) {
    const m = /^(FAILED|ERROR) (\S+?)(?: - (.*))?$/.exec(line);
    if (m && (m[2]!.includes(".py") || m[1] === "FAILED")) {
      failed.push(m[2]!);
      if (!reason && m[3]) reason = m[3];
    }
  }
  const banner = lines.some((l) => /^=+ (?:FAILURES|ERRORS) =+$/.test(l) || /^=+ .*\b\d+ (?:failed|errors?)\b.* =+$/.test(l));
  if (!failed.length && !banner) return null;
  // pytest truncates the summary line to the terminal width; the "E   " lines are complete.
  const eLines = lines.filter((l) => /^E\s{2,}\S/.test(l)).map((l) => l.replace(/^E\s+/, ""));
  if (eLines.length) reason = eLines.slice(0, 2).join(" ");
  const name = failed[0]?.split("::").slice(1).join("::");
  return {
    kind: "test_failure",
    language: "python",
    title:
      failed.length > 1 ? `${failed.length} pytest tests failed` : name ? `pytest: ${name} failed` : "pytest tests failed",
    message: reason || failed[0] || "Test failure",
    locations: pythonLocations(lines, root),
  };
}

function detectJsTests(lines: string[], root: string): Draft | null {
  const failFiles: string[] = [];
  const testNames: string[] = [];
  for (const line of lines) {
    const fail = /^\s*FAIL\s+(\S+)(?:\s+>\s+(.*))?/.exec(line);
    if (fail) {
      failFiles.push(fail[1]!);
      if (fail[2]) testNames.push(fail[2].trim());
      continue;
    }
    const bullet = /^\s*●\s+(.+)$/.exec(line);
    if (bullet && !/Test suite failed to run|Console/.test(bullet[1]!)) testNames.push(bullet[1]!.trim());
    const cross = /^\s*(?:×|✗|✕|✖)\s+(.+?)(?:\s+\(?[\d.]+\s?m?s\)?)?$/.exec(line);
    if (cross && !/^failing tests:?$/i.test(cross[1]!.trim())) testNames.push(cross[1]!.trim());
  }
  if (!failFiles.length && !testNames.length) return null;
  const errIdx = [
    lines.findIndex((l) => /^\s*(?:AssertionError|Error|TypeError|ReferenceError|SyntaxError|RangeError)\b.*:/.test(l)),
    lines.findIndex((l) => /expect\(.*\)\./.test(l)),
    lines.findIndex((l) => /^\s*(Expected|Received):/.test(l)),
  ].find((i) => i >= 0);
  const errLine = errIdx === undefined ? undefined : withDetail(lines, errIdx);
  const uniqueTests = [...new Set(testNames)];
  // Stack frames first (innermost project frame = where it threw); node --test's
  // "test at file:line" points at the test's declaration, so it goes last.
  const isDecl = (l: string) => /^\s*test at /.test(l);
  const locs = genericLocations(lines.filter((l) => !isDecl(l)), root);
  for (const l of genericLocations(lines.filter(isDecl), root)) addLoc(locs, l);
  return {
    kind: "test_failure",
    language: "node",
    title:
      uniqueTests.length > 1
        ? `${uniqueTests.length} tests failed`
        : uniqueTests[0]
          ? `Test failed: ${uniqueTests[0]}`
          : `Test suite failed: ${failFiles[0]}`,
    message: (errLine ?? uniqueTests[0] ?? failFiles[0] ?? "Test failure").trim(),
    locations: locs,
  };
}

function detectPythonTraceback(lines: string[], root: string): Draft | null {
  const start = lines.findIndex((l) => /^Traceback \(most recent call last\):/.test(l));
  if (start < 0) return null;
  let excLine = "";
  for (let i = lines.length - 1; i > start; i--) {
    const l = lines[i]!;
    if (PY_EXC_RE.test(l) || (/^[A-Z][\w.]*: /.test(l) && !l.startsWith(" "))) {
      excLine = l.trim();
      break;
    }
  }
  const m = PY_EXC_RE.exec(excLine);
  const exc = m?.[1] ?? excLine.split(":")[0] ?? "Exception";
  return {
    kind: "runtime_error",
    language: "python",
    title: exc,
    message: excLine || "Python exception",
    locations: pythonLocations(lines, root),
  };
}

/** "AssertionError: Expected values to be strictly equal:" — the detail is on the next lines. */
function withDetail(lines: string[], idx: number): string {
  const message = lines[idx]!.trim();
  if (!message.endsWith(":")) return message;
  const detail = lines
    .slice(idx + 1, idx + 6)
    .filter((l) => l.trim() && !/^\s+at /.test(l))
    .slice(0, 2)
    .map((l) => l.trim());
  return detail.length ? `${message} ${detail.join(" ")}` : message;
}

function detectNodeError(lines: string[], root: string): Draft | null {
  for (const [idx, line] of lines.entries()) {
    const m = NODE_ERR_RE.exec(line);
    if (!m) continue;
    const syntax = m[1] === "SyntaxError";
    const message = withDetail(lines, idx);
    return {
      kind: syntax ? "build_error" : "runtime_error",
      language: "node",
      title: m[2] ? `${m[1]} [${m[2]}]` : m[1]!,
      message,
      locations: genericLocations(lines, root),
    };
  }
  const unhandled = lines.find((l) => /Unhandled(?:Promise)?Rejection|unhandled rejection|Internal server error|^\s*⨯ /i.test(l));
  if (unhandled) {
    return {
      kind: "runtime_error",
      language: "node",
      title: "Unhandled error",
      message: unhandled.trim(),
      locations: genericLocations(lines, root),
    };
  }
  return null;
}

function normalizeMessage(msg: string): string {
  return msg
    .replace(/0x[0-9a-f]+/gi, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function fingerprintOf(kind: SignalKind, message: string, file?: string): string {
  return createHash("sha1")
    .update(`${kind}|${normalizeMessage(message)}|${file ?? ""}`)
    .digest("hex")
    .slice(0, 12);
}

/** Classify a captured block of (ANSI-stripped) output lines. */
export function classify(
  lines: string[],
  opts: { root: string; exitCode?: number | null },
): Signal | null {
  const text = lines.join("\n");
  const draft =
    detectPort(text) ??
    detectMissingModule(lines, opts.root) ??
    detectTsc(lines, opts.root) ??
    detectUnittest(lines, opts.root) ??
    detectPytest(lines, opts.root) ??
    detectLint(lines, opts.root) ??
    detectBundler(lines, opts.root) ??
    detectJsTests(lines, opts.root) ??
    detectPythonTraceback(lines, opts.root) ??
    detectNodeError(lines, opts.root);

  if (!draft) {
    if (opts.exitCode === undefined || opts.exitCode === 0) return null;
    const tail = lines.filter((l) => l.trim()).slice(-1)[0] ?? "";
    return finish(
      {
        kind: "crash",
        language: "unknown",
        title: `Process exited with code ${opts.exitCode ?? "unknown"}`,
        message: tail.trim() || `exit code ${opts.exitCode}`,
        locations: genericLocations(lines, opts.root),
      },
      lines,
      opts.exitCode,
    );
  }
  return finish(draft, lines, opts.exitCode);
}

function finish(draft: Draft, lines: string[], exitCode: number | null | undefined): Signal {
  return {
    ...draft,
    excerpt: trimBlank(lines),
    exitCode,
    fingerprint: fingerprintOf(draft.kind, draft.message, draft.locations[0]?.file),
  };
}

function trimBlank(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a]!.trim()) a++;
  while (b > a && !lines[b - 1]!.trim()) b--;
  return lines.slice(a, b);
}

/** Pick the most actionable signal of several (used by `run` mode). */
export function primarySignal(signals: Signal[]): Signal | undefined {
  const order: SignalKind[] = ["port_in_use", "missing_module", "build_error", "runtime_error", "test_failure", "lint_error", "crash"];
  return [...signals].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0];
}

// ── Streaming monitor ───────────────────────────────────────────────────────

export interface MonitorOptions {
  root: string;
  /** Finalize a capture after this much silence. */
  quietMs?: number;
  /** Lines kept before the trigger (Node prints the code frame first). */
  contextBefore?: number;
  maxCapture?: number;
  historySize?: number;
  ignore?: RegExp[];
}

export declare interface Monitor {
  on(event: "signal", listener: (signal: Signal) => void): this;
  emit(event: "signal", signal: Signal): boolean;
}

export class Monitor extends EventEmitter {
  private history: string[] = [];
  private capture: string[] | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastSignalAt = 0;
  private readonly o: Required<Omit<MonitorOptions, "ignore">> & { ignore: RegExp[] };

  constructor(opts: MonitorOptions) {
    super();
    this.o = {
      quietMs: 600,
      contextBefore: 8,
      maxCapture: 400,
      historySize: 500,
      ignore: [],
      ...opts,
    };
  }

  /** Recent output, newest last. */
  tail(n: number): string[] {
    return this.history.slice(-n);
  }

  push(line: string): void {
    this.history.push(line);
    if (this.history.length > this.o.historySize) this.history.shift();

    if (this.capture) {
      this.capture.push(line);
      if (this.capture.length >= this.o.maxCapture) this.flush();
      else this.arm();
      return;
    }
    if (isTrigger(line) && !this.o.ignore.some((re) => re.test(line))) {
      const before = this.history.slice(-(this.o.contextBefore + 1), -1);
      this.capture = [...before, line];
      this.arm();
    }
  }

  /** Call when the process exits: flushes any capture and reports crashes. */
  processExited(code: number | null): void {
    const hadCapture = this.capture !== null;
    if (hadCapture) this.flush(code);
    const recentlySignalled = Date.now() - this.lastSignalAt < 3000;
    if (code !== 0 && !recentlySignalled) {
      const sig = classify(this.tail(80), { root: this.o.root, exitCode: code ?? null });
      if (sig) this.signal(sig);
    }
  }

  /** Flush pending capture immediately (e.g. before deciding in run mode). */
  flush(exitCode?: number | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const block = this.capture;
    this.capture = null;
    if (!block) return;
    const sig = classify(block, { root: this.o.root, exitCode: exitCode === 0 ? undefined : exitCode });
    if (sig) this.signal(sig);
  }

  private signal(sig: Signal): void {
    this.lastSignalAt = Date.now();
    this.emit("signal", sig);
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.o.quietMs);
  }
}
