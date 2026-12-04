# Project Progress

## v1: prototype (4 December 2026, morning)
A 5-agent enquiry-to-viewing workflow with mock systems, a dashboard and 64 tests. See `docs/screenshots/v1-prototype/`.

## v2: commercial platform (4 December 2026)

| Phase | Completed | Tests after phase |
|---|---|---|
| 1. Audit and bug fixes | Full audit (`IMPLEMENTATION_AUDIT.md`); simulator identity bug fixed in code and UI | 64/64 still passing on the new architecture |
| 2. Architecture and database | Migrations (v1 upgraded in place), job queue, settings, markets, structured logs, core system of record | Passing |
| 3. AI | Live/offline modes, usage tracking, conversation context, validated Claude phrasing, evaluation suite | Offline eval 18/19 |
| 4. Leads and CRM | Statuses, scoring, profile, CSV, report, de-duplication | Passing |
| 5. Communication integrations | Outbox; Graph, Gmail, Twilio, CRM webhook, Reapit, Alto, Slack, Teams adapters; inbound webhooks | Contract tests passing |
| 6. Calendar, property data, follow-ups | Google and Outlook free/busy and sync; feed and Reapit listings; strict matching and stretch consent; scheduled follow-ups | Passing |
| 7. Security and privacy | Auth, roles, CSRF, headers, rate limits, signatures; consents, opt-out, export, erasure, retention | Passing |
| 8. Dashboard | 18 pages, public form, chat, privacy template; negotiator management | Manual browser check; 2 UI defects found and fixed |
| 9. Testing | 132 tests in 10 files | **132/132** |
| 10. Deployment | Production build, CLI, Dockerfile, compose with Caddy, `.env.example`, PostgreSQL schema, guides, reports | Build smoke test OK; Docker not run |

## Unresolved dependencies (owner actions)
Anthropic key; Microsoft 365 or Google Workspace set-up; calendar consent; CRM partner approval (Reapit or Alto) or a webhook endpoint; an authorised property data source; Twilio account and UK bundle; domain, hosting and HTTPS; ICO registration; legal review. See `USER_ACTION_PLAN.md`.

## v2.1.0: assessment release (4 December 2026, afternoon)

| Work | Result |
|---|---|
| Final audit | Found and fixed: demo outbound messages were labelled `sent` although nothing left the machine (now `simulated`; overview separates "delivered by a provider" from "simulated"); form checkboxes lacked accessible labels; reviewers had no documented demo login |
| Demo mode | Documented demo accounts (admin, manager, negotiator; never in production); demo scripts sign in automatically; verified in the browser (sign-in, 16 manager pages, public form produced a HIGH_PRIORITY lead) |
| Tests | 132/132 passing; type-check clean; build OK; 0 production vulnerabilities; offline eval 18/19 (`reports/release-checks.txt`) |
| Packaging | ZIP built from the tagged Git commit (`git archive`, forward-slash paths), extracted to a clean folder, installed and run from there |
| Documentation | README rewritten; INSTALLATION_GUIDE, INTEGRATION_STATUS, FUTURE_PRODUCTION_ROADMAP, ASSESSMENT_HANDOVER added |
