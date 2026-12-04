import crypto from "node:crypto";
import { createContainer } from "./app.js";
import { createServer } from "./api/server.js";
import { DEMO_ACCOUNTS, ensureDemoAccounts } from "./security/demo.js";

const app = createContainer({ dbFile: process.env.DB_FILE ?? "data/roehampton-demo.db" });
const { cfg, log, users } = app;

// Demo / assessment mode: documented demo accounts (never in production).
if (cfg.demoAccounts) {
  const created = ensureDemoAccounts(users, cfg.DEMO_PASSWORD);
  log.info("demo_accounts_ready", { accounts: DEMO_ACCOUNTS.map((a) => a.email), created });
} else if (users.count() === 0) {
  if (cfg.ADMIN_EMAIL && cfg.ADMIN_PASSWORD) {
    users.create({ email: cfg.ADMIN_EMAIL, name: "Administrator", role: "admin", password: cfg.ADMIN_PASSWORD });
    log.info("admin_user_created_from_env", { email: cfg.ADMIN_EMAIL });
  } else if (!cfg.isProduction) {
    const password = crypto.randomBytes(9).toString("base64url") + "7a";
    users.create({ email: "admin@roehampton-homes.test", name: "Local admin", role: "admin", password });
    console.log(`
First run: local admin admin@roehampton-homes.test created. Password (shown once): ${password}
`);
  } else {
    log.warn("no_users", { hint: "Set ADMIN_EMAIL and ADMIN_PASSWORD, or run: npm run create-user" });
  }
}

const server = createServer(app).listen(cfg.PORT, () => {
  app.start();
  log.info("server_started", { url: cfg.PUBLIC_BASE_URL, port: cfg.PORT, environment: cfg.NODE_ENV, aiMode: app.runner.mode, devTools: cfg.devTools });
  if (app.runner.mode === "offline-deterministic") log.warn("ai_offline", { message: app.aiStatus.notes });
});

function shutdown(signal: string) {
  log.info("shutting_down", { signal });
  app.stop();
  server.close(() => { app.db.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
