/**
 * Unified diffs of a prepared plan: a `git apply`-able patch, and the minimal
 * changed regions used for GitHub suggestions.
 */
import { diffLines } from "./plan.js";

export interface FileChange {
  file: string;
  /** null for a new file. */
  before: string | null;
  after: string;
}

interface Text {
  lines: string[];
  /** Ends without a trailing newline (git's "\ No newline at end of file"). */
  noEol: boolean;
}

function split(text: string | null): Text {
  if (!text) return { lines: [], noEol: false };
  const noEol = !text.endsWith("\n");
  return { lines: (noEol ? text : text.slice(0, -1)).split("\n"), noEol };
}

type Op = { op: " " | "-" | "+"; line: string; oldNo: number; newNo: number };

function ops(a: string[], b: string[]): Op[] {
  let oldNo = 1;
  let newNo = 1;
  return diffLines(a, b).map((o) => {
    const r = { ...o, oldNo, newNo };
    if (o.op !== "+") oldNo++;
    if (o.op !== "-") newNo++;
    return r;
  });
}

/** Group ops into hunks with `context` unchanged lines around changes. */
function hunks(all: Op[], context: number): Op[][] {
  const ranges: Array<[number, number]> = [];
  all.forEach((o, i) => {
    if (o.op === " ") return;
    const lo = Math.max(0, i - context);
    const hi = Math.min(all.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else ranges.push([lo, hi]);
  });
  return ranges.map(([lo, hi]) => all.slice(lo, hi + 1));
}

function header(h: Op[]): string {
  const oldLines = h.filter((o) => o.op !== "+");
  const newLines = h.filter((o) => o.op !== "-");
  const oldStart = oldLines.length ? oldLines[0]!.oldNo : Math.max(0, h[0]!.oldNo - 1);
  const newStart = newLines.length ? newLines[0]!.newNo : Math.max(0, h[0]!.newNo - 1);
  return `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`;
}

/** A patch for `git apply` (paths relative to the project root). */
export function unifiedPatch(changes: FileChange[], context = 3): string {
  const out: string[] = [];
  for (const ch of changes) {
    const a = split(ch.before);
    const b = split(ch.after);
    let all = ops(a.lines, b.lines);
    if (a.noEol !== b.noEol) {
      // Only the final newline differs on an otherwise equal last line: git
      // needs that line removed and re-added to express it.
      all = all.flatMap((o) =>
        o.op === " " && o.oldNo === a.lines.length && o.newNo === b.lines.length
          ? [{ ...o, op: "-" as const }, { ...o, op: "+" as const }]
          : [o],
      );
    }
    if (!all.some((o) => o.op !== " ")) continue;
    out.push(`diff --git a/${ch.file} b/${ch.file}`);
    if (ch.before === null) out.push("new file mode 100644", "--- /dev/null");
    else out.push(`--- a/${ch.file}`);
    out.push(`+++ b/${ch.file}`);
    const lastOld = a.lines.length;
    const lastNew = b.lines.length;
    for (const h of hunks(all, context)) {
      out.push(header(h));
      for (const o of h) {
        out.push(`${o.op}${o.line}`);
        // Mark a missing final newline right after the last line of that side.
        const isLastOld = o.op !== "+" && o.oldNo === lastOld && a.noEol;
        const isLastNew = o.op !== "-" && o.newNo === lastNew && b.noEol;
        if ((o.op === "-" && isLastOld) || (o.op === "+" && isLastNew) || (o.op === " " && (isLastOld || isLastNew))) {
          out.push("\\ No newline at end of file");
        }
      }
    }
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

export interface Replacement {
  file: string;
  /** 1-based, inclusive line range in the current file. */
  start: number;
  end: number;
  /** Lines that replace start..end. */
  lines: string[];
}

/**
 * Each changed region as "replace lines start..end with these lines", the
 * shape GitHub suggestions need. Pure insertions take the line above along
 * (or below, at the top of a file) so they have a line to anchor to.
 */
export function replacements(ch: FileChange): Replacement[] {
  if (ch.before === null) return [];
  const a = split(ch.before).lines;
  const all = ops(a, split(ch.after).lines);
  const out: Replacement[] = [];
  for (const h of hunks(all, 0)) {
    const removed = h.filter((o) => o.op === "-");
    const added = h.filter((o) => o.op === "+").map((o) => o.line);
    if (removed.length) {
      out.push({ file: ch.file, start: removed[0]!.oldNo, end: removed[removed.length - 1]!.oldNo, lines: added });
    } else {
      // Insertion before old line h[0].oldNo.
      const at = h[0]!.oldNo;
      if (at > 1) out.push({ file: ch.file, start: at - 1, end: at - 1, lines: [a[at - 2]!, ...added] });
      else if (a.length) out.push({ file: ch.file, start: 1, end: 1, lines: [...added, a[0]!] });
    }
  }
  return out;
}
