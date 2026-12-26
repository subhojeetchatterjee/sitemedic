/**
 * Fix plans: what the model may propose, how it is validated against the
 * real files before the user ever sees it, and how it is rendered.
 */
import fs from "node:fs";
import { c } from "./ui.js";
import { AccessError, type Workspace } from "./workspace.js";

export type Ecosystem = "node" | "python" | "go" | "rust";

export interface Edit {
  find: string;
  replace: string;
}

export type Action =
  | { type: "edit_file"; file: string; edits: Edit[]; reason: string }
  | { type: "create_file"; file: string; content: string; reason: string }
  | { type: "install_dependency"; ecosystem: Ecosystem; packages: string[]; dev?: boolean; dir?: string; reason: string }
  | { type: "free_port"; port: number; reason: string }
  | { type: "restart"; reason: string };

export interface FixPlan {
  summary: string;
  rootCause: string;
  confidence: number;
  explanation?: string;
  actions: Action[];
  /** "model" (proposed by the LLM) or "builtin" (deterministic quick fix). */
  source: "model" | "builtin";
}

/** A validated plan plus the concrete file contents it will produce. */
export interface PreparedPlan {
  plan: FixPlan;
  files: Array<{ file: string; before: string | null; after: string }>;
}

const PKG_RE = /^(?:@[a-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*(?:\[[\w,.-]+\])?(?:(?:@|==|>=|<=|~=|!=|>|<|\^|~)[\w.*+^~<>=!-]+)?$/;
/** A Go module or package path ("github.com/google/uuid", optionally "@v1.6.0"). */
const GO_MODULE_RE = /^[a-z0-9][\w.-]*\.[a-z]{2,}(?:\/[\w.~-]+)*(?:@[\w.+~-]+)?$/;
/** A crates.io crate, optionally with a version requirement ("serde", "serde@1.0"). */
const CRATE_RE = /^[A-Za-z0-9][\w-]*(?:@[\w.^~=<>*+-]+)?$/;

/** Coerce raw model arguments into a FixPlan (shape only; see preparePlan). */
export function planFromArgs(args: Record<string, unknown>): FixPlan {
  const rawActions = Array.isArray(args.actions) ? (args.actions as Array<Record<string, unknown>>) : [];
  const actions: Action[] = rawActions.map((a) => {
    const reason = String(a.reason ?? "");
    switch (a.type) {
      case "edit_file":
        return {
          type: "edit_file",
          file: String(a.file ?? ""),
          edits: (Array.isArray(a.edits) ? (a.edits as Array<Record<string, unknown>>) : []).map((e) => ({
            find: String(e.find ?? ""),
            replace: String(e.replace ?? ""),
          })),
          reason,
        };
      case "create_file":
        return { type: "create_file", file: String(a.file ?? ""), content: String(a.content ?? ""), reason };
      case "install_dependency": {
        const ecosystem: Ecosystem = a.ecosystem === "python" || a.ecosystem === "go" || a.ecosystem === "rust" ? a.ecosystem : "node";
        return {
          type: "install_dependency",
          ecosystem,
          packages: (Array.isArray(a.packages) ? a.packages : []).map(String),
          // Go has no dev dependencies.
          dev: ecosystem !== "go" && Boolean(a.dev),
          ...(typeof a.dir === "string" && a.dir.trim() && a.dir.trim() !== "." ? { dir: a.dir.trim().replace(/\\/g, "/").replace(/\/+$/, "") } : {}),
          reason,
        };
      }
      case "free_port":
        return { type: "free_port", port: Number(a.port), reason };
      case "restart":
        return { type: "restart", reason };
      default:
        throw new PlanError(`unknown action type ${JSON.stringify(a.type)}`);
    }
  });
  const conf = Number(args.confidence);
  return {
    summary: String(args.summary ?? "").trim(),
    rootCause: String(args.root_cause ?? args.rootCause ?? "").trim(),
    confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf > 1 ? conf / 100 : conf)) : 0.5,
    explanation: args.explanation ? String(args.explanation) : undefined,
    actions,
    source: "model",
  };
}

export class PlanError extends Error {}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * Check every action against the workspace and compute resulting file
 * contents. Throws PlanError with a message the model can act on.
 */
