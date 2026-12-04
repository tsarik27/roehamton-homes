# Testing Report (release v2.1.0)

**Run date:** 4 December 2026 (release v2.1.0). Other release checks: `reports/release-checks.txt`. **Command:** `npm test` (Vitest 5.1.2, Node 24.19.0, Windows 11).
**Result:** **132 tests, 132 passed, 0 failed**, across 10 files, in about 12 seconds. Raw output: `reports/test-run-output.txt` (local path redacted).
**Also run:**
- `npm run typecheck`: 0 errors.
- `npm audit --omit=dev`: 0 vulnerabilities.
- `npm run eval` (offline): 18/19 cases passed, 97.8% field accuracy (`reports/eval-offline-deterministic-2026-12-04.json`).

Nothing in this report is estimated. **No test used a real external provider account.** Provider adapters were tested against local fakes of each provider's HTTP API, built from the official documentation.

## 1. Test types and files

| Type | File (tests) | What it covers |
|---|---|---|
| Unit: language understanding | `nlu.test.ts` (18) | Budget, bedrooms, type, area, timeline, funding, preferences; intents; slot choices |
| Unit / database: stores | `mocks.test.ts` (11) | CRM validation, **duplicate open leads**, property search, diary conflicts, transactions, fault injection |
| Agents | `agents.test.ts` (14) | Least privilege, validation, retries, slot finding, ranking, LLM tool loop with a scripted double (tool errors, invalid output, forbidden tool, fallback) |
| End to end (orchestrator) | `workflow.e2e.test.ts` (21) | The original 10 business scenario groups, now with strict budget and scheduled follow-up |
| Leads and jobs | `leads-jobs.test.ts` (16) | Scoring, status transitions, CSV and formula injection, report escaping, assignment audit, job deduplication, retry and backoff, crash recovery, reminders and quiet hours, viewing jobs, takeover pause, **opt-out**, closing, strict budget and stretch consent, budget correction |
| Security | `security.test.ts` (17) | Password hashing and policy, sessions, cookie flags, lockout, logout, CSRF, roles, headers, login rate limit, HMAC webhooks (valid, tampered, missing, replayed), secret not configured, unsubscribe token forgery, production config, dev tools absent, no secret leakage, negotiator management roles, **demo accounts only outside production** |
| Integrations (contract) | `integrations.test.ts` (15) | Microsoft Graph (token, sendMail, validation handshake, 503 retries then FAILED with manager alert, 429 Retry-After, dry run, not configured), Gmail, Google free/busy causing a conflict, then booking and sync, BST/GMT offsets, CRM webhook signature, **CRM outage does not block the journey**, Reapit headers and mapping, Slack and Teams payloads, property feed (import, reject, withdraw), Twilio SMS contract and signatures |
| Channels, privacy, migrations | `channels-privacy.test.ts` (11) | Website form (consent, idempotency, validation, honeypot), web chat (start, continue, recover, token hashing, human takeover visible), Twilio SMS and voice webhooks, unsubscribe link, subject access export, erasure, retention, **v1 to v2 database migration** |
| Simulator bug | `simulator-identity.test.ts` (3) | Templates use the selected identity; the email is derived from the name; the CRM, reply and signature stay consistent |
| Complete scenario and AI | `complete-scenario.test.ts` (6) | The full commercial scenario over HTTP; **AI API failure** fallback; token usage; Claude output validation; offline label; eval baseline |

## 2. Required scenarios: results

