#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { describeClaudeError } from "./claude.js";
import { OllamaModel, ollamaHost } from "./ollama.js";
import { CONFIG_FILE, DEFAULT_CONFIG, DEFAULT_MODELS, STATE_DIR, loadConfig, type ConfigOverrides, type DiagnoseMode, type ProviderSetting } from "./config.js";
import { History } from "./history.js";
import { geminiCredentialsFromEnv } from "./llm.js";
import { formatCost, formatTokens } from "./pricing.js";
import { createModel, resolveModelName, resolveProvider } from "./providers.js";
import { restoreFromManifest } from "./remediate.js";
import { TerminalPrompter } from "./runner.js";
import { ciSession } from "./ci.js";
import { IDE_PROTOCOL, IdeChannel, IdePrompter } from "./ide.js";
import { runSession, watchSession } from "./session.js";
import { Reporter, c } from "./ui.js";
import { parseArgs } from "./args.js";
import { Workspace, detectNodeManager } from "./workspace.js";

const HELP = `${c.bold("sitemedic")} — catches what breaks while you develop, explains it, and fixes it with your OK.

${c.bold("Usage")}
  sitemedic watch [options] [-- <command>]   Wrap a dev server or test watcher; handle each breakage live
  sitemedic run   [options] [-- <command>]   Run once (tests, build); fix and re-run until it passes
  sitemedic ci    [options]  -- <command>     In CI: on failure, diagnose and publish the fix (never applies it)
  sitemedic init                             Create ${CONFIG_FILE} and ignore ${STATE_DIR}/
  sitemedic undo [incident] [--force]        Revert the files changed by a fix (default: the latest)
  sitemedic history                          List recent incidents
  sitemedic doctor                           Check setup (model access, git, tools)

${c.bold("Options")}
  --provider <name>     auto | gemini | claude | ollama   (default auto; or SITEMEDIC_PROVIDER)
  --model <name>        Model override (defaults: ${DEFAULT_MODELS.gemini}, ${DEFAULT_MODELS.claude}; or SITEMEDIC_MODEL)
  --diagnose <mode>     auto | ask | off   (--no-diagnose = off: warn only)
  --verify <command>    Command that must pass for a fix to count as verified (watch mode)
  --max-attempts <n>    Fix/re-run cycles in run mode (default ${DEFAULT_CONFIG.maxAttempts})
  --cwd <dir>           Project root (default: current directory)
  --github              ci: post the fix as suggestions on the pull request (GitHub Actions)
  --out <dir>           ci: where to write report.md and fix.patch (default ${STATE_DIR}/ci)

${c.bold("Examples")}
  sitemedic watch -- npm run dev
  sitemedic watch -- uvicorn app.main:app --reload
  sitemedic run -- npm test
  sitemedic run -- pytest -x
  sitemedic ci --github -- npm test

Diagnosis uses Gemini or Claude:
  Gemini  GEMINI_API_KEY (https://aistudio.google.com/apikey), or
          GOOGLE_GENAI_USE_VERTEXAI=true + GOOGLE_CLOUD_PROJECT for Vertex AI
  Claude  ant auth login, or ANTHROPIC_API_KEY
  Ollama  --provider ollama (local models, nothing leaves the machine; OLLAMA_HOST)
With provider auto, Gemini is used when both are configured.
SiteMedic never changes anything without asking. Fixes are backed up in ${STATE_DIR}/.`;

function version(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

function defaultCommand(root: string, mode: "watch" | "run", configured?: string): string[] | null {
  if (configured) return [configured];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    const pick = mode === "watch" ? ["dev", "start"].find((s) => scripts[s]) : scripts.test ? "test" : undefined;
    if (pick) return [detectNodeManager(root), "run", pick];
  } catch {
    /* no package.json */
  }
  return null;
}

