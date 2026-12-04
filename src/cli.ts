/**
 * Operations CLI (compiled into dist/, so it works inside the production container).
 *   node dist/cli.js create-user --email jane@agency.co.uk --name "Jane Smith" --role admin
 *       password from CREATE_USER_PASSWORD, otherwise generated and printed once
 *   node dist/cli.js backup            -> consistent snapshot in BACKUP_DIR (VACUUM INTO)
 *   node dist/cli.js migrate           -> apply pending schema migrations and exit
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createContainer } from "./app.js";
import { openDatabase } from "./db/database.js";

const [cmd] = process.argv.slice(2);
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : undefined; };
const dbFile = process.env.DB_FILE ?? "data/roehampton-demo.db";

if (cmd === "create-user") {
  const email = arg("email"), name = arg("name") ?? "Administrator", role = (arg("role") ?? "admin") as any;
  if (!email) { console.error("Usage: create-user --email <email> [--name <name>] [--role admin|manager|negotiator|viewer]"); process.exit(2); }
  const app = createContainer({ dbFile, seedDemo: false, config: { JOBS_ENABLED: false } });
  const generated = !process.env.CREATE_USER_PASSWORD;
  const password = process.env.CREATE_USER_PASSWORD ?? crypto.randomBytes(12).toString("base64url") + "9z";
  try {
    const u = app.users.create({ email, name, role, password });
    console.log(`Created ${u.role} ${u.email}.${generated ? ` Password (shown once, change it after signing in): ${password}` : ""}`);
  } catch (e) { console.error((e as Error).message); process.exit(1); }
} else if (cmd === "backup") {
  if (!fs.existsSync(dbFile)) { console.error(`Database ${dbFile} not found`); process.exit(1); }
  const dir = process.env.BACKUP_DIR ?? "backups";
  fs.mkdirSync(dir, { recursive: true });
  const file = path.resolve(dir, `roehampton-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  const db = new DatabaseSync(dbFile);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  db.close();
  const check = new DatabaseSync(file);
  const ok = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  check.close();
  const keep = Number(process.env.BACKUP_KEEP ?? 14);
  const all = fs.readdirSync(dir).filter((f) => /^roehampton-.*\.db$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(dir, f));
  console.log(`Backup written to ${file} (integrity: ${ok}); keeping the newest ${keep}.`);
  if (ok !== "ok") process.exit(1);
} else if (cmd === "migrate") {
  const db = openDatabase(dbFile);
  const v = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
  db.close();
  console.log(`Schema is at version ${v.v}.`);
} else {
  console.error("Commands: create-user | backup | migrate");
  process.exit(2);
}
