/**
 * The ReAct loop: Gemini investigates the project with read-only tools and
 * must finish by calling propose_fix (validated against the real files) or
 * cannot_fix.
 */
import type { Signal } from "./detect.js";
import { kindLabel } from "./detect.js";
import type { ChatModel, ToolCall, ToolResult, ToolSpec, Turn } from "./llm.js";
import { addUsage, emptyUsage, estimateCost, type Price, type Usage } from "./pricing.js";
import { PlanError, planFromArgs, preparePlan, type PreparedPlan } from "./plan.js";
import { spawn } from "node:child_process";
import { stripAnsi } from "./ui.js";
import type { Workspace } from "./workspace.js";

export interface Incident {
  id: string;
  signal: Signal;
  command: string;
  /** Recent output from the process (ANSI stripped). */
  outputTail: string[];
  /** Earlier fixes in this session that did not resolve the issue. */
  previousAttempts?: string[];
  /** Earlier incidents with the same fingerprint (from .sitemedic/history.json), oldest first. */
  pastIncidents?: string[];
  /** The project's SITEMEDIC.md, if any: notes the developer wrote for SiteMedic. */
  projectNotes?: string;
}

export interface TraceStep {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  error?: boolean;
}

export interface Spend {
  usage: Usage;
  /** Estimated USD, null when the model's price is unknown. */
  cost: number | null;
}

type DiagnosisBody =
  | { kind: "fix"; prepared: PreparedPlan; trace: TraceStep[] }
  | { kind: "no_fix"; summary: string; rootCause: string; suggestions: string[]; trace: TraceStep[] }
  | { kind: "error"; message: string; trace: TraceStep[] };

/** spend is set for model diagnoses (absent for built-in fixes). */
export type Diagnosis = DiagnosisBody & { spend?: Spend };

export const SYSTEM_PROMPT = `You are SiteMedic, a debugging agent that runs inside a developer's local dev loop.
A command the developer is running (a dev server, a build, or a test suite) just broke. Your job:
find the root cause by reading the project, then propose the smallest correct fix by calling
propose_fix — or call cannot_fix if you cannot find one with confidence.

How to investigate:
- Start from the reported locations and the error text. Read the code around them with read_file.
- Use git_changes early: a breakage during development is usually caused by a recent edit.
- Use search_code to find definitions, callers, config keys, or where a name is spelled differently.
- Stop investigating as soon as you understand the cause. You have a limited number of tool calls.

What a good fix looks like:
- Fix the cause, not the symptom. Prefer changing application code over tests; change a test only
  when the test itself is clearly wrong (for example, it contradicts the documented behaviour).
- Never delete, skip, or weaken tests or assertions to make them pass. Never hide errors with broad
  try/except, empty catch blocks, \`// @ts-ignore\`, \`any\` casts, \`# type: ignore\`, \`//nolint\`,
  \`#[allow(...)]\`, or \`@SuppressWarnings\`.
- Keep the diff minimal. Do not reformat, rename, or refactor unrelated code.
- edit_file edits are exact find/replace. "find" must be copied verbatim from read_file output
  WITHOUT the line-number prefix ("  12| "), with exact indentation, and must occur exactly once in
  the file — include neighbouring lines if needed. Several edits to one file apply in order.
- install_dependency only when a third-party package is genuinely not installed. If the import is
  misspelled or the package is already declared, fix the code or install declared dependencies
  (empty packages list) instead. Use the distribution name (e.g. "PyYAML" for "import yaml").
  Go: the module path (runs go get; add @version to pin one). Rust: the crate name (runs cargo add).
  Java has no install action: add the dependency to pom.xml or build.gradle(.kts) with edit_file.
  In a monorepo, set dir to the package that needs the dependency (where its package.json,
  pyproject.toml, go.mod or Cargo.toml is).
- If project notes from the developer are included, follow them.
- free_port only for "address already in use" errors.
- Add a restart action when the running process must be restarted to pick up the fix (a crashed or
  non-reloading server). Test watchers and hot-reloading dev servers usually do not need it.
- confidence is your honest probability (0-1) that the fix resolves the error.

If a previous fix attempt is mentioned, it did not resolve the error: reconsider your assumptions.
Always respond by calling tools; there is no reply other than a tool call. Finish with exactly one
propose_fix or cannot_fix call.
Write summary, root_cause and explanation in plain language for the developer, briefly.`;