| Scenario | Where | Actual result | Status |
|---|---|---|---|
| **Complete scenario:** new buyer via the website form; AI qualifies; profile stored; properties found; manager approves; buyer chooses; viewing scheduled; calendar updated; confirmation delivered; manager sees the CRM record; follow-up scheduled and sent | `complete-scenario.test.ts` | Lead CONTACTED, then HIGH_PRIORITY with score reasons; matches all ≤ £400,000 and marked DEMO; 1 calendar event; confirmation `sent`; lead VIEWING_BOOKED with next action "Attend viewing…"; CSV contains the buyer; the follow-up job ran when its time came; journey FOLLOW_UP_SENT; lead FOLLOW_UP | PASS |
| Duplicate enquiries | `workflow.e2e`, `leads-jobs`, `channels-privacy` | Same Message-ID ignored; different case gives one contact; repeat enquiry gives one lead; form Idempotency-Key gives one lead; concurrent messages are serialised | PASS |
| Invalid emails | `workflow.e2e`, `channels-privacy` | 400 `VALIDATION_ERROR`, nothing created | PASS |
| Missing customer information | `workflow.e2e`, `leads-jobs` | Asks only for missing fields; one reminder after 48 h (quiet hours respected); escalates after 2 requests | PASS |
| Incorrect budgets | `workflow.e2e`, eval | "£40" not used and the buyer is asked again; mortgage, deposit and salary amounts are never taken as the budget; corrections replace the old value | PASS (except budgets written in words, below) |
| No suitable properties | `workflow.e2e` | NO_MATCH, honest message, staff alert with alternatives, lead NURTURE; re-matches after the criteria change | PASS |
| Calendar conflicts | `workflow.e2e`, `integrations` | The local diary conflict re-plans; a busy external Google calendar is treated as a conflict | PASS |
| AI API failure | `complete-scenario`, `agents` | Deterministic fallback completes the step; `llm_failed_fallback` audited; usage rows show errors; the message is marked `template` | PASS |
| Email failure | `workflow.e2e`, `integrations` | Local store outage: FAILED, then retry without double booking. Provider outage: retries, then the message is `failed`, the manager is alerted, and the journey is not lost | PASS |
| CRM failure | `integrations`, `workflow.e2e` | External CRM 500: sync job retried, journey unaffected. Built-in CRM outage at intake: 503, then redelivery is processed | PASS |
| Customer opt-out | `leads-jobs`, `channels-privacy` | Journey and lead CLOSED, tasks cancelled, one confirmation, later sends blocked, consent recorded; link and STOP routes work | PASS |
| Human takeover | `workflow.e2e`, `leads-jobs`, `channels-privacy` | No AI replies or bookings while a person is in control; scheduled tasks are skipped; staff messages appear in chat; hand-back resumes | PASS |
| Security | `security.test.ts` (17) | See section 1 | PASS |
| Demo messages never labelled as sent | `workflow.e2e`, `complete-scenario` | With the local demo provider every outbound message is `simulated`; only a provider that accepted it (contract tests) yields `sent` | PASS |
| Failure recovery | `workflow.e2e`, `leads-jobs` | Retry of failed steps; crash recovery of running jobs | PASS |
| Database | `mocks`, `channels-privacy` | Transactional booking, unique open-lead index, in-place migration | PASS |

## 3. AI evaluation (offline mode, actual run)

19 realistic buyer messages (`evals/buyer-conversations.json`) run through the real Receptionist and Qualification agents. **18/19 passed; field accuracy 97.8%.**

Failed case: `words-number-budget` ("about three hundred and ninety grand"). The rule-based mode does not understand numbers written as words; the budget stays empty and the buyer is asked. This is a known limitation of offline mode. **Live Claude mode was not evaluated** (no API key). Run `npm run eval` with a key to obtain the live result.

## 4. Manual checks in the running application

Performed in the browser against `npm start` (development mode, offline AI) on 4 December 2026:
- Sign-in.
- All 18 dashboard pages load without console errors.
- The demo and extra scenarios via `scripts/run-demo.ts` and `scripts/seed-scenarios.ts`: Jordan viewing booked; Sam awaiting approval; Priya escalated; Chris no match; Alex FAILED at confirmation.
- Simulator fix confirmed: the name changed to "Nadia Silva", the email became nadia.silva@example.com, the Demo 1 signature reads "Nadia", and the agency reply reads "Dear Nadia Silva (fictional)".
- Integration health checks displayed honestly (AI NOT configured; others local).
- Follow-up times correct: a reminder due at 07:23 was moved out of quiet hours to 08:00.

Two UI defects were found and fixed during these checks: the login overlay stayed visible (CSS overrode `hidden`), and the simulator lost a click after a name change.

## 5. Not tested

- Any real provider account (Anthropic live, Microsoft 365, Google, Reapit, Alto, Twilio, Slack, Teams).
- The Docker image and docker-compose (Docker unavailable).
- Load and performance testing.
- Browser-automated UI tests (UI checked manually).
- Penetration testing.
- Accessibility audit (keyboard focus and reduced motion are supported but not audited).
- PostgreSQL (not implemented).
- Clock-change (DST) days are covered only by unit tests of the offset conversion.