async function main(argv: string[]): Promise<number> {
  const { command, opts, positional, rest } = parseArgs(argv);
  const reporter = new Reporter();

  if (command === "help" || command === "--help" || opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`${version()}\n`);
    return 0;
  }

  const root = path.resolve(String(opts.cwd ?? process.cwd()));
  const overrides: ConfigOverrides = {
    provider: opts.provider as ProviderSetting | undefined,
    model: opts.model as string | undefined,
    diagnose: opts["no-diagnose"] ? "off" : (opts.diagnose as DiagnoseMode | undefined),
    verifyCommand: opts.verify as string | undefined,
    maxAttempts: opts["max-attempts"] !== undefined ? Number(opts["max-attempts"]) : undefined,
  };

  switch (command) {
    case "ci": {
      const config = loadConfig(root, overrides);
      const argvCmd = rest.length ? rest : defaultCommand(root, "run", undefined);
      if (!argvCmd) {
        reporter.fail("no command given. Example: sitemedic ci --github -- npm test");
        return 2;
      }
      const shell = argvCmd.length === 1 && /\s/.test(argvCmd[0]!);
      const choice = createModel(config);
      if (choice.warning) reporter.warn(choice.warning);
      const result = await ciSession({
        argv: argvCmd,
        shell,
        ws: new Workspace(root, { protectedPaths: config.protectedPaths }),
        config,
        reporter,
        model: choice.model,
        github: Boolean(opts.github),
        outDir: opts.out as string | undefined,
      });
      return result.code;
    }

    case "watch":
    case "run": {
      const config = loadConfig(root, overrides);
      const argvCmd = rest.length ? rest : defaultCommand(root, command, config.command);
      if (!argvCmd) {
        reporter.fail(`no command given. Example: sitemedic ${command} -- ${command === "watch" ? "npm run dev" : "npm test"}`);
        return 2;
      }
      const shell = argvCmd.length === 1 && /\s/.test(argvCmd[0]!);
      const ws = new Workspace(root, { protectedPaths: config.protectedPaths });
      const choice = createModel(config);
      if (choice.warning) reporter.warn(choice.warning);
      const model = choice.model;
      let channel: IdeChannel | null = null;
      if (opts.ide) {
        channel = new IdeChannel();
        channel.emit({ type: "hello", protocol: IDE_PROTOCOL, version: version(), mode: command, command: argvCmd.join(" "), root: ws.root, model: model?.name ?? null });
      }
      const prompter = channel ? new IdePrompter(channel) : new TerminalPrompter();
      const emit = channel
        ? (e: Parameters<IdeChannel["emit"]>[0]) => {
            if (e.type === "incident") channel!.currentIncident = e.id;
            channel!.emit(e);
          }
        : undefined;
      const deps = { argv: argvCmd, shell, ws, config, reporter, prompter, model, emit };
      const done = (code: number) => {
        channel?.emit({ type: "exit", code });
        if (prompter instanceof TerminalPrompter) prompter.close();
        else process.stdin.pause();
        return code;
      };

      if (command === "run") {
        if (channel) channel.onStop = () => process.exit(130);
        return done(await runSession(deps));
      }
      const handle = watchSession(deps);
      if (channel) {
        channel.onRestart = () => prompter.target.onRestart?.();
        channel.onStop = () => void handle.stop();
      }
      let interrupts = 0;
      process.on("SIGINT", () => {
        if (++interrupts > 1) process.exit(130);
        reporter.info("stopping…");
        void handle.stop();
      });
      process.on("SIGTERM", () => void handle.stop());
      return done(await handle.done);
    }

    case "init":
      return init(root, reporter);

    case "undo": {
      const config = loadConfig(root);
      const ws = new Workspace(root, { protectedPaths: config.protectedPaths });
      const history = new History(root);
      const target = positional[0]
        ? history.get(positional[0])
        : history
            .all()
            .filter((r) => r.files?.length && r.status !== "undone")
            .pop();
      if (!target) {
        reporter.fail(positional[0] ? `no incident matching ${positional[0]}` : "nothing to undo");
        return 1;
      }
      const res = restoreFromManifest(ws, history, target.id, Boolean(opts.force));
      if (!res.ok) {
        reporter.fail(`cannot undo ${target.id}: ${res.message}${res.conflicts.length ? ` (${res.conflicts.join(", ")}); re-run with --force to overwrite` : ""}`);
        return 1;
      }
      history.update(target.id, { status: "undone" });
      reporter.ok(`undid ${target.id} (${target.title}): restored ${res.restored.join(", ")}`);
      return 0;
    }

    case "history": {
      const records = new History(root).all().slice(-20).reverse();
      if (!records.length) {
        reporter.info("no incidents yet.");
        return 0;
      }
      for (const r of records) {
        const color = r.status === "verified" ? c.green : ["still_failing", "apply_failed", "diagnosis_failed"].includes(r.status) ? c.red : c.yellow;
        process.stdout.write(`${c.gray(r.id)}  ${color(r.status.padEnd(16))} ${r.kind.padEnd(15)} ${r.title}\n`);
        const pad = " ".repeat(r.id.length + 2);
        if (r.summary) process.stdout.write(`${pad}${c.gray(r.summary)}\n`);
        if (r.model) process.stdout.write(`${pad}${c.gray(`${r.model} · ${formatTokens(r.tokens ?? 0)} tokens · ${formatCost(r.cost ?? null)}`)}\n`);
      }
      const priced = records.filter((r) => typeof r.cost === "number");
      if (priced.length) {
        const total = priced.reduce((sum, r) => sum + (r.cost as number), 0);
        process.stdout.write(c.gray(`\nestimated model spend for these ${priced.length} diagnoses: ${formatCost(total)}\n`));
      }
      process.stdout.write(c.gray(`\nreports: ${path.join(STATE_DIR, "incidents")}/<id>.md\n`));
      return 0;
    }

    case "doctor":
      return doctor(root, reporter, overrides);

    default:
      reporter.fail(`unknown command ${JSON.stringify(command)}`);
      process.stdout.write(`${HELP}\n`);
      return 2;
  }
}

