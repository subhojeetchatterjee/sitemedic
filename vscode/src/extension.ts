/**
 * SiteMedic for VS Code: runs `sitemedic watch|run --ide`, shows each
 * breakage in the Problems panel, opens proposed fixes in the diff editor,
 * and sends your Apply / Reject back to the CLI. The CLI does the work
 * (including backups and undo); nothing is applied without your click.
 */
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as vscode from "vscode";
import { EventStream, RESOLVED, isApplyQuestion, resolveCli, sitemedicArgs, stripAnsi, type IdeCommand, type IdeEvent } from "./protocol";

const SCHEME = "sitemedic-proposed";

class ProposedContent implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();
  private changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  set(uri: vscode.Uri, text: string): void {
    this.docs.set(uri.toString(), text);
    this.changed.fire(uri);
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? "";
  }
}

class Session {
  private child: ChildProcess | null = null;
  private plans = new Map<string, Extract<IdeEvent, { type: "plan" }>>();
  private incidentFiles = new Map<string, vscode.Uri[]>();
  private titles = new Map<string, string>();

  constructor(
    private out: vscode.OutputChannel,
    private problems: vscode.DiagnosticCollection,
    private status: vscode.StatusBarItem,
    private proposed: ProposedContent,
  ) {}

  get running(): boolean {
    return this.child !== null;
  }

