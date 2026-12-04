# Implementation Audit

**Date:** 4 December 2026.
**Scope:** every source file, endpoint, agent, the orchestration, database, dashboard, simulator, mocks, tests, docs and configuration of the v1 prototype, followed by what v2 changed.
**Method:** the code was read in full, then each finding was fixed or recorded as an external dependency. Results quoted are from actual runs (`reports/test-run-output.txt`).

## 1. Audit of the v1 prototype (starting point)

| Area | Finding | Category |
|---|---|---|
| Customer simulator | "Demo 1" text hard-coded the signature **"Jordan"**. Changing the customer name left the signature, and therefore the CRM name taken from the sign-off, inconsistent. Changing the name did not change the email address, so a new name was attached to the old contact | **Broken** |
| Simulator | Changing the identity re-rendered the page, so a click on an example button was lost (found during v2 testing) | **Broken** |
| Simulator | "Resend last email" could resend a message from a previous identity | Broken (minor) |
| Authentication | None: every API, the mocks and admin functions (reset, fault injection) were open to anyone who could reach the port | **Unsafe** |
| Approvals | The approver's name was supplied by the client (`by` field), so it could be spoofed | **Unsafe** |
| Webhook | `/mock/email/inbound` accepted unsigned requests from anyone | **Unsafe** |
| Dev tools | `/api/admin/reset` and fault injection existed in every environment | **Unsafe** |
| Security headers / rate limits | None | Missing |
| AI | Claude tool loop implemented but never run live (no key). No token-usage tracking. The mode label existed but there was no explicit LIVE/OFFLINE banner. No evaluation suite. Claude was not used for natural phrasing | Works offline only; partly missing |
| Integrations | All external systems were in-process mocks, with no adapter for any real provider | **Mock only** |
| Email delivery | Sending was synchronous inside the workflow; a provider outage failed the business step, and there was no delivery status | Partially implemented |
| Leads | Stages `new … closed` only. No score, no explanation, no next action, follow-up date, assigned manager, preferred contact, consent, CSV export or report | **Missing** |
| Duplicate leads | Not prevented if a contact's previous workflow was closed and a new one opened while an old lead stayed open | Partially implemented |
| Matching | Showed homes up to 5% **above budget by default** (labelled), contrary to the strict-budget requirement | Behaviour change needed |
| Data provenance | Properties had only `is_demo`; no source or verification status, and no real inventory adapter | Missing |
| Follow-ups | Post-viewing follow-up only by a manual button. No scheduler, no unanswered-enquiry reminders, no quiet hours | **Missing** |
| Opt-out | "Unsubscribe" intent closed the workflow, but nothing prevented later messages; there was no unsubscribe link and no consent records | Partially implemented |
| Channels | Email only (website form as a flag). No web chat, SMS or voice | Missing |
| Privacy | No data export, erasure or retention | Missing |
| Database | A single `CREATE TABLE IF NOT EXISTS` script; no migrations; no job, user, session, consent or usage tables | Missing |
| Operations | No production build, Docker, health/readiness endpoints, structured logs, backups or deployment guide | Missing |
| Dashboard | 6 pages; no leads, lead detail, follow-up tasks, integrations, health, settings, users or login | Partial |
| Hard-coded identities | `scripts/run-demo.ts` uses a fictional Jordan Ellis; this is legitimate for a demo script, but it also appeared in the general UI preset | Fixed in the UI |
| Tests | 64 passing; none for security, leads, jobs or integrations | Partial |

## 2. What v2 implemented (by phase)

