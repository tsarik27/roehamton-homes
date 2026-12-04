import type { DB } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";

/**
 * Shared outbound HTTP for every provider adapter:
 *  - per-request timeout (AbortController)
 *  - retry with exponential backoff on network errors, 429 and 5xx,
 *    honouring Retry-After
 *  - every call recorded in integration_events (no bodies, no secrets)
 *  - dry-run mode: the request is recorded but never sent
 */
export interface HttpContext { db: DB; clock: Clock; dryRun: boolean; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }

export interface HttpRequest {
  provider: string; operation: string; method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; url: string;
  headers?: Record<string, string>; json?: unknown; form?: Record<string, string>; rawBody?: string;
  timeoutMs?: number; retries?: number; ref?: string;
  /** Read-only calls (health checks) still run in dry-run mode. */
  readOnly?: boolean;
}
export interface HttpResult<T = any> { status: number; data: T; headers: Headers; dryRun: boolean }

export function recordIntegrationEvent(db: DB, clock: Clock, e: { provider: string; operation: string; status: string; durationMs?: number; httpStatus?: number; error?: string; ref?: string }) {
  db.prepare("INSERT INTO integration_events (ts,provider,operation,status,duration_ms,http_status,error,ref) VALUES (?,?,?,?,?,?,?,?)")
    .run(clock.now().toISOString(), e.provider, e.operation, e.status, e.durationMs ?? null, e.httpStatus ?? null, e.error?.slice(0, 500) ?? null, e.ref ?? null);
}

export async function http<T = any>(ctx: HttpContext, req: HttpRequest): Promise<HttpResult<T>> {
  if (ctx.dryRun && !req.readOnly) {
    recordIntegrationEvent(ctx.db, ctx.clock, { provider: req.provider, operation: req.operation, status: "dry_run", ref: req.ref });
    return { status: 0, data: {} as T, headers: new Headers(), dryRun: true };
  }
  const f = ctx.fetchImpl ?? fetch;
  const sleep = ctx.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const attempts = (req.retries ?? 2) + 1;
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "roehampton-homes-platform/2.0", ...(req.headers ?? {}) };
  let body: string | undefined;
  if (req.json !== undefined) { body = JSON.stringify(req.json); headers["content-type"] = "application/json"; }
  else if (req.form) { body = new URLSearchParams(req.form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  else if (req.rawBody !== undefined) body = req.rawBody;

  let lastErr: AppError | null = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const t0 = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), req.timeoutMs ?? 15_000);
    try {
      const res = await f(req.url, { method: req.method, headers, body, signal: ac.signal });
      const text = await res.text();
      let data: any = text;
      try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON response */ }
      const ok = res.status >= 200 && res.status < 300;
      const retryable = res.status === 429 || res.status >= 500;
      recordIntegrationEvent(ctx.db, ctx.clock, {
        provider: req.provider, operation: req.operation, status: ok ? "ok" : retryable && attempt < attempts ? "retry" : "error",
        durationMs: Date.now() - t0, httpStatus: res.status, ref: req.ref,
        error: ok ? undefined : summariseError(data, res.status),
      });
      if (ok) return { status: res.status, data, headers: res.headers, dryRun: false };
      const msg = `${req.provider} ${req.operation} failed with HTTP ${res.status}: ${summariseError(data, res.status)}`;
      lastErr = new AppError(res.status === 429 ? "RATE_LIMITED" : res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : res.status >= 500 ? "PROVIDER_ERROR" : "VALIDATION_ERROR", msg, { httpStatus: res.status });
      if (!retryable || attempt === attempts) throw lastErr;
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : 500 * 2 ** (attempt - 1));
    } catch (e) {
      if (e instanceof AppError && e === lastErr) throw e;
      const aborted = (e as Error).name === "AbortError";
      lastErr = new AppError("SERVICE_UNAVAILABLE", `${req.provider} ${req.operation} ${aborted ? "timed out" : `network error: ${(e as Error).message}`}`);
      recordIntegrationEvent(ctx.db, ctx.clock, { provider: req.provider, operation: req.operation, status: attempt < attempts ? "retry" : "error", durationMs: Date.now() - t0, error: lastErr.message, ref: req.ref });
      if (attempt === attempts) throw lastErr;
      await sleep(500 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr ?? new AppError("PROVIDER_ERROR", "request failed");
}

function summariseError(data: any, status: number): string {
  if (typeof data === "string") return data.slice(0, 200) || `HTTP ${status}`;
  const m = data?.error?.message ?? data?.error_description ?? data?.message ?? data?.error ?? data?.title;
  return typeof m === "string" ? m.slice(0, 200) : `HTTP ${status}`;
}

/** OAuth2 token cache (client-credentials or refresh-token grants). */
export class TokenCache {
  private token: { value: string; expiresAt: number } | null = null;
  constructor(private fetchToken: () => Promise<{ access_token: string; expires_in?: number }>) {}
  async get(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const t = await this.fetchToken();
    if (!t?.access_token) throw new AppError("UNAUTHORIZED", "Token endpoint did not return an access_token");
    this.token = { value: t.access_token, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }
  clear() { this.token = null; }
}
