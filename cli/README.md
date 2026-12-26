# sitemedic

**A local SRE agent for your dev loop.** Wrap your dev server or test command with SiteMedic. When something breaks, it warns you right away, works out the root cause with Gemini, Claude or a local model by reading your code, and proposes a fix. It applies the fix only after you say yes, then checks that the fix worked.

```text
$ npx sitemedic watch -- npm run dev

TypeError: Cannot read properties of undefined (reading 'port')
    at Object.<anonymous> (/app/server.js:5:26)

┌ sitemedic runtime error — TypeError
│ TypeError: Cannot read properties of undefined (reading 'port')
│ at server.js:5
└
sitemedic investigating with gemini-2.5-pro…
  › read server.js
  › read config.js
  › git changes
  3 steps · 18.2k tokens · ~$0.03

  Diagnosis (gemini-2.5-pro)  confidence 96%
  Cause: server.js reads config.sever, but config.js exports `server`.
  Fix:   Correct the typo so the port is read from config.server.

  ◆ edit server.js — fix the property name
      @@ line 3
        const { total } = require("./cart.js");

      - const port = config.sever.port;
      + const port = config.server.port;

        http
  ◆ restart the command — the server crashed on startup

Apply this fix? [y/N] y
  › patched server.js
sitemedic ✔ fix applied (undo: sitemedic undo 20261224-101500-3f2a)
sitemedic restarting npm run dev
shop listening on http://localhost:3005
sitemedic ✔ verified: restarted and ran 8s without the error
```

## Install

```bash
npm install --save-dev sitemedic     # or: pnpm add -D sitemedic / yarn add -D sitemedic
npx sitemedic init                   # optional: creates sitemedic.config.json, gitignores .sitemedic/
```

Then pick a model provider:

**Gemini**

```bash
export GEMINI_API_KEY=...            # https://aistudio.google.com/apikey
```

To use Vertex AI instead of an API key, set `GOOGLE_GENAI_USE_VERTEXAI=true` and `GOOGLE_CLOUD_PROJECT` (it uses Application Default Credentials).

**Claude**

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

With no Gemini credentials, the default `"provider": "auto"` picks Claude on its own once you're signed in or `ANTHROPIC_API_KEY` is set. To use Claude even when Gemini is also configured, set `"provider": "claude"` in `sitemedic.config.json` or pass `--provider claude`. The default model is `claude-opus-5-6`, which requires 30-day data retention. Under zero data retention, set `"model": "claude-opus-5-5"`.

**Local model (Ollama)**

```bash
ollama pull qwen2.5-coder:14b
npx sitemedic run --provider ollama -- npm test      # or "provider": "ollama" in the config
```

Nothing leaves your machine. Pick a model that supports tool calling; quality varies a lot between local models. Set `OLLAMA_HOST` if the server isn't on `127.0.0.1:11434`. Ollama is never picked automatically.

With `"provider": "auto"`, SiteMedic uses whichever of Gemini and Claude has credentials, and Gemini when both do. `npx sitemedic doctor` shows which provider and model it will use, and checks that they answer.

SiteMedic is a Node CLI (Node ≥ 20), but it wraps **any** command, and understands the output of JavaScript/TypeScript, Python, Go, Rust and Java tools: `npx sitemedic run -- pytest`, `npx sitemedic run -- go test ./...`, `npx sitemedic run -- cargo test`, `npx sitemedic run -- mvn test`.

Then add scripts:

```json
{
  "scripts": {
    "dev:medic": "sitemedic watch -- npm run dev",
    "test:medic": "sitemedic run -- npm test"
  }
}
```

## Two modes

| | `sitemedic watch -- <cmd>` | `sitemedic run -- <cmd>` |
|---|---|---|
| For | dev servers, `vitest --watch`, `uvicorn --reload`, `tsc --watch` | `npm test`, `pytest`, `go test ./...`, `cargo test`, `mvn test`, `npm run build` |
| On a breakage | handles each new incident as it appears, while the command keeps running | waits for the command to finish, then diagnoses the most fundamental failure |
| Verification | restarts if needed, then watches for the same error for 8 s (or runs `--verify <cmd>`) | re-runs the command and repeats up to `--max-attempts` (default 3) |
| After a crash | restarts on file change, or type `rs` | — |

Your keyboard input still reaches the wrapped command. SiteMedic only takes over stdin while it's asking you a question.

## What it catches

