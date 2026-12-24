# sitemedic

**A local SRE agent for your dev loop.** Wrap your dev server or test command with SiteMedic. When something breaks, it warns you right away, works out the root cause with Gemini or Claude by reading your code, and proposes a fix. It applies the fix only after you say yes, then checks that the fix worked.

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

  Diagnosis (gemini)  confidence 96%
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

With `"provider": "auto"`, SiteMedic uses whichever provider has credentials, and Gemini when both do.

SiteMedic is a Node CLI (Node ≥ 18.17), but it wraps **any** command. Python projects work the same way: `npx sitemedic run -- pytest`.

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
| For | dev servers, `vitest --watch`, `uvicorn --reload`, `tsc --watch` | `npm test`, `pytest`, `npm run build` |
| On a breakage | handles each new incident as it appears, while the command keeps running | waits for the command to finish, then diagnoses the most fundamental failure |
| Verification | restarts if needed, then watches for the same error for 8 s (or runs `--verify <cmd>`) | re-runs the command and repeats up to `--max-attempts` (default 3) |
| After a crash | restarts on file change, or type `rs` | — |

Your keyboard input still reaches the wrapped command. SiteMedic only takes over stdin while it's asking you a question.

## What it catches

| Breakage | Detected from | Fixed by |
|---|---|---|
| Runtime errors (Node, Python) | stack traces and tracebacks; project frames are ranked above `node_modules` and `site-packages` | model: code patch |
| Test failures | Jest, Vitest, `node --test`, pytest | model: code patch (it doesn't weaken tests) |
| Type and build errors | `tsc` (both output formats), syntax errors | model: code patch |
| Missing dependency | `Cannot find module/package`, `ModuleNotFoundError` | **built-in** reinstall if the package is already declared; otherwise the model proposes an install or fixes a misspelled import |
| Port already in use | `EADDRINUSE`, `Address already in use` | **built-in**: shows which process holds the port, stops it on approval, restarts |
| Anything else that exits non-zero | exit code plus the last output | model |

Built-in fixes don't need a model. Without one, SiteMedic still warns and points at the failing location.

## Safety model

- **Nothing changes without a yes.** Every fix is shown first, as a diff and a list of actions, and the default answer is No. In a non-interactive terminal (CI), SiteMedic reports and never applies anything.
- **Investigation is read-only.** The model can only read files, search the code, list directories and look at `git diff`. It can't run commands.
- **A fixed set of actions.** A fix can edit or create files in the project, install packages (names are validated and run without a shell), stop a process on a port, or restart the command. Nothing else.
- **Sandboxed paths.** Paths outside the project and symlink escapes are refused. Secrets files (`.env*`, keys, `credentials*.json`, `.npmrc`, …) are never read, and lockfiles, `node_modules` and virtualenvs are never written. Add your own globs in `protectedPaths`.
- **Redaction.** Output and file contents are scrubbed of secret env-var values and common token formats before they're sent to the model.
- **Edits are validated before you see them.** Every tool call's arguments are checked against its schema, and each edit must match the current file exactly once. If the file changes while you're reading the plan, the fix isn't applied.
- **Undo.** Files are backed up before every write. Run `sitemedic undo` to restore the latest fix, or `sitemedic undo <id>` for a specific one. If a fix doesn't hold up when verified, SiteMedic offers to undo it on the spot.

**Privacy:** diagnosis sends the error output and the parts of your code the model chooses to read to the Gemini API or the Claude API, whichever provider is active. Set `"diagnose": "ask"` to approve each investigation first, or `"off"` to only warn.

## Commands

```text
sitemedic watch [options] [-- <command>]   wrap a long-running command
sitemedic run   [options] [-- <command>]   run once; fix and re-run until it passes
sitemedic init                             create sitemedic.config.json and gitignore .sitemedic/
sitemedic undo [incident] [--force]        restore files changed by a fix
sitemedic history                          recent incidents and their outcomes
sitemedic doctor                           check node, git, lsof, and model access

--provider auto|gemini|claude   --model <name>   --diagnose auto|ask|off   --no-diagnose
--verify <cmd>   --max-attempts <n>   --cwd <dir>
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
  "maxAttempts": 3,
  "verifyWindowMs": 8000,
  "restartOnChange": true
}
```

`model` defaults to `gemini-2.5-pro` or `claude-opus-5-6`, depending on the provider. A model named for the other provider is ignored, with a warning. `effort` (`low` through `max`) applies only to Claude. `SITEMEDIC_PROVIDER` and `SITEMEDIC_MODEL` override the file.

With Claude, SiteMedic turns on adaptive thinking and server-side refusal fallbacks. If the model declines a request on policy grounds, the API retries it on a fallback model in the same call. Requests stream, and tool calls run only when Claude stops to use a tool. Every incident is recorded in `.sitemedic/` (it gitignores itself): `history.json`, a markdown report per incident in `incidents/<id>.md` (the error, root cause, diff, verification and the investigation trace), and the backups used by undo.

## Try it

The [`examples/`](examples/) folder has two small projects with real bugs: a Node shop (a crash on startup and a failing test) and a Python cart (a failing pytest).

## Development

```bash
npm install
npm test          # vitest: detectors, sandbox, plans/undo, scripted-model ReAct loop, real-process sessions
npm run build     # → dist/
node dist/cli.js --help
```

The test suite uses a scripted fake model (`test/helpers.ts`) and a fake Claude client (`test/claude.test.ts`), so it needs no network access and no API key.

## License

Apache-2.0
