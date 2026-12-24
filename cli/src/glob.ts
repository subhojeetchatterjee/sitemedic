/**
 * Minimal gitignore-style glob matching (no dependency):
 *   *    any run of characters except "/"
 *   **   any run of characters including "/"
 *   ?    a single character except "/"
 * A pattern without "/" matches the basename at any depth (like .gitignore).
 * A pattern ending in "/**" also matches the directory itself.
 */

const cache = new Map<string, RegExp>();

function toRegex(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached) return cached;

  let g = glob.replace(/\\/g, "/");
  if (g.startsWith("./")) g = g.slice(2);
  const anchored = g.includes("/") && !g.startsWith("**/");
  if (g.startsWith("/")) g = g.slice(1);

  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === "*") {
      if (g[i + 1] === "*") {
        const slashAfter = g[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (re.endsWith("/.*")) re = `${re.slice(0, -3)}(?:/.*)?`;

  const full = anchored ? `^${re}$` : `^(?:.*/)?${re}$`;
  const compiled = new RegExp(full);
  cache.set(glob, compiled);
  return compiled;
}

export function matchesGlob(relPath: string, glob: string): boolean {
  return toRegex(glob).test(relPath.replace(/\\/g, "/"));
}

export function matchesAny(relPath: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchesGlob(relPath, g));
}
