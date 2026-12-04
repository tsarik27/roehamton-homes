# Deployment Guide

## 1. Requirements

A Linux server with Docker and the Compose plugin; a domain with an A record pointing at the server; ports 80 and 443 open. Without Docker you need Node.js 22.13+ (developed on 24.19), a reverse proxy with HTTPS, and a process manager.

> **Status:** the production build (`npm run build`, then `node dist/index.js`) was compiled and smoke-tested locally: `/readyz` OK, the API refuses unauthenticated calls, and the CLI backup integrity check is "ok". The **Dockerfile and docker-compose.yml were not run**, because Docker was not available in the development environment. Test them on the target server first.

## 2. First deployment (Docker)

```bash
git clone <your repository> roehampton && cd roehampton    # or copy the source folder from the ZIP
cp .env.example .env && nano .env                          # NODE_ENV=production, PUBLIC_BASE_URL=https://..., secrets
nano Caddyfile                                             # replace leads.example.co.uk with your domain
docker compose up -d --build
docker compose logs -f app                                 # JSON logs; look for "server_started"
curl https://your-domain/readyz                            # {"ok":true,"schemaVersion":2,...}
```

Create the first admin: either set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` for the first start (then remove them), or run:

```bash
docker compose exec app node dist/cli.js create-user --email you@agency.co.uk --name "Your Name" --role admin
```

## 3. Without Docker

```bash
npm ci && npm run build
NODE_ENV=production node dist/index.js       # behind nginx/Caddy with HTTPS; set TRUST_PROXY=true
```

Run it under systemd or pm2 with restart-on-failure. `SIGTERM` triggers a graceful shutdown (background jobs stop, then the HTTP server, then the database).

## 4. Configuration

All settings are environment variables (`.env.example` documents every one). Business settings are edited in the dashboard (**Settings**). The app validates its configuration on start-up and refuses unsafe production settings.

## 5. Persistent storage, backups and restore

- The database is the file `DB_FILE` (Docker volume `rh-data`). Journal mode is WAL.
- Back up daily with cron on the host:
  `0 2 * * * cd /srv/roehampton && docker compose exec -T app node dist/cli.js backup`
  Backups go to `BACKUP_DIR` (volume `rh-backups`), are integrity-checked, and the newest 14 are kept. **Copy them off the server** (e.g. `rclone` to encrypted object storage).
- **Restore:**
  1. `docker compose stop app`
  2. Copy the chosen backup over `/app/data/roehampton.db` in the volume (for example with `docker run --rm -v roehampton_rh-data:/d -v $PWD:/b alpine cp /b/backup.db /d/roehampton.db`).
  3. Delete any `roehampton.db-wal` and `-shm` files.
  4. `docker compose start app`, then check `/readyz`.
- Test a restore before go-live and quarterly after that.

## 6. Upgrades and rollback

- **Upgrade:**
  1. Take a backup.
  2. `git pull` (or copy the new version).
  3. `docker compose up -d --build`.
  4. Migrations run automatically at start-up, each in its own transaction; a failed migration stops the start-up and leaves the database unchanged.
- **Rollback:**
  1. Redeploy the previous image or version.
  2. If the new version applied a migration, **restore the pre-upgrade backup**. Migrations are forward-only.
  3. Messages received in between are in the backups taken after the upgrade; reconcile them manually if needed.

## 7. Monitoring and logging

- `/healthz` (liveness) and `/readyz` (database reachable, schema version, AI mode). The Docker HEALTHCHECK uses `/readyz`. Add an external uptime monitor.
- Logs are structured JSON on stdout (`ts`, `level`, `msg` and fields; secrets redacted). Ship them to your log service.
- Dashboard **System health**: schema version, task counts, backups, secrets present. **Integrations**: provider status, health checks, recent external calls. **Follow-up tasks**: failed deliveries and syncs.
- Alert on: `/readyz` failing, failed tasks above zero, delivery failures, and the AI falling back to offline (`llm_failed_fallback` in the audit log).

## 8. HTTPS and network

- Caddy terminates TLS and renews certificates automatically. HSTS is sent in production.
- Only ports 80 and 443 are exposed; the app listens inside the Docker network.
- Webhook URLs (Microsoft Graph, Twilio) must use `PUBLIC_BASE_URL`.
- `/api/dev/*` does not exist in production and is additionally blocked in Caddy.

## 9. PostgreSQL (when you outgrow one server)

SQLite is appropriate for one office on one server. For several instances or offices:
1. Create the schema from `db/postgres/schema.sql`. It includes an exclusion constraint that prevents double-booking at database level, and `FOR UPDATE SKIP LOCKED` job claiming.
2. Replace the synchronous `node:sqlite` data access with an async driver (for example `pg`). Every store in `src/core`, `src/leads`, `src/jobs` and `src/security` takes the `db` handle in one place, so the change is mechanical but touches every query.
3. Migrate the data with a one-off export and import script.
4. Replace the in-process per-sender lock and the in-memory rate limiter with database or Redis equivalents.

**This migration has not been implemented.**

## 10. Scaling notes

A single instance handles one agency comfortably (the work is I/O-bound). Do not run two app instances against one SQLite file. The in-memory locks and rate limits are per process.