const str = (description: string) => ({ type: "string", description });

export const TOOLS: ToolSpec[] = [
  {
    name: "read_file",
    description: "Read a text file from the project with line numbers. Reads at most 400 lines per call.",
    parameters: {
      type: "object",
      properties: {
        path: str("Path relative to the project root."),
        start_line: { type: "integer", description: "First line (1-based). Default 1." },
        end_line: { type: "integer", description: "Last line, inclusive." },
      },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "Search project files (respects .gitignore). Returns file:line:text matches.",
    parameters: {
      type: "object",
      properties: {
        query: str("Text to find (literal unless regex is true)."),
        regex: { type: "boolean", description: "Treat query as an extended regular expression." },
        path_glob: str("Optional glob to limit the search, e.g. 'src/**/*.ts'."),
      },
      required: ["query"],
    },
  },
  {
    name: "list_files",
    description: "List one directory of the project.",
    parameters: {
      type: "object",
      properties: { path: str("Directory relative to the project root. Default '.'.") },
    },
  },
  {
    name: "git_changes",
    description: "Recent commits, uncommitted files, and the diff against HEAD (optionally for one path).",
    parameters: {
      type: "object",
      properties: { path: str("Optional file or directory to limit the diff to.") },
    },
  },
  {
    name: "propose_fix",
    description: "Finish: propose a fix for the developer to approve. It is validated against the files before being shown.",
    parameters: {
      type: "object",
      properties: {
        summary: str("One sentence: what is broken and what the fix does."),
        root_cause: str("The underlying cause, 1-3 sentences."),
        explanation: str("Optional: why this fix is correct, any caveats."),
        confidence: { type: "number", description: "Probability 0-1 that this resolves the error." },
        actions: {
          type: "array",
          description: "Ordered actions. Usually a single edit_file.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["edit_file", "create_file", "install_dependency", "free_port", "restart"] },
              reason: str("Why this action is needed."),
              file: str("edit_file/create_file: path relative to the project root."),
              edits: {
                type: "array",
                description: "edit_file: exact find/replace pairs applied in order.",
                items: {
                  type: "object",
                  properties: { find: str("Exact existing text."), replace: str("Replacement text.") },
                  required: ["find", "replace"],
                },
              },
              content: str("create_file: full file content."),
              ecosystem: { type: "string", enum: ["node", "python", "go", "rust"], description: "install_dependency only." },
              packages: { type: "array", items: { type: "string" }, description: "install_dependency: package names; empty = install declared dependencies." },
              dev: { type: "boolean", description: "install_dependency: development dependency." },
              dir: str("install_dependency: the package directory to install in (monorepos), relative to the project root. Default '.'."),
              port: { type: "integer", description: "free_port: the port to free." },
            },
            required: ["type", "reason"],
          },
        },
      },
      required: ["summary", "root_cause", "confidence", "actions"],
    },
  },
  {
    name: "cannot_fix",
    description: "Finish without a fix: explain what you found and what the developer should check.",
    parameters: {
      type: "object",
      properties: {
        summary: str("What is going on, briefly."),
        root_cause: str("Best understanding of the cause, or 'unknown'."),
        suggestions: { type: "array", items: { type: "string" }, description: "Concrete next steps for the developer." },
      },
      required: ["summary", "root_cause"],
    },
  },
];