  start(folder: vscode.WorkspaceFolder, mode: "watch" | "run", command: string): void {
    const cfg = vscode.workspace.getConfiguration("sitemedic", folder.uri);
    const settings = { cliPath: cfg.get<string>("cliPath"), nodePath: cfg.get<string>("nodePath"), provider: cfg.get<string>("provider") };
    const root = folder.uri.fsPath;
    const cli = resolveCli(root, settings, fs.existsSync);
    const argv = [...cli.argv, ...sitemedicArgs(mode, command, settings)];
    this.out.appendLine(`$ ${argv.join(" ")}`);
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: root,
      shell: cli.shell,
      // fd 3 carries SiteMedic's events; stdin carries our answers.
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0" },
    });
    this.child = child;
    const write = (d: Buffer) => this.out.append(stripAnsi(d.toString()));
    child.stdout?.on("data", write);
    child.stderr?.on("data", write);
    const events = new EventStream((e) => void this.onEvent(e));
    (child.stdio[3] as NodeJS.ReadableStream | null)?.on("data", (d: Buffer) => events.push(d));
    child.on("error", (err) => {
      void vscode.window.showErrorMessage(`SiteMedic could not start: ${err.message}. Install it (npm i -D sitemedic) or set sitemedic.cliPath.`);
    });
    child.on("close", (code) => {
      if (this.child === child) this.child = null;
      this.out.appendLine(`[sitemedic exited with code ${code}]`);
      this.setStatus("$(debug-stop) SiteMedic: stopped", "Click to show output");
    });
    this.setStatus(`$(pulse) SiteMedic: ${mode === "watch" ? "watching" : "running"}`, command || "(default command)");
  }

  send(cmd: IdeCommand): void {
    this.child?.stdin?.write(`${JSON.stringify(cmd)}\n`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.send({ type: "stop" });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 4000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private setStatus(text: string, tooltip: string): void {
    this.status.text = text;
    this.status.tooltip = tooltip;
    this.status.show();
  }

  private async onEvent(e: IdeEvent): Promise<void> {
    switch (e.type) {
      case "hello":
        if (!e.model) this.out.appendLine("SiteMedic has no model configured: it will warn and apply built-in fixes only. Run `sitemedic doctor` to set one up.");
        return;
      case "incident": {
        this.titles.set(e.id, e.title);
        const byFile = new Map<string, vscode.Diagnostic[]>();
        e.locations.slice(0, 8).forEach((loc, i) => {
          const line = Math.max(0, loc.line - 1);
          const col = Math.max(0, (loc.column ?? 1) - 1);
          const d = new vscode.Diagnostic(new vscode.Range(line, col, line, Number.MAX_SAFE_INTEGER), i === 0 ? `${e.title}: ${e.message}` : `related to: ${e.title}`, i === 0 ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Information);
          d.source = "SiteMedic";
          d.code = e.id;
          byFile.set(loc.file, [...(byFile.get(loc.file) ?? []), d]);
        });
        const uris: vscode.Uri[] = [];
        for (const [file, diags] of byFile) {
          const uri = vscode.Uri.file(file);
          uris.push(uri);
          this.problems.set(uri, [...(this.problems.get(uri) ?? []).filter((d) => d.code !== e.id), ...diags]);
        }
        this.incidentFiles.set(e.id, uris);
        this.setStatus(`$(warning) SiteMedic: ${e.title}`, e.message);
        return;
      }
      case "step":
        this.status.tooltip = e.text;
        return;
      case "plan":
        this.plans.set(e.id, e);
        return;
      case "question":
        return this.answer(e);
      case "status":
        if (RESOLVED.has(e.status)) this.clear(e.id);
        if (e.status === "verified") void vscode.window.showInformationMessage(`SiteMedic: fixed and verified — ${e.summary ?? this.titles.get(e.id) ?? ""}`);
        if (e.status === "still_failing") void vscode.window.showWarningMessage(`SiteMedic: the fix did not resolve "${this.titles.get(e.id) ?? e.id}".`);
        this.setStatus(this.child ? "$(pulse) SiteMedic: watching" : "$(debug-stop) SiteMedic: stopped", `last: ${e.status}`);
        return;
      case "exit":
        return;
    }
  }

  private clear(id: string): void {
    for (const uri of this.incidentFiles.get(id) ?? []) {
      const rest = (this.problems.get(uri) ?? []).filter((d) => d.code !== id);
      this.problems.set(uri, rest);
    }
    this.incidentFiles.delete(id);
  }

  private async answer(q: Extract<IdeEvent, { type: "question" }>): Promise<void> {
    const plan = q.id ? this.plans.get(q.id) : undefined;
    let yes = false;
    if (isApplyQuestion(q.text) && plan) {
      await this.showDiff(plan);
      const pct = Math.round(plan.confidence * 100);
      const ops = plan.actions.filter((a) => a.type !== "edit_file" && a.type !== "create_file").map((a) => a.description);
      const choice = await vscode.window.showInformationMessage(
        `SiteMedic (${pct}% confident): ${plan.summary}`,
        { modal: true, detail: [`Cause: ${plan.rootCause}`, plan.explanation ?? "", ops.length ? `Also: ${ops.join("; ")}` : "", "Files are backed up; you can undo."].filter(Boolean).join("\n\n") },
        "Apply",
        "Reject",
      );
      yes = choice === "Apply";
    } else {
      // Dismissing a question is a "no": nothing changes without an explicit choice.
      const choice = await vscode.window.showWarningMessage(`SiteMedic: ${q.text}`, "Yes", "No");
      yes = choice === "Yes";
    }
    this.send({ type: "answer", qid: q.qid, yes });
  }

  private async showDiff(plan: Extract<IdeEvent, { type: "plan" }>): Promise<void> {
    for (const f of plan.files.slice(0, 3)) {
      const name = vscode.workspace.asRelativePath(f.file);
      const right = vscode.Uri.from({ scheme: SCHEME, path: f.file, query: `incident=${plan.id}` });
      this.proposed.set(right, f.after);
      let left = vscode.Uri.file(f.file);
      if (f.before === null) {
        left = vscode.Uri.from({ scheme: SCHEME, path: f.file, query: `incident=${plan.id}&side=empty` });
        this.proposed.set(left, "");
      }
      await vscode.commands.executeCommand("vscode.diff", left, right, `SiteMedic fix: ${name}`, { preview: false });
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel("SiteMedic");
  const problems = vscode.languages.createDiagnosticCollection("sitemedic");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "sitemedic.showOutput";
  const proposed = new ProposedContent();
  const session = new Session(out, problems, status, proposed);

  const pickFolder = async (): Promise<vscode.WorkspaceFolder | undefined> => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length <= 1) return folders[0];
    return vscode.window.showWorkspaceFolderPick({ placeHolder: "Project to run SiteMedic in" });
  };

  const start = (mode: "watch" | "run") => async () => {
    const folder = await pickFolder();
    if (!folder) return void vscode.window.showWarningMessage("SiteMedic: open a folder first.");
    if (session.running) await session.stop();
    const cfg = vscode.workspace.getConfiguration("sitemedic", folder.uri);
    const configured = cfg.get<string>(mode === "watch" ? "watchCommand" : "runCommand") ?? "";
    const command = await vscode.window.showInputBox({
      prompt: mode === "watch" ? "Command to watch (empty: project default, e.g. npm run dev)" : "Command to run (empty: npm test)",
      value: configured,
    });
    if (command === undefined) return;
    out.show(true);
    session.start(folder, mode, command);
  };

  context.subscriptions.push(
    out,
    problems,
    status,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, proposed),
    vscode.commands.registerCommand("sitemedic.watch", start("watch")),
    vscode.commands.registerCommand("sitemedic.run", start("run")),
    vscode.commands.registerCommand("sitemedic.restart", () => session.send({ type: "restart" })),
    vscode.commands.registerCommand("sitemedic.stop", () => session.stop()),
    vscode.commands.registerCommand("sitemedic.showOutput", () => out.show()),
    { dispose: () => void session.stop() },
  );
}

export function deactivate(): void {
  /* the session is disposed through context.subscriptions */
}
