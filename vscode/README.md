# SiteMedic for VS Code

Run your dev server or tests under [SiteMedic](https://www.npmjs.com/package/sitemedic) from the editor:

- When something breaks, it shows up in the **Problems** panel at the line that failed.
- SiteMedic investigates with your model (Gemini, Claude, or a local Ollama model) and opens the proposed fix in the **diff editor**.
- You choose **Apply** or **Reject**. Nothing changes without your click. Applied fixes are backed up, and `sitemedic undo` restores them.

## Use

1. Install the CLI in your project with `npm i -D sitemedic`, or let the extension use `npx sitemedic`.
2. Set up a model once. Check it with `npx sitemedic doctor`.
3. Run **SiteMedic: Watch a command** for a dev server (for example `npm run dev`), or **SiteMedic: Run once** for tests (for example `npm test`).

Other commands: **Restart the command**, **Stop**, **Show output**. The status bar shows what SiteMedic is doing; click it to open the output.

## Settings

| Setting | |
|---|---|
| `sitemedic.watchCommand` / `sitemedic.runCommand` | default commands for the two modes |
| `sitemedic.provider` | `auto`, `gemini`, `claude` or `ollama` |
| `sitemedic.cliPath` | a specific `dist/cli.js`; by default the project's `node_modules/sitemedic`, else `npx` |
| `sitemedic.nodePath` | the Node.js used to run the CLI |

The extension talks to `sitemedic watch|run --ide`: events arrive on a pipe and your answers go back over stdin. The protocol is documented in the CLI's `src/ide.ts`.