const FINAL_TOOLS = ["propose_fix", "cannot_fix"];

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n… (truncated)` : s;
}

/** The first user message: everything known about the breakage up front. */
export function buildIncidentMessage(incident: Incident, ws: Workspace): string {
  const { signal } = incident;
  const r = (s: string) => ws.redactor.redact(s);
  const parts: string[] = [];
  parts.push(`The command \`${incident.command}\` hit a ${kindLabel(signal.kind)} (${signal.language}).`);
  parts.push(`Title: ${signal.title}\nError: ${r(signal.message)}`);
  if (signal.locations.length) {
    parts.push(`Reported project locations (most relevant first):\n${signal.locations.slice(0, 8).map((l) => `- ${l.file}:${l.line}${l.column ? `:${l.column}` : ""}`).join("\n")}`);
  }
  if (signal.port) parts.push(`Port: ${signal.port}`);
  if (signal.module) parts.push(`Module: ${signal.module}`);
  parts.push(`Captured output:\n\`\`\`\n${clip(r(signal.excerpt.join("\n")), 8000)}\n\`\`\``);
  const tail = incident.outputTail.filter((l) => !signal.excerpt.includes(l)).slice(-40);
  if (tail.length) parts.push(`Other recent output:\n\`\`\`\n${clip(r(tail.join("\n")), 3000)}\n\`\`\``);

  const first = signal.locations[0];
  if (first) {
    try {
      const start = Math.max(1, first.line - 25);
      parts.push(`Code around ${first.file}:${first.line}:\n${ws.readFile(first.file, start, first.line + 25)}`);
    } catch {
      /* unreadable or protected: the model can still investigate */
    }
  }
  const changed = ws.changedFiles();
  if (changed.length) parts.push(`Uncommitted files: ${changed.join(", ")}`);
  if (incident.projectNotes) {
    parts.push(`Project notes from the developer (SITEMEDIC.md):\n${clip(r(incident.projectNotes), 4000)}`);
  }
  if (incident.pastIncidents?.length) {
    parts.push(`This same error happened before in this project:\n${incident.pastIncidents.map((a) => `- ${a}`).join("\n")}\nIf an earlier fix was verified, the error has come back: look for what reintroduced it.`);
  }
  if (incident.previousAttempts?.length) {
    parts.push(`Previous fix attempts that did NOT resolve the error:\n${incident.previousAttempts.map((a) => `- ${a}`).join("\n")}`);
  }
  parts.push("Investigate, then call propose_fix or cannot_fix.");
  return parts.join("\n\n");
}

export interface DiagnoseOptions {
  maxSteps: number;
  /** Enables the run_check tool. */
  check?: CheckCommand;
  /** USD; once reached the model is asked to conclude. 0 or undefined = no cap. */
  maxCost?: number;
  prices?: Record<string, Price>;
  onStep?: (step: TraceStep) => void;
}

/**
 * Check tool arguments against the tool's JSON schema (the subset TOOLS uses).
 * Needed because streamed tool inputs are not validated by the API and a
 * tolerant parser can hand back a truncated object.
 */
export function validateArgs(schema: Record<string, unknown>, value: unknown, at = "arguments"): string | null {
  const type = schema.type as string | undefined;
  if (schema.enum && !(schema.enum as unknown[]).includes(value)) {
    return `${at} must be one of ${(schema.enum as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`;
  }
  switch (type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return `${at} must be an object`;
      const obj = value as Record<string, unknown>;
      for (const key of (schema.required as string[] | undefined) ?? []) {
        if (obj[key] === undefined || obj[key] === null) return `${at}.${key} is required`;
      }
      const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
      for (const [key, sub] of Object.entries(props)) {
        if (obj[key] === undefined || obj[key] === null) continue;
        const err = validateArgs(sub, obj[key], `${at}.${key}`);
        if (err) return err;
      }
      return null;
    }
    case "array": {
      if (!Array.isArray(value)) return `${at} must be an array`;
      const items = schema.items as Record<string, unknown> | undefined;
      if (items) {
        for (const [i, v] of value.entries()) {
          const err = validateArgs(items, v, `${at}[${i}]`);
          if (err) return err;
        }
      }
      return null;
    }
    case "string":
      return typeof value === "string" ? null : `${at} must be a string`;
    case "integer":
      return Number.isInteger(value) ? null : `${at} must be an integer`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `${at} must be a number`;
    case "boolean":
      return typeof value === "boolean" ? null : `${at} must be a boolean`;
    default:
      return null;
  }
}

/** Opt-in (allowCheckRuns): re-run the developer's own failing command. Takes no arguments. */
export const RUN_CHECK_TOOL: ToolSpec = {
  name: "run_check",
  description:
    "Re-run the developer's failing command exactly as configured (no arguments, no other commands) and get its exit code and the end of its output. Use it to confirm a hypothesis, e.g. after reading code you suspect. Limited to 3 runs; each counts against your tool-call budget. It runs against the current files: your proposed fix is not applied yet.",
  parameters: { type: "object", properties: {} },
};

const RUN_CHECK_PROMPT = `
run_check is available: it re-runs the failing command on the current (unfixed) code. Use it
sparingly, only when the captured output is not enough (for example to see a full assertion
diff). It cannot run any other command and cannot test your fix.`;

const SCHEMAS = new Map([...TOOLS, RUN_CHECK_TOOL].map((t) => [t.name, t.parameters]));

