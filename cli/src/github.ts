/**
 * Posts a diagnosis to a GitHub pull request as one review: each edit that
 * falls inside the PR's diff becomes a one-click suggestion; anything else is
 * shown as a diff in the review body. Nothing is committed: a person accepts
 * (or ignores) the suggestions.
 */
import fs from "node:fs";
import type { Replacement } from "./patch.js";

type Fetch = typeof fetch;

export interface PullRequestContext {
  api: string;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  token: string;
}

/** The pull request this GitHub Actions run is for, or a reason there is none. */
export function pullRequestFromEnv(env: NodeJS.ProcessEnv = process.env): PullRequestContext | string {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!token) return "GITHUB_TOKEN is not set (pass github-token, or env GITHUB_TOKEN: ${{ github.token }})";
  const [owner, repo] = (env.GITHUB_REPOSITORY ?? "").split("/");
  if (!owner || !repo) return "GITHUB_REPOSITORY is not set (not running in GitHub Actions?)";
  let event: { pull_request?: { number?: number; head?: { sha?: string } } } = {};
  try {
    if (env.GITHUB_EVENT_PATH) event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    /* unreadable event payload */
  }
  const pr = event.pull_request;
  if (!pr?.number || !pr.head?.sha) return `not a pull_request event (${env.GITHUB_EVENT_NAME ?? "unknown"}); the report is in the job summary`;
  return { api: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""), owner, repo, number: pr.number, headSha: pr.head.sha, token };
}

/** RIGHT-side line ranges a review comment may cover, one per diff hunk. */
export function commentableRanges(patch: string | undefined): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of (patch ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) out.push([start, start + count - 1]);
  }
  return out;
}

export interface ReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

export interface Review {
  body: string;
  comments: ReviewComment[];
  /** Replacements that could not be placed in the PR diff (shown in the body). */
  unplaced: Replacement[];
}

/** A fence longer than any backtick run in the content. */
function fence(lines: string[]): string {
  const longest = Math.max(2, ...lines.map((l) => Math.max(0, ...[...l.matchAll(/`+/g)].map((m) => m[0].length))));
  return "`".repeat(longest + 1);
}

export function buildReview(
  body: string,
  reps: Replacement[],
  prFiles: Map<string, Array<[number, number]>>,
  reason?: (r: Replacement) => string,
): Review {
  const comments: ReviewComment[] = [];
  const unplaced: Replacement[] = [];
  for (const r of reps) {
    const ranges = prFiles.get(r.file) ?? [];
    if (!ranges.some(([a, b]) => r.start >= a && r.end <= b)) {
      unplaced.push(r);
      continue;
    }
    const f = fence(r.lines);
    comments.push({
      path: r.file,
      line: r.end,
      side: "RIGHT",
      ...(r.start !== r.end ? { start_line: r.start, start_side: "RIGHT" as const } : {}),
      body: `${reason?.(r) ?? "SiteMedic suggests:"}\n\n${f}suggestion\n${r.lines.join("\n")}${r.lines.length ? "\n" : ""}${f}`,
    });
  }
  return { body, comments, unplaced };
}

export class GitHubClient {
  constructor(
    private ctx: PullRequestContext,
    private f: Fetch = fetch,
  ) {}

  private async call<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const res = await this.f(`${this.ctx.api}/repos/${this.ctx.owner}/${this.ctx.repo}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${this.ctx.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "sitemedic-cli",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const hint = res.status === 403 || res.status === 404 ? " (the workflow needs `permissions: pull-requests: write`; fork PRs get a read-only token)" : "";
      throw new Error(`GitHub ${method} ${pathname} → ${res.status}${hint}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  /** Commentable ranges for every file in the PR. */
  async prFiles(): Promise<Map<string, Array<[number, number]>>> {
    const map = new Map<string, Array<[number, number]>>();
    for (let page = 1; page <= 30; page++) {
      const files = await this.call<Array<{ filename: string; patch?: string }>>("GET", `/pulls/${this.ctx.number}/files?per_page=100&page=${page}`);
      for (const f of files) map.set(f.filename, commentableRanges(f.patch));
      if (files.length < 100) break;
    }
    return map;
  }

  /** Has a review with this marker already been posted (re-runs of the same failure)? */
  async hasReview(marker: string): Promise<boolean> {
    for (let page = 1; page <= 10; page++) {
      const reviews = await this.call<Array<{ body?: string }>>("GET", `/pulls/${this.ctx.number}/reviews?per_page=100&page=${page}`);
      if (reviews.some((r) => r.body?.includes(marker))) return true;
      if (reviews.length < 100) return false;
    }
    return false;
  }

  async postReview(review: Review): Promise<string> {
    const res = await this.call<{ html_url?: string }>("POST", `/pulls/${this.ctx.number}/reviews`, {
      commit_id: this.ctx.headSha,
      event: "COMMENT",
      body: review.body,
      comments: review.comments,
    });
    return res.html_url ?? `${this.ctx.owner}/${this.ctx.repo}#${this.ctx.number}`;
  }
}
