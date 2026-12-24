/** Argument parsing for the CLI (kept separate so it can be tested). */

export interface Parsed {
  command: string;
  opts: Record<string, string | boolean>;
  positional: string[];
  rest: string[];
}

const VALUE_OPTS = new Set(["provider", "model", "diagnose", "verify", "max-attempts", "cwd", "out"]);
const WRAPPING = new Set(["watch", "run", "ci"]);

export function parseArgs(argv: string[]): Parsed {
  const [command = "help", ...tail] = argv;
  const opts: Record<string, string | boolean> = {};
  const positional: string[] = [];
  let rest: string[] = [];
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i]!;
    if (a === "--") {
      rest = tail.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (VALUE_OPTS.has(k)) {
        const v = inline ?? tail[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
        opts[k] = v;
      } else {
        opts[k] = true;
      }
      continue;
    }
    if (a === "-h") {
      opts.help = true;
      continue;
    }
    // First bare word starts the wrapped command for watch/run.
    if (WRAPPING.has(command)) {
      rest = tail.slice(i);
      break;
    }
    positional.push(a);
  }
  return { command, opts, positional, rest };
}