| Phase | Implemented | Verified by |
|---|---|---|
| 1. Audit and bug fixes | Simulator templates are built from the selected identity (`public/presets.js`). Email is derived from the name. Only the mailbox panel refreshes. Resend is cleared when the identity changes. Auto-refresh never wipes forms | `tests/simulator-identity.test.ts` (3); manual check in the browser: "Nadia Silva" → signature "Nadia", reply "Dear Nadia Silva (fictional)" |
| 2. Architecture and database | Numbered migrations with in-place upgrade of v1 data (`src/db/migrations.ts`). Transactions (`tx`). WAL. Persistent job queue with deduplication, retries, crash recovery and cancellation. Settings store. Market configuration (Roehampton first). Structured JSON logs | `channels-privacy` (migration test), `leads-jobs` (queue tests) |
| 3. AI | Live/offline modes with an explicit banner. Token usage per agent and workflow. Timeouts and retries (SDK). Conversation context for Qualification. Claude-phrased question emails with strict validation and template fallback. Evaluation suite (19 cases, same harness for both modes) | `complete-scenario` (fallback, usage, composer validation, offline label, eval baseline) |
| 4. Leads and CRM | 11 statuses derived by rules. Deterministic explainable score. Next action, follow-up date, assigned manager and negotiator. One open lead per contact (unique index). Phone de-duplication. Full profile. CSV export (formula-injection safe). Printable HTML report | `leads-jobs` (8 lead tests), `complete-scenario` |
| 5. Communication integrations | Outbox delivery. Microsoft Graph mail (send, inbound change notifications, daily subscription renewal). Gmail (send, inbound polling). Twilio SMS, inbound SMS and voice with signature validation. Slack, Teams and email staff alerts. Generic signed CRM webhook. Reapit and Alto adapters. Dry-run test mode. Integration events log. Health checks | `integrations` (15 contract tests against fake provider servers), `channels-privacy` (Twilio webhooks) |
| 6. Calendar, property data, follow-ups | Google and Outlook free/busy check before booking, and event creation afterwards (calendar_sync). Agency JSON feed and Reapit property sync, with provenance and withdrawal of vanished listings. Strict budget, with stretch options only after the buyer agrees. Reminders, viewing reminders and post-viewing follow-ups on a schedule with quiet hours | `integrations`, `leads-jobs` |
| 7. Security and privacy | scrypt passwords, database sessions (HttpOnly, SameSite=Strict, 12 h), 4 roles, lockout, rate limits, CSRF header, CSP and security headers, HMAC webhooks with replay window, Twilio signatures, Graph clientState, dev tools disabled in production, production config validation. Consents, opt-out (link and STOP), subject access export, erasure with suppression, retention purge | `security` (16), `channels-privacy` (privacy and unsubscribe) |
| 8. Dashboard | 18 pages: overview, leads, high priority, lead detail, approvals, journeys, conversations, follow-ups, properties, matching, calendar, CRM, activity, integrations, system health, settings, users and negotiators, simulator, dev tools. Public enquiry form, web chat and a privacy notice template | Browser check (all 18 pages load with no console errors); screenshots in `docs/screenshots/v2` |
| 9. Testing | 132 automated tests in 10 files, all passing; offline AI evaluation 18/19 | `reports/test-run-output.txt`, `reports/eval-offline-deterministic-2026-12-04.json` |
| 10. Deployment | Production build (`npm run build`, compiled output smoke-tested). CLI for create-user, backup and migrate. Dockerfile, docker-compose with Caddy HTTPS, `.env.example`, PostgreSQL target schema, deployment and rollback guide | Build smoke test (`/readyz` OK, `/api` 401 without sign-in); backup integrity check "ok". **Docker not tested (not installed)** |

## 3. Status of every capability

Legend: **I** = implemented · **L** = tested locally · **F** = contract-tested against a local fake of the provider API · **S** = tested with sandbox credentials · **R** = tested with the real provider · **M** = mock only · **N** = not implemented · **B** = blocked by external access or credentials

| Capability | Status | Notes |
|---|---|---|
| Buyer enquiry → CRM → qualification → matching → approval → booking → confirmation → follow-up | I, L | The full scenario is tested over HTTP |
| Lead scoring, statuses, profile, CSV, report | I, L | |
| Web chat, website form | I, L | |
| Claude agents (live) | I, F | **B**: no API key; only the scripted double and the offline mode were run |
| Offline deterministic agents | I, L | Eval 18/19 |
| Microsoft 365 email and calendar | I, F | **B**: needs a tenant, app registration and admin consent |
| Gmail and Google Calendar | I, F | **B**: needs a Google Workspace and OAuth client |
| Twilio SMS and voice | I, F | **B**: needs an account and an approved UK number |
| Generic CRM webhook | I, F | Usable as soon as you have an endpoint |
| Reapit CRM and properties | I, F | **B**: partner approval; the field mapping is **unverified** |
| Alto | I (thin) | **B**: partner programme; the endpoint and mapping are **unverified** |
| Agency JSON property feed | I, F | Needs a feed you are authorised to use |
| Slack / Teams alerts | I, F | Needs webhook URLs |
| Authentication and roles | I, L | No SSO or identity provider (future) |
| Privacy tools | I, L | Legal review required |
| PostgreSQL | **N** (schema only) | SQLite runs in production for a single server |
| Docker / HTTPS deployment | I | **Not run** (Docker unavailable here) |
| Multi-agency (tenants) | **N** | Single agency per deployment; markets are configurable |
| SSO, MFA | **N** | Recommended future work |
| Automated rescheduling and cancellation by the buyer | **N** | Replies after booking go to staff |
| WhatsApp, portal lead import (Rightmove/Zoopla lead emails) | **N** | Portal lead emails can be forwarded to the mailbox and are then handled as email |

## 4. What still prevents commercial deployment

1. Credentials and approvals for the real providers (see `USER_ACTION_PLAN.md`); no provider has been tested with a real account.
2. Real, authorised property data. The demo listings must be removed.
3. Legal review (privacy notice, DPIA, retention, AI disclosure, PECR) and ICO registration.
4. A tested production deployment: Docker on the target server, HTTPS, off-site backups and a restore test.
5. A live AI evaluation run with the key, reviewed before relying on LLM mode.
6. A penetration test or independent security review (none has been done).
