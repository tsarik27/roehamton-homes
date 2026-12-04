/**
 * Structured JSON logger (one JSON object per line on stdout/stderr), suitable
 * for container log collectors. Secrets are redacted by key name.
 */
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /(secret|password|token|authorization|api[-_]?key|cookie)/i;

function redact(v: unknown, depth = 0): unknown {
  if (depth > 5 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(x, depth + 1)]));
}

export class Logger {
  constructor(private level: Level = "info", private base: Record<string, unknown> = {}, private silent = false) {}
  child(fields: Record<string, unknown>) { return new Logger(this.level, { ...this.base, ...fields }, this.silent); }
  private write(level: Level, msg: string, fields?: Record<string, unknown>) {
    if (this.silent || ORDER[level] < ORDER[this.level]) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...this.base, ...(redact(fields ?? {}) as object) });
    (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
  }
  debug(m: string, f?: Record<string, unknown>) { this.write("debug", m, f); }
  info(m: string, f?: Record<string, unknown>) { this.write("info", m, f); }
  warn(m: string, f?: Record<string, unknown>) { this.write("warn", m, f); }
  error(m: string, f?: Record<string, unknown>) { this.write("error", m, f); }
}

export const silentLogger = new Logger("error", {}, true);