export function preparePlan(plan: FixPlan, ws: Workspace): PreparedPlan {
  if (!plan.actions.length) throw new PlanError("the plan has no actions");
  if (plan.actions.length > 12) throw new PlanError("too many actions; propose a smaller fix");
  const files = new Map<string, { before: string | null; after: string }>();

  for (const action of plan.actions) {
    try {
      if (action.type === "edit_file") {
        const abs = ws.resolve(action.file, "write");
        const key = ws.rel(abs);
        if (!action.edits.length) throw new PlanError(`edit_file ${key}: no edits given`);
        const current = files.get(key) ?? { before: ws.readText(key), after: ws.readText(key) };
        let text = current.after;
        // Model output sometimes uses \n while the file has \r\n.
        const crlf = text.includes("\r\n");
        for (const [i, e] of action.edits.entries()) {
          const find = crlf ? e.find.replace(/\r?\n/g, "\r\n") : e.find;
          const replace = crlf ? e.replace.replace(/\r?\n/g, "\r\n") : e.replace;
          if (!find) throw new PlanError(`edit_file ${key} edit ${i + 1}: "find" is empty`);
          if (find === replace) throw new PlanError(`edit_file ${key} edit ${i + 1}: find and replace are identical`);
          const n = countOccurrences(text, find);
          if (n === 0) {
            throw new PlanError(
              `edit_file ${key} edit ${i + 1}: "find" text was not found. Copy it exactly from read_file output, without the line-number prefix, preserving indentation.`,
            );
          }
          if (n > 1) {
            throw new PlanError(`edit_file ${key} edit ${i + 1}: "find" text occurs ${n} times; include more surrounding lines so it is unique.`);
          }
          text = text.replace(find, () => replace);
        }
        files.set(key, { before: current.before, after: text });
      } else if (action.type === "create_file") {
        const abs = ws.resolve(action.file, "write");
        const key = ws.rel(abs);
        if (ws.exists(key)) throw new PlanError(`create_file ${key}: file already exists; use edit_file`);
        files.set(key, { before: null, after: action.content });
      } else if (action.type === "install_dependency") {
        if (action.packages.length > 10) throw new PlanError("install_dependency: at most 10 packages");
        const re = { node: PKG_RE, python: PKG_RE, go: GO_MODULE_RE, rust: CRATE_RE }[action.ecosystem];
        for (const p of action.packages) {
          if (!re.test(p) || p.split("/").includes("..") || /@none$/.test(p)) {
            throw new PlanError(`install_dependency: ${JSON.stringify(p)} is not a valid package name (${action.ecosystem})`);
          }
        }
        if (action.dir) {
          const abs = ws.resolve(action.dir, "read");
          if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new PlanError(`install_dependency: ${action.dir} is not a directory`);
        }
      } else if (action.type === "free_port") {
        if (!Number.isInteger(action.port) || action.port < 1 || action.port > 65535) {
          throw new PlanError(`free_port: invalid port ${action.port}`);
        }
      }
    } catch (err) {
      if (err instanceof AccessError) throw new PlanError(`${action.type}: ${err.message}`);
      throw err;
    }
  }
  return { plan, files: [...files.entries()].map(([file, v]) => ({ file, ...v })) };
}

// ── Rendering ───────────────────────────────────────────────────────────────

/** Line-level diff (LCS) of two small texts. */
export function diffLines(a: string[], b: string[]): Array<{ op: " " | "-" | "+"; line: string }> {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return [...a.map((line) => ({ op: "-" as const, line })), ...b.map((line) => ({ op: "+" as const, line }))];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: Array<{ op: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: " ", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", line: a[i++]! });
    else out.push({ op: "+", line: b[j++]! });
  }
  while (i < n) out.push({ op: "-", line: a[i++]! });
  while (j < m) out.push({ op: "+", line: b[j++]! });
  return out;
}

/** Unified-style hunks with line numbers, `context` lines around changes. */
export function renderDiff(before: string, after: string, context = 2, maxLines = 80): string[] {
  const ops = diffLines(before.split("\n"), after.split("\n"));
  const changed = ops.map((o) => o.op !== " ");
  const keep = ops.map((_, idx) => {
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) if (changed[k]) return true;
    return false;
  });
  const out: string[] = [];
  let oldNo = 1;
  let newNo = 1;
  let gap = false;
  for (let idx = 0; idx < ops.length; idx++) {
    const o = ops[idx]!;
    if (keep[idx]) {
      if (gap || out.length === 0) out.push(c.cyan(`@@ line ${o.op === "+" ? newNo : oldNo}`));
      gap = false;
      if (o.op === " ") out.push(c.gray(`  ${o.line}`));
      else if (o.op === "-") out.push(c.red(`- ${o.line}`));
      else out.push(c.green(`+ ${o.line}`));
    } else {
      gap = true;
    }
    if (o.op !== "+") oldNo++;
    if (o.op !== "-") newNo++;
  }
  if (out.length > maxLines) return [...out.slice(0, maxLines), c.gray(`… ${out.length - maxLines} more diff lines`)];
  return out;
}

export function describeAction(action: Action): string {
  switch (action.type) {
    case "edit_file":
      return `edit ${action.file}`;
    case "create_file":
      return `create ${action.file}`;
    case "install_dependency": {
      const what = action.packages.length ? action.packages.join(" ") : "declared dependencies";
      return `install ${what}${action.dev ? " (dev)" : ""}${action.dir ? ` in ${action.dir}` : ""}`;
    }
    case "free_port":
      return `stop the process listening on port ${action.port}`;
    case "restart":
      return "restart the command";
  }
}