/** The developer's command, for run_check. */
export interface CheckCommand {
  argv: string[];
  shell: boolean;
  timeoutMs?: number;
}

const MAX_CHECK_RUNS = 3;

export function runCheck(check: CheckCommand, ws: Workspace): Promise<string> {
  return new Promise((resolve) => {
    const [cmd, ...args] = check.shell ? [check.argv.join(" ")] : check.argv;
    const child = spawn(cmd!, args, {
      cwd: ws.root,
      shell: check.shell || process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", CI: "1", SITEMEDIC: "1" },
    });
    const chunks: string[] = [];
    let size = 0;
    const take = (d: Buffer) => {
      chunks.push(d.toString("utf8"));
      size += d.length;
      while (size > 200_000 && chunks.length > 1) size -= chunks.shift()!.length;
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, check.timeoutMs ?? 120_000);
    const done = (code: number | null) => {
      clearTimeout(timer);
      const lines = stripAnsi(chunks.join("")).split(/\r?\n/);
      const tail = lines.slice(-150).join("\n");
      const status = timedOut ? `timed out after ${Math.round((check.timeoutMs ?? 120_000) / 1000)}s` : `exit code ${code}`;
      resolve(`${status}\n${ws.redactor.redact(tail)}`);
    };
    child.on("error", (err) => {
      chunks.push(err.message);
      done(127);
    });
    child.on("close", done);
  });
}

function runTool(call: ToolCall, ws: Workspace): string {
  const a = call.args;
  switch (call.name) {
    case "read_file":
      return ws.readFile(String(a.path ?? ""), num(a.start_line), num(a.end_line));
    case "search_code":
      return ws.searchCode(String(a.query ?? ""), { regex: Boolean(a.regex), glob: a.path_glob ? String(a.path_glob) : undefined });
    case "list_files":
      return ws.listFiles(a.path ? String(a.path) : ".");
    case "git_changes":
      return ws.gitChanges(a.path ? String(a.path) : undefined);
    default:
      throw new Error(`unknown tool ${call.name}`);
  }
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return v === undefined || v === null || !Number.isFinite(n) ? undefined : n;
}

function describeCall(call: ToolCall): string {
  const a = call.args;
  switch (call.name) {
    case "read_file":
      return `read ${a.path}${a.start_line ? `:${a.start_line}-${a.end_line ?? ""}` : ""}`;
    case "search_code":
      return `search ${JSON.stringify(a.query)}${a.path_glob ? ` in ${a.path_glob}` : ""}`;
    case "list_files":
      return `list ${a.path ?? "."}`;
    case "git_changes":
      return `git changes${a.path ? ` ${a.path}` : ""}`;
    default:
      return call.name;
  }
}

export async function diagnose(
  incident: Incident,
  ws: Workspace,
  model: ChatModel,
  opts: DiagnoseOptions,
): Promise<Diagnosis> {
  let usage = emptyUsage();
  const spend = (): Spend => ({ usage, cost: model.local ? 0 : estimateCost(model.name, usage, opts.prices) });
  const result = await investigate(incident, ws, model, opts, (u) => {
    usage = addUsage(usage, u);
    return spend().cost;
  });
  return { ...result, spend: spend() };
}