function init(root: string, reporter: Reporter): number {
  const cfgPath = path.join(root, CONFIG_FILE);
  if (fs.existsSync(cfgPath)) {
    reporter.info(`${CONFIG_FILE} already exists.`);
  } else {
    const cmd = defaultCommand(root, "watch");
    const cfg = {
      provider: DEFAULT_CONFIG.provider,
      diagnose: DEFAULT_CONFIG.diagnose,
      ...(cmd ? { command: cmd.join(" ") } : {}),
      protectedPaths: [] as string[],
      ignoreOutput: [] as string[],
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    reporter.ok(`created ${CONFIG_FILE}`);
  }
  const gi = path.join(root, ".gitignore");
  const existing = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
  if (!existing.split("\n").some((l) => l.trim() === `${STATE_DIR}/` || l.trim() === STATE_DIR)) {
    fs.writeFileSync(gi, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${STATE_DIR}/\n`);
    reporter.ok(`added ${STATE_DIR}/ to .gitignore`);
  }
  if (fs.existsSync(path.join(root, "package.json"))) {
    reporter.note(`tip: add scripts like  "dev:medic": "sitemedic watch -- npm run dev",  "test:medic": "sitemedic run -- npm test"`);
  }
  if (!resolveProvider({ provider: "auto" })) {
    reporter.note("to enable diagnosis: set GEMINI_API_KEY, or run `ant auth login` (or set ANTHROPIC_API_KEY)");
  }
  return 0;
}

async function doctor(root: string, reporter: Reporter, overrides: ConfigOverrides): Promise<number> {
  let problems = 0;
  const check = (ok: boolean, good: string, bad: string, fatal = true) => {
    if (ok) reporter.ok(good);
    else {
      (fatal ? reporter.fail : reporter.warn).call(reporter, bad);
      if (fatal) problems++;
    }
  };
  const major = Number(process.versions.node.split(".")[0]);
  check(major >= 20, `node ${process.versions.node}`, `node ${process.versions.node} is too old (need >= 20)`);
  let config;
  try {
    config = loadConfig(root, overrides);
    reporter.ok(`config: ${fs.existsSync(path.join(root, CONFIG_FILE)) ? CONFIG_FILE : "defaults"} (provider ${config.provider}, diagnose ${config.diagnose})`);
  } catch (err) {
    check(false, "", (err as Error).message);
    return 1;
  }
  const git = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8" });
  check(git.status === 0, "git repository (recent changes are used as evidence)", "not a git repository: diagnosis works, but without change history", false);
  if (process.platform !== "win32") {
    check(spawnSync("lsof", ["-v"]).error === undefined, "lsof available (port conflicts)", "lsof not found: port conflicts can be reported but not fixed", false);
  }
  // Toolchains the install fixes run (only checked in projects that use them).
  for (const [marker, cmd, args, what] of [
    ["go.mod", "go", ["version"], "Go module installs"],
    ["Cargo.toml", "cargo", ["--version"], "Rust crate installs"],
  ] as const) {
    if (fs.existsSync(path.join(root, marker))) {
      check(spawnSync(cmd, [...args]).error === undefined, `${cmd} available (${what})`, `${cmd} not found: ${what} can be proposed but not run`, false);
    }
  }
  const provider = resolveProvider(config);
  if (!provider) {
    check(false, "", "no model credentials: set GEMINI_API_KEY, or run `ant auth login` (or set ANTHROPIC_API_KEY). Warnings and built-in fixes still work.", false);
    return problems ? 1 : 0;
  }
  const { name, warning } = resolveModelName(provider, config.model);
  if (warning) reporter.warn(warning);
  if (provider === "gemini") {
    const creds = geminiCredentialsFromEnv();
    if (!creds) {
      check(false, "", "provider is gemini but GEMINI_API_KEY is not set (or GOOGLE_GENAI_USE_VERTEXAI + GOOGLE_CLOUD_PROJECT)");
    } else {
      try {
        const ai = creds.apiKey
          ? new GoogleGenAI({ apiKey: creds.apiKey })
          : new GoogleGenAI({ vertexai: true, project: creds.vertex!.project, location: creds.vertex!.location });
        await ai.models.get({ model: name });
        reporter.ok(`Gemini reachable, model ${name} available (${creds.apiKey ? "API key" : "Vertex AI"})`);
      } catch (err) {
        check(false, "", `Gemini check failed for ${name}: ${(err as Error).message}`);
      }
    }
  } else if (provider === "ollama") {
    const problem = await new OllamaModel(name).check();
    check(!problem, `Ollama reachable at ${ollamaHost()}, model ${name} available`, `Ollama: ${problem}`);
  } else {
    try {
      // Free call: confirms the credentials (env or `ant auth login` profile) and the model ID.
      await new Anthropic().models.retrieve(name);
      reporter.ok(`Claude reachable, model ${name} available`);
    } catch (err) {
      check(false, "", `Claude check failed for ${name}: ${describeClaudeError(err)}`);
    }
  }
  return problems ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    new Reporter().fail(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
