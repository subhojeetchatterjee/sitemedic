/**
 * Terminal output helpers. SiteMedic writes its own UI to stderr so the
 * wrapped command's stdout stays clean for piping.
 */

const colorEnabled = (stream: NodeJS.WriteStream): boolean =>
  Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";

let enabled = colorEnabled(process.stderr) || Boolean(process.env.FORCE_COLOR);

export function setColor(on: boolean): void {
  enabled = on;
}

const wrap = (open: number, close: number) => (s: string) =>
  enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s;

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
};

// CSI sequences, OSC sequences (e.g. hyperlinks) and lone carriage returns.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Anything SiteMedic prints goes through an Output so tests can capture it. */
export interface Output {
  write(text: string): void;
}

export const stderrOutput: Output = {
  write: (text) => {
    process.stderr.write(text);
  },
};

export class BufferOutput implements Output {
  chunks: string[] = [];
  write(text: string): void {
    this.chunks.push(text);
  }
  get text(): string {
    return stripAnsi(this.chunks.join(""));
  }
}

const TAG = () => c.magenta(c.bold("sitemedic"));

export class Reporter {
  constructor(private out: Output = stderrOutput) {}

  line(text = ""): void {
    this.out.write(`${text}\n`);
  }

  info(text: string): void {
    this.line(`${TAG()} ${text}`);
  }

  note(text: string): void {
    this.line(`  ${c.gray(text)}`);
  }

  step(text: string): void {
    this.line(`  ${c.cyan("›")} ${c.gray(text)}`);
  }

  ok(text: string): void {
    this.line(`${TAG()} ${c.green("✔")} ${text}`);
  }

  warn(text: string): void {
    this.line(`${TAG()} ${c.yellow("!")} ${text}`);
  }

  fail(text: string): void {
    this.line(`${TAG()} ${c.red("✖")} ${text}`);
  }

  /** A framed block: used for the incident alert. */
  panel(title: string, body: string[], color: (s: string) => string = c.red): void {
    this.line();
    this.line(`${color("┌")} ${TAG()} ${color(c.bold(title))}`);
    for (const b of body) this.line(`${color("│")} ${b}`);
    this.line(color("└"));
  }
}
