/**
 * Scrubs secrets from anything sent to the model (logs, file contents, diffs).
 * Best effort: SiteMedic also refuses to read files that usually hold secrets
 * (see DEFAULT_PRIVATE in config.ts).
 */

const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|DSN|COOKIE|SESSION)/i;

const PATTERNS: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-api-key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, "[REDACTED:github-token]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:api-key]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED:jwt]"],
  // scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{3,})(@)/gi, (_m, a, _p, b) => `${a}[REDACTED]${b}`],
  // api_key = "...", "password": "...", SECRET_TOKEN=...
  [
    /((?:api[_-]?key|secret|token|password|passwd|pwd|auth[_-]?token|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
    (_m, a) => `${a}[REDACTED]`,
  ],
];

export class Redactor {
  private envValues: Array<[string, string]>;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.envValues = Object.entries(env)
      .filter(([name, value]) => value && value.length >= 8 && SECRET_ENV_NAME.test(name))
      .map(([name, value]) => [name, value as string] as [string, string])
      // Longest first so a value containing another value is replaced whole.
      .sort((a, b) => b[1].length - a[1].length);
  }

  redact(text: string): string {
    let out = text;
    for (const [name, value] of this.envValues) {
      if (out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
    }
    for (const [re, rep] of PATTERNS) {
      out = out.replace(re, rep as never);
    }
    return out;
  }
}
