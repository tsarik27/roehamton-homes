import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { MIGRATIONS } from "./migrations.js";

/**
 * SQLite persistence (Node's built-in node:sqlite, no native build step).
 * Schema changes are applied by numbered, append-only migrations recorded in
 * `schema_migrations`, each inside a transaction. The production path to
 * PostgreSQL is described in docs/DEPLOYMENT_GUIDE.md (db/postgres/schema.sql).
 */
export type DB = DatabaseSync;

export function openDatabase(file: string): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000;");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  migrate(db);
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

export function migrate(db: DB): number[] {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  const applied = new Set((db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version));
  const ran: number[] = [];
  db.exec("PRAGMA foreign_keys = OFF;");
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (typeof m.up === "string") db.exec(m.up);
      else m.up(db);
      db.prepare("INSERT INTO schema_migrations (version,name,applied_at) VALUES (?,?,?)").run(m.version, m.name, new Date().toISOString());
      db.exec("COMMIT");
      ran.push(m.version);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${m.version} (${m.name}) failed: ${(e as Error).message}`);
    }
  }
  return ran;
}

/** Runs fn inside one transaction (BEGIN IMMEDIATE takes the write lock up front). */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Demo reset: wipes business data but keeps users, sessions, settings and migrations. */
export function resetDatabase(db: DB): void {
  const tables = [
    "audit_log", "approvals", "jobs", "workflows", "documents", "notifications", "emails", "consents", "llm_usage",
    "integration_events", "calendar_events", "negotiators", "properties", "crm_notes", "leads", "contacts",
  ];
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    tx(db, () => { for (const t of tables) db.exec(`DELETE FROM ${t}`); });
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

let counter = 0;
/** Short, sortable, collision-resistant ids, e.g. "WF-lx2k9a-0001". */
export function newId(prefix: string): string {
  counter = (counter + 1) % 10000;
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}-${String(counter).padStart(4, "0")}`;
}

export const json = {
  parse<T>(s: string | null | undefined, fallback: T): T {
    if (s == null) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  },
};
