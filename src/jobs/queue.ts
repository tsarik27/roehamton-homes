import { type DB, json, newId } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";
import type { Logger } from "../shared/logger.js";

/**
 * Persistent background job queue on the application database.
 *  - Jobs survive restarts (state is in SQLite, not memory).
 *  - `dedupe_key` is UNIQUE, so scheduling the same follow-up twice is a no-op.
 *  - Claiming is an atomic UPDATE ... WHERE status='pending', so two workers
 *    can never run the same job.
 *  - Jobs left in 'running' by a crash are recovered on startup.
 *  - Transient failures are retried with exponential backoff.
 */
export type JobKind =
  | "deliver_message" | "crm_sync" | "calendar_sync" | "followup_unanswered" | "followup_post_viewing"
  | "viewing_reminder" | "property_sync" | "retention_purge" | "staff_alert" | "inbound_poll" | "integration_maintenance";

export interface Job {
  id: string; kind: JobKind; run_at: string; payload: any; status: "pending" | "running" | "done" | "failed" | "cancelled";
  attempts: number; max_attempts: number; last_error: string | null; dedupe_key: string | null; workflow_id: string | null;
  created_at: string; updated_at: string;
}
export type JobHandler = (job: Job) => Promise<void | { skipped: string }>;

const STALE_MS = 5 * 60_000;

