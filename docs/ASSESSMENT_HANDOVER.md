# Assessment Handover

**Project:** Roehampton Homes: AI buyer-enquiry automation platform
**Release:** v2.1.0 (Git tag `v2.1.0`), 4 December 2026
**Repository:** https://github.com/tsarik27/roehamton-homes (private)
**Nature:** an **assessment prototype**, fully functional in offline/demo mode. **Not a production deployment.**

## 1. What is included

| Item | Where |
|---|---|
| Source code (TypeScript, Node.js) | `src/` (agents, orchestrator, CRM and leads, jobs, integrations, security, privacy, API, CLI) |
| Dashboard and public pages | `public/` (dashboard, `enquire.html`, `chat.html`, `privacy.html`) |
| Database migrations and fictional demo seed | `src/db/migrations.ts`, `src/db/seed.ts` (16 DEMO listings, 2 fictional negotiators); PostgreSQL target schema in `db/postgres/` |
| Automated tests (132) and AI evaluation cases | `tests/`, `evals/` |
| Scripts | `scripts/` (demo journey, extra scenarios, evaluation, report builders) |
| Configuration template | `.env.example` (no secrets) |
| Deployment templates | `Dockerfile`, `docker-compose.yml`, `Caddyfile` |
| Documentation | `README.md`, `docs/` (installation, integration status, roadmap, architecture, agents, API, security and privacy, testing, deployment, audit, readiness), `USER_ACTION_PLAN.md` / `.pdf` |
| Reports and evidence | `reports/FINAL_PROJECT_REPORT.pdf`, `reports/test-run-output.txt`, `reports/release-checks.txt`, `reports/clean-extract-verification.txt`, `reports/eval-offline-deterministic-2026-12-04.json` |
| Screenshots | `docs/screenshots/v2/` (current), `docs/screenshots/v1-prototype/` (history) |

Excluded: `node_modules`, databases, builds, `.env` files, keys, logs and personal data. All people, addresses and listings are fictional.

## 2. What has been verified (actual runs, 4 December 2026)

| Check | Result | Evidence |
|---|---|---|
| Dependency install (`npm ci`) from a clean extract of the release archive | Success | `reports/clean-extract-verification.txt` |
| TypeScript type-check | 0 errors | `reports/release-checks.txt` |
| Automated tests | **132 passed, 0 failed** (10 files), both in the working copy and in the clean extract | `reports/test-run-output.txt` |
| Production build and start (`node dist/index.js`) | `/readyz` OK; dashboard 200; API 401 without sign-in | clean-extract log |
| Demo login | All three demo accounts work; the sign-in page lists them in demo mode only | clean-extract log; browser |
| Demo journey (`npm run demo -- --reset`) | Enquiry → questions → qualified → approval → "Option 1" → **viewing booked**; lead VIEWING_BOOKED, score 85, next action "Attend viewing…" | clean-extract log |
| Extra scenarios | Approval waiting, offer escalated, no match, email outage FAILED (retryable) | clean-extract log |
| Public enquiry | Accepted; became a HIGH_PRIORITY lead with budget extracted (browser and API) | browser; clean-extract log |
| Dashboard | 16 manager pages plus 2 admin pages load without errors; demo messages shown as **simulated** | manual browser check |
| Follow-ups | Scheduled, quiet hours respected, sent when due (automated test advancing the clock) | tests |
| AI evaluation (offline) | 18/19 cases; 97.8% field accuracy | `reports/release-checks.txt` |
| Dependency audit (production) | 0 vulnerabilities | `reports/release-checks.txt` |
| Secrets scan of the repository | No keys, tokens, private keys, personal data or local paths | release procedure |
| Release archive | Built with `git archive` from the tagged commit; forward-slash paths; extracted and verified | `submission/AI_AUTOMATION_PROJECT.zip` |

## 3. Integration status (summary)

All external providers are **implemented as adapters** and **tested only with simulated providers**. **None has been tested with a real provider account.** Every one requires credentials, permissions or partner approval: see `docs/INTEGRATION_STATUS.md`. In demo mode no message leaves the computer; outbound messages are labelled `simulated`.

## 4. Not verified / outside the assessment prototype

- Any real external provider (Anthropic live API, Microsoft 365, Google, Reapit, Alto, Twilio, Slack, Teams). No paid service was purchased or activated.
- Live AI quality and cost (no API key used).
- Docker image and compose deployment (Docker was not available on the development machine), HTTPS on a real domain, off-site backups, restore drill.
- Load and performance, penetration testing, automated browser tests, a formal accessibility audit.
- PostgreSQL (schema only), multi-agency tenancy, SSO/MFA, buyer self-service rescheduling.
- Legal review (privacy notice template, DPIA, retention, PECR) and ICO registration.

## 5. Known limitations

- Offline language understanding misses budgets written in words ("three hundred and ninety grand").
- Single-server SQLite.
- Rate limits and locks are in-memory, per process.
- The Reapit and Alto field mappings are unverified.
- In Windows shells, pass non-ASCII characters (such as "£") to `curl` from a UTF-8 file. The app handles UTF-8 correctly; the shell may not.

## 6. How to review

See `docs/INSTALLATION_GUIDE.md`: `npm ci`, `npm start`, sign in with a demo account, `npm run demo -- --reset`, `npm test`.