async function investigate(
  incident: Incident,
  ws: Workspace,
  model: ChatModel,
  opts: DiagnoseOptions,
  /** Adds a turn's usage; returns the running cost. */
  track: (u: Usage | undefined) => number | null,
): Promise<DiagnosisBody> {
  const trace: TraceStep[] = [];
  const record = (step: TraceStep) => {
    trace.push(step);
    opts.onStep?.(step);
  };
  // The tool list is fixed for the whole session (Claude's history check depends on it).
  const session = opts.check ? model.session(SYSTEM_PROMPT + RUN_CHECK_PROMPT, [...TOOLS, RUN_CHECK_TOOL]) : model.session(SYSTEM_PROMPT, TOOLS);
  let checkRuns = 0;
  let budget = opts.maxSteps; // investigation tool calls left
  let invalidPlans = 0;
  const maxRounds = opts.maxSteps + 6; // hard stop even if the model misbehaves
  let overBudget = false;
  let concludeAsks = 0;
  const send = async (p: Promise<Turn>): Promise<Turn> => {
    const t = await p;
    const cost = track(t.usage);
    if (opts.maxCost && cost !== null && cost >= opts.maxCost && !overBudget) {
      overBudget = true;
      budget = 0;
      record({ tool: "budget", args: {}, summary: `cost cap of $${opts.maxCost.toFixed(2)} reached; asking for a conclusion` });
    }
    return t;
  };

  try {
    let turn: Turn = await send(session.start(buildIncidentMessage(incident, ws)));
    for (let round = 0; round < maxRounds; round++) {
      if (!turn.calls.length) {
        // Should not happen with forced function calling; demand a conclusion.
        turn = await send(session.reply([], { onlyTools: FINAL_TOOLS }));
        if (!turn.calls.length) return { kind: "error", message: turn.text || "the model stopped without a conclusion", trace };
      }

      const results: ToolResult[] = [];
      for (const call of turn.calls) {
        const schema = SCHEMAS.get(call.name);
        const invalid = schema ? validateArgs(schema, call.args) : `unknown tool ${call.name}`;
        if (invalid) {
          if (call.name === "propose_fix" && ++invalidPlans >= 3) {
            return { kind: "error", message: `could not produce a valid fix: ${invalid}`, trace };
          }
          record({ tool: call.name, args: {}, summary: `${call.name}: invalid arguments (${invalid})`, error: true });
          results.push({
            id: call.id,
            name: call.name,
            response: { error: `Invalid arguments: ${invalid}. Received: ${JSON.stringify(call.args).slice(0, 2000)}. Call ${call.name} again with valid arguments.` },
          });
          continue;
        }
        if (call.name === "propose_fix") {
          try {
            const prepared = preparePlan(planFromArgs(call.args), ws);
            record({ tool: call.name, args: {}, summary: "proposed a fix" });
            return { kind: "fix", prepared, trace };
          } catch (err) {
            if (!(err instanceof PlanError)) throw err;
            invalidPlans++;
            record({ tool: call.name, args: {}, summary: `fix rejected by validation: ${err.message}`, error: true });
            if (invalidPlans >= 3) return { kind: "error", message: `could not produce a valid fix: ${err.message}`, trace };
            results.push({
              id: call.id,
              name: call.name,
              response: { error: `Invalid fix, not shown to the developer: ${err.message} Correct it and call propose_fix again.` },
            });
          }
          continue;
        }
        if (call.name === "cannot_fix") {
          const a = call.args;
          record({ tool: call.name, args: {}, summary: "no confident fix" });
          return {
            kind: "no_fix",
            summary: String(a.summary ?? ""),
            rootCause: String(a.root_cause ?? ""),
            suggestions: Array.isArray(a.suggestions) ? a.suggestions.map(String) : [],
            trace,
          };
        }
        if (budget <= 0) {
          results.push({ id: call.id, name: call.name, response: { error: "Investigation budget exhausted. Call propose_fix or cannot_fix now." } });
          continue;
        }
        if (call.name === "run_check") {
          if (!opts.check || checkRuns >= MAX_CHECK_RUNS) {
            results.push({ id: call.id, name: call.name, response: { error: opts.check ? "run_check limit reached." : "run_check is not enabled." } });
            continue;
          }
          budget--;
          checkRuns++;
          const output = await runCheck(opts.check, ws);
          record({ tool: call.name, args: {}, summary: `ran ${opts.check.argv.join(" ")} → ${output.split("\n")[0]}` });
          results.push({ id: call.id, name: call.name, response: { output } });
          continue;
        }
        budget--;
        try {
          const output = runTool(call, ws);
          record({ tool: call.name, args: call.args, summary: describeCall(call) });
          results.push({ id: call.id, name: call.name, response: { output } });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          record({ tool: call.name, args: call.args, summary: `${describeCall(call)} → ${message}`, error: true });
          results.push({ id: call.id, name: call.name, response: { error: message } });
        }
      }
      if (overBudget && opts.maxCost) {
        // Over the cap: ask for a conclusion twice at most, then stop spending.
        if (concludeAsks >= 2) {
          return { kind: "error", message: `stopped at the cost cap ($${opts.maxCost.toFixed(2)}) without a conclusion`, trace };
        }
        concludeAsks++;
      }
      turn = await send(session.reply(results, budget <= 0 ? { onlyTools: FINAL_TOOLS } : undefined));
    }
    return { kind: "error", message: "investigation did not reach a conclusion", trace };
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err), trace };
  }
}