export class JobQueue {
  private handlers = new Map<JobKind, JobHandler>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: DB, private clock: Clock, private log: Logger) {}

  register(kind: JobKind, handler: JobHandler) { this.handlers.set(kind, handler); }

  enqueue(kind: JobKind, opts: { runAt?: Date; payload?: unknown; dedupeKey?: string; workflowId?: string | null; maxAttempts?: number } = {}): { id: string; created: boolean } {
    const now = this.clock.now().toISOString();
    if (opts.dedupeKey) {
      const existing = this.db.prepare("SELECT id FROM jobs WHERE dedupe_key = ?").get(opts.dedupeKey) as { id: string } | undefined;
      if (existing) return { id: existing.id, created: false };
    }
    const id = newId("JOB");
    this.db.prepare(`INSERT INTO jobs (id,kind,run_at,payload,status,attempts,max_attempts,dedupe_key,workflow_id,created_at,updated_at)
      VALUES (?,?,?,?,'pending',0,?,?,?,?,?)`).run(id, kind, (opts.runAt ?? this.clock.now()).toISOString(), JSON.stringify(opts.payload ?? {}),
      opts.maxAttempts ?? 5, opts.dedupeKey ?? null, opts.workflowId ?? null, now, now);
    return { id, created: true };
  }

  get(id: string): Job {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as any;
    if (!r) throw new AppError("NOT_FOUND", `Job ${id} not found`);
    return { ...r, payload: json.parse(r.payload, {}) };
  }

  list(filter: { status?: string; workflowId?: string; kind?: string; limit?: number } = {}): Job[] {
    const where = ["1=1"]; const args: (string | number)[] = [];
    if (filter.status) { where.push("status = ?"); args.push(filter.status); }
    if (filter.workflowId) { where.push("workflow_id = ?"); args.push(filter.workflowId); }
    if (filter.kind) { where.push("kind = ?"); args.push(filter.kind); }
    args.push(filter.limit ?? 300);
    return (this.db.prepare(`SELECT * FROM jobs WHERE ${where.join(" AND ")} ORDER BY run_at DESC LIMIT ?`).all(...args) as any[])
      .map((r) => ({ ...r, payload: json.parse(r.payload, {}) }));
  }

  /** Cancel pending jobs (e.g. after opt-out). Returns how many were cancelled. */
  cancel(filter: { id?: string; workflowId?: string; kinds?: JobKind[] }, reason = "cancelled"): number {
    const where = ["status = 'pending'"]; const args: string[] = [];
    if (filter.id) { where.push("id = ?"); args.push(filter.id); }
    if (filter.workflowId) { where.push("workflow_id = ?"); args.push(filter.workflowId); }
    if (filter.kinds?.length) { where.push(`kind IN (${filter.kinds.map(() => "?").join(",")})`); args.push(...filter.kinds); }
    if (args.length === 0) throw new AppError("VALIDATION_ERROR", "Refusing to cancel every job without a filter");
    const r = this.db.prepare(`UPDATE jobs SET status='cancelled', last_error=?, updated_at=? WHERE ${where.join(" AND ")}`)
      .run(reason, this.clock.now().toISOString(), ...args);
    return Number(r.changes);
  }

  /** Make a pending job due now (dashboard "run now"). */
  runNow(id: string) {
    const j = this.get(id);
    if (j.status !== "pending" && j.status !== "failed") throw new AppError("INVALID_STATE", `Job is ${j.status}`);
    this.db.prepare("UPDATE jobs SET status='pending', run_at=?, updated_at=? WHERE id=?").run(this.clock.now().toISOString(), this.clock.now().toISOString(), id);
  }

  /** Re-queue jobs a crashed process left in 'running'. */
  recoverStale(): number {
    const cutoff = new Date(this.clock.now().getTime() - STALE_MS).toISOString();
    const r = this.db.prepare("UPDATE jobs SET status='pending', locked_at=NULL, updated_at=? WHERE status='running' AND (locked_at IS NULL OR locked_at < ?)")
      .run(this.clock.now().toISOString(), cutoff);
    return Number(r.changes);
  }

  private claim(id: string): boolean {
    const now = this.clock.now().toISOString();
    const r = this.db.prepare("UPDATE jobs SET status='running', locked_at=?, attempts=attempts+1, updated_at=? WHERE id=? AND status='pending'").run(now, now, id);
    return Number(r.changes) === 1;
  }

  /** Run every job that is due. Returns a summary (used by tests and the dashboard). */
  async runDue(limit = 50): Promise<{ ran: number; failed: number; retried: number; skipped: number }> {
    const summary = { ran: 0, failed: 0, retried: 0, skipped: 0 };
    if (this.running) return summary;
    this.running = true;
    try {
      // Drain in passes so jobs created by other jobs (e.g. a follow-up queuing its delivery) run in the same tick.
      const seen = new Set<string>();
      const nextBatch = () => (this.db.prepare("SELECT id FROM jobs WHERE status='pending' AND run_at <= ? ORDER BY run_at LIMIT ?")
        .all(this.clock.now().toISOString(), limit) as { id: string }[]).filter((j) => !seen.has(j.id));
      for (let due = nextBatch(); due.length && seen.size < limit; due = nextBatch()) for (const { id } of due) {
        seen.add(id);
        if (!this.claim(id)) continue;
        const job = this.get(id);
        const handler = this.handlers.get(job.kind);
        const now = () => this.clock.now().toISOString();
        if (!handler) {
          this.db.prepare("UPDATE jobs SET status='failed', last_error=?, updated_at=? WHERE id=?").run(`No handler for ${job.kind}`, now(), id);
          summary.failed++;
          continue;
        }
        try {
          const res = await handler(job);
          const note = res && "skipped" in res ? `skipped: ${res.skipped}` : null;
          this.db.prepare("UPDATE jobs SET status='done', last_error=?, locked_at=NULL, updated_at=? WHERE id=?").run(note, now(), id);
          if (note) summary.skipped++; else summary.ran++;
        } catch (err) {
          const e = err instanceof AppError ? err : new AppError("PROVIDER_ERROR", (err as Error).message);
          const retryable = (e.transient || e.code === "PROVIDER_ERROR") && job.attempts < job.max_attempts;
          if (retryable) {
            const delayMs = Math.min(60 * 60_000, 30_000 * 2 ** (job.attempts - 1));
            this.db.prepare("UPDATE jobs SET status='pending', run_at=?, last_error=?, locked_at=NULL, updated_at=? WHERE id=?")
              .run(new Date(this.clock.now().getTime() + delayMs).toISOString(), `${e.code}: ${e.message}`, now(), id);
            summary.retried++;
          } else {
            this.db.prepare("UPDATE jobs SET status='failed', last_error=?, locked_at=NULL, updated_at=? WHERE id=?").run(`${e.code}: ${e.message}`, now(), id);
            summary.failed++;
          }
          this.log.warn("job_failed", { jobId: id, kind: job.kind, attempt: job.attempts, retry: retryable, error: e.message });
        }
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  start(pollMs: number) {
    if (this.timer) return;
    const recovered = this.recoverStale();
    if (recovered) this.log.info("jobs_recovered", { recovered });
    this.timer = setInterval(() => { this.runDue().catch((e) => this.log.error("job_runner_error", { error: (e as Error).message })); }, pollMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  stats() {
    return this.db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as { status: string; n: number }[];
  }
}
