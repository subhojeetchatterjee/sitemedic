/**
 * Runs the user's command, mirrors its output, and feeds every line to a
 * callback. On POSIX the child gets its own process group so stop/restart
 * also kills grandchildren (e.g. the server started by `npm run dev`).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { stripAnsi } from "./ui.js";

export interface ManagedProcessOptions {
  cwd: string;
  /** Called for each complete output line (ANSI stripped). */
  onLine: (line: string, stream: "stdout" | "stderr") => void;
  /** Mirror output to the terminal (default true). */
  passthrough?: boolean;
  /** Use a shell (for a single command string with pipes, &&, etc.). */
  shell?: boolean;
}

export declare interface ManagedProcess {
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null, intentional: boolean) => void): this;
  on(event: "start", listener: () => void): this;
}

export class ManagedProcess extends EventEmitter {
  private child: ChildProcess | null = null;
  private held: Array<[NodeJS.WriteStream, Buffer]> = [];
  private paused = false;
  private stopping: Promise<void> | null = null;
  /** Set when SiteMedic (or the user via Ctrl-C) stopped the child on purpose. */
  private intentional = false;
  readonly display: string;

  constructor(
    private argv: string[],
    private opts: ManagedProcessOptions,
  ) {
    super();
    this.display = argv.join(" ");
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get stdin(): NodeJS.WritableStream | null {
    return this.child?.stdin ?? null;
  }

  start(): void {
    if (this.running) return;
    this.intentional = false;
    const shell = this.opts.shell ?? process.platform === "win32";
    const [cmd, ...args] = shell ? [this.argv.join(" ")] : this.argv;
    const child = spawn(cmd!, args, {
      cwd: this.opts.cwd,
      shell,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // Output is piped through us; keep colours and unbuffered logs.
        FORCE_COLOR: process.env.FORCE_COLOR ?? (process.stdout.isTTY ? "1" : "0"),
        PY_COLORS: process.env.PY_COLORS ?? (process.stdout.isTTY ? "1" : "0"),
        PYTHONUNBUFFERED: "1",
        SITEMEDIC: "1",
      },
    });
    this.child = child;
    child.stdin?.on("error", () => {
      /* child closed stdin; ignore EPIPE */
    });
    this.pipe(child.stdout!, process.stdout, "stdout");
    this.pipe(child.stderr!, process.stderr, "stderr");
    child.on("error", (err) => {
      this.opts.onLine(`sitemedic: failed to start ${this.display}: ${err.message}`, "stderr");
      process.stderr.write(`${err.message}\n`);
    });
    child.on("close", (code, signal) => {
      if (this.child === child) this.child = null;
      // Spawn failures (ENOENT) report code -2 or null; normalise to 127.
      this.emit("exit", code ?? (signal ? null : 127), signal, this.intentional);
    });
    this.emit("start");
  }

  /** Hold child output (while SiteMedic is asking a question). */
  pauseOutput(): void {
    this.paused = true;
  }

  resumeOutput(): void {
    this.paused = false;
    for (const [stream, buf] of this.held) stream.write(buf);
    this.held = [];
  }

  async stop(timeoutMs = 4000): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child || !this.running) return;
    this.intentional = true;
    this.stopping = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.stopping = null;
        resolve();
      };
      child.once("close", done);
      this.signal(child, "SIGTERM");
      const timer = setTimeout(() => this.signal(child, "SIGKILL"), timeoutMs);
    });
    return this.stopping;
  }

  async restart(): Promise<void> {
    await this.stop();
    this.start();
  }

  /** Forward a signal (e.g. Ctrl-C) to the whole process group. */
  kill(sig: NodeJS.Signals = "SIGTERM"): void {
    this.intentional = true;
    if (this.child) this.signal(this.child, sig);
  }

  private signal(child: ChildProcess, sig: NodeJS.Signals): void {
    try {
      if (process.platform === "win32" && child.pid) {
        // No process groups or POSIX signals: end the whole tree, or the shell
        // exits and leaves the real server (and its port) behind.
        killTreeWindows(child.pid);
      } else if (child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    }
  }

  private pipe(src: NodeJS.ReadableStream, dest: NodeJS.WriteStream, name: "stdout" | "stderr"): void {
    let partial = "";
    src.on("data", (buf: Buffer) => {
      if (this.opts.passthrough !== false) {
        if (this.paused) this.held.push([dest, buf]);
        else dest.write(buf);
      }
      const text = partial + buf.toString("utf8");
      const lines = text.split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const raw of lines) {
        // Progress bars redraw with \r; keep only the final state of the line.
        const line = stripAnsi(raw.split("\r").pop() ?? raw);
        this.opts.onLine(line, name);
      }
    });
    src.on("end", () => {
      if (partial) this.opts.onLine(stripAnsi(partial), name);
      partial = "";
    });
  }
}

/** Windows: terminate a process and all its descendants. */
export function killTreeWindows(pid: number): void {
  const r = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  if (r.error) process.kill(pid);
}

// ── Prompts ─────────────────────────────────────────────────────────────────

export interface Prompter {
  readonly interactive: boolean;
  /** Ask a yes/no question. */
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
}

/**
 * Owns the terminal's stdin: lines go to the child process unless a
 * question is pending. `rs` restarts the command (nodemon convention).
 */
export class TerminalPrompter implements Prompter {
  readonly interactive: boolean;
  private pending: ((line: string) => void) | null = null;
  private buffer = "";
  target: { proc: ManagedProcess | null; onRestart?: () => void } = { proc: null };

  constructor(private write: (s: string) => void = (s) => process.stderr.write(s)) {
    this.interactive = Boolean(process.stdin.isTTY) && !process.env.CI;
    if (this.interactive) {
      process.stdin.on("data", (d: Buffer) => this.onData(d));
    }
  }

  close(): void {
    if (this.interactive) process.stdin.pause();
  }

  private onData(d: Buffer): void {
    if (this.pending) {
      this.buffer += d.toString("utf8");
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = "";
        const resolve = this.pending;
        this.pending = null;
        resolve(line);
      }
      return;
    }
    const proc = this.target.proc;
    if (d.toString("utf8").trim() === "rs" && this.target.onRestart) {
      this.target.onRestart();
      return;
    }
    if (proc?.running) proc.stdin?.write(d);
  }

  async confirm(question: string, defaultYes: boolean): Promise<boolean> {
    if (!this.interactive) return false;
    const proc = this.target.proc;
    proc?.pauseOutput();
    try {
      for (;;) {
        this.write(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `);
        const answer = (await new Promise<string>((r) => (this.pending = r))).toLowerCase();
        if (!answer) return defaultYes;
        if (["y", "yes"].includes(answer)) return true;
        if (["n", "no"].includes(answer)) return false;
      }
    } finally {
      proc?.resumeOutput();
    }
  }
}

/** For tests and non-interactive use: answers from a script. */
export class ScriptedPrompter implements Prompter {
  readonly interactive = true;
  readonly asked: string[] = [];
  constructor(private answers: boolean[]) {}
  async confirm(question: string, defaultYes: boolean): Promise<boolean> {
    this.asked.push(question);
    return this.answers.length ? this.answers.shift()! : defaultYes;
  }
}