| Breakage | Detected from | Fixed by |
|---|---|---|
| Runtime errors | Node stack traces, Python tracebacks, Go panics, Rust panics, Java exceptions (the deepest `Caused by:` first); project frames are ranked above dependencies and the standard library | model: code patch |
| Test failures | Jest, Vitest, `node --test`, pytest, unittest, `go test`, `cargo test`, JUnit (Maven Surefire, Gradle) | model: code patch (it doesn't weaken tests) |
| Type and build errors | `tsc` (both output formats), mypy, syntax errors, the Go compiler, rustc, javac (also through Maven and Gradle) | model: code patch |
| Bundler errors | esbuild, Vite, webpack, Next.js | model: code patch |
| Lint errors | ESLint, ruff, `go vet`, golangci-lint, clippy | model: code patch |
| Missing dependency | `Cannot find module/package`, `ModuleNotFoundError`, Go's `no required module provides package` and `missing go.sum entry`, Rust's unlinked crates | **built-in** reinstall if the package is already declared (for Go: `go get` at the version in go.mod); otherwise the model proposes an install (`npm`/`pip`/…, `go get`, `cargo add`, or an edit to `pom.xml`/`build.gradle`) or fixes a misspelled import |
| Port already in use | `EADDRINUSE`, `Address already in use` | **built-in**: shows which process holds the port, stops it on approval, restarts |
| Anything else that exits non-zero | exit code plus the last output | model |

Built-in fixes don't need a model. Without one, SiteMedic still warns and points at the failing location.

## Safety model

- **Nothing changes without a yes.** Every fix is shown first, as a diff and a list of actions, and the default answer is No. In a non-interactive terminal (CI), SiteMedic reports and never applies anything.
- **Investigation is read-only.** The model can only read files, search the code, list directories and look at `git diff`. It can't run commands, except that with `"allowCheckRuns": true` it may re-run *your* failing command, unchanged, up to 3 times per incident.
- **A fixed set of actions.** A fix can edit or create files in the project, install packages (names are validated and run without a shell), stop a process on a port, or restart the command. Nothing else.
- **Sandboxed paths.** Paths outside the project and symlink escapes are refused. Secrets files (`.env*`, keys, `credentials*.json`, `.npmrc`, …) are never read, and lockfiles, `node_modules` and virtualenvs are never written. Add your own globs in `protectedPaths`.
- **Redaction.** Output and file contents are scrubbed of secret env-var values and common token formats before they're sent to the model.
- **Edits are validated before you see them.** Every tool call's arguments are checked against its schema, and each edit must match the current file exactly once. If the file changes while you're reading the plan, the fix isn't applied.
- **A spending cap.** Each diagnosis shows its steps, tokens and estimated cost. Once a diagnosis reaches `maxCostPerIncident` (default $1), the model is told to conclude.
- **Undo.** Files are backed up before every write. Run `sitemedic undo` to restore the latest fix, or `sitemedic undo <id>` for a specific one. If a fix doesn't hold up when verified, SiteMedic offers to undo it on the spot.

**Privacy:** diagnosis sends the error output and the parts of your code the model chooses to read to the Gemini API or the Claude API, whichever provider is active. With Ollama, nothing leaves your machine. Set `"diagnose": "ask"` to approve each investigation first, or `"off"` to only warn.

## Commands

```text
sitemedic watch [options] [-- <command>]   wrap a long-running command
sitemedic run   [options] [-- <command>]   run once; fix and re-run until it passes
sitemedic ci [--github] -- <command>       in CI: diagnose a failure and publish the fix (never applies it)
sitemedic init                             create sitemedic.config.json and gitignore .sitemedic/
sitemedic undo [incident] [--force]        restore files changed by a fix
sitemedic history                          recent incidents, outcomes and model spend
sitemedic doctor                           check node, git, lsof, and model access

--provider auto|gemini|claude|ollama   --model <name>   --diagnose auto|ask|off   --no-diagnose
--verify <cmd>   --max-attempts <n>   --cwd <dir>   --github   --out <dir>   --ide
```

With no command, `watch` uses `command` from the config, or else the `dev` or `start` script. `run` uses the `test` script.

## Configuration: `sitemedic.config.json`

```json
{
  "provider": "claude",
  "model": "claude-opus-5-6",
  "effort": "medium",
  "diagnose": "auto",
  "command": "npm run dev",
  "verifyCommand": "npm test",
  "protectedPaths": ["infra/**", "migrations/**"],
  "ignoreOutput": ["DeprecationWarning"],
  "maxSteps": 12,
  "maxCostPerIncident": 1,
  "allowCheckRuns": false,
  "maxAttempts": 3,
  "verifyWindowMs": 8000,
  "restartOnChange": true
}
```

`model` defaults to `gemini-2.5-pro`, `claude-opus-5-6` or `qwen2.5-coder:14b`, depending on the provider. A model named for a different provider is ignored, with a warning. `maxCostPerIncident` is in USD (0 means no cap). Costs are estimates from list prices; add `"prices": {"my-model": {"input": 1, "output": 4}}` (USD per million tokens) for models SiteMedic doesn't know. `effort` (`low` through `max`) applies only to Claude. `SITEMEDIC_PROVIDER` and `SITEMEDIC_MODEL` override the file.

With Claude, SiteMedic turns on adaptive thinking and server-side refusal fallbacks. If the model declines a request on policy grounds, the API retries it on a fallback model in the same call. Requests stream, and tool calls run only when Claude stops to use a tool. Every incident is recorded in `.sitemedic/` (it gitignores itself): `history.json`, a markdown report per incident in `incidents/<id>.md` (the error, root cause, diff, verification and the investigation trace), and the backups used by undo.

## Project notes and memory

Put a `SITEMEDIC.md` at the project root to tell SiteMedic things it can't infer, such as "prices are in cents", "run the API tests with `make test-api`" or "never touch `legacy/`". It's sent with every diagnosis, so commit it for your team.

SiteMedic also remembers earlier incidents in `.sitemedic/history.json`. When the same error comes back, it says so ("seen 2 times before; last: verified — renamed qty") and tells the model, which then looks for what brought the error back.

## Monorepos

Installs run in the package that owns the failing file: the nearest folder with a `package.json` or `pyproject.toml`. The package manager and virtualenv are found from that folder upwards, so a pnpm workspace with its lockfile at the root works.

## In CI: `sitemedic ci`

```bash
npx sitemedic ci --github -- npm test
```

When the command fails, SiteMedic diagnoses it and publishes the fix without changing the checkout:

- `.sitemedic/ci/report.md` holds the cause and fix, and is also added to the GitHub job summary.
- `.sitemedic/ci/fix.patch` can be applied with `git apply`.
- With `--github`, on a pull request, SiteMedic posts one review. Each edit that falls inside the PR's diff becomes a **suggestion** you can commit with one click; other edits are shown as a diff. The same failure on the same commit isn't posted twice.

The job still fails with the command's own exit code. A ready-made action is in [`action.yml`](action.yml), with an example workflow in [`examples/github-workflow.yml`](examples/github-workflow.yml). It needs `permissions: pull-requests: write` and a model key stored as a repository secret. Pin the action to a release tag such as `@cli-v0.2.0` rather than `@main`; the tag also decides which `sitemedic` version runs (set `version:` to override).

## In VS Code

The [SiteMedic extension](../vscode/) runs `sitemedic watch` or `run` for you. Breakages appear in the Problems panel at the failing line, proposed fixes open in the diff editor, and you click **Apply** or **Reject**. Other editors can use the same protocol: `--ide` sends JSON events on file descriptor 3 and reads answers on stdin (see `src/ide.ts`).

## Try it

The [`examples/`](examples/) folder has two small projects with real bugs: a Node shop (a crash on startup and a failing test) and a Python cart (a failing pytest).

## Development

```bash
npm install
npm test          # vitest: detectors, sandbox, plans/undo, scripted-model ReAct loop, real-process sessions
npm run build     # → dist/
node dist/cli.js --help
```

The test suite uses a scripted fake model (`test/helpers.ts`), a fake Claude client (`test/claude.test.ts`), and fake Ollama and GitHub servers, so it needs no network access and no API key. It runs on Linux, macOS and Windows in CI.

### Evals

`evals/cases/` holds 15 small Node, Python, Go, Rust and Java projects, each with one real bug and a reference fix. Cases whose toolchain isn't installed are skipped.

```bash
npm run eval:check                             # offline: each case fails, is detected, and passes with its fix
npm run eval -- --provider claude              # live: how many cases SiteMedic fixes, with steps, tokens and cost
npm run eval -- --provider gemini --case py-key-error --runs 3
```

A live eval approves every fix in a throwaway copy of the case. A fix that edits a test counts as a failure. Live runs call the model and cost money; the estimated cost of each case is printed as it runs. Results are saved to `evals/results/`.

## License

Apache-2.0
