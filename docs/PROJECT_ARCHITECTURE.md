# Project Architecture (v2)

## 1. Overview

One Node.js (TypeScript) service with five layers:

1. **Channels:** website form, web chat, email (Microsoft Graph, Gmail or signed webhook), SMS and voice (Twilio), and the staff dashboard.
2. **Orchestrator:** a deterministic state machine. It owns workflow state, guardrails, approvals, escalation, opt-out, scheduling of follow-ups and recovery.
3. **Agents:** Receptionist, Qualification and Matching (Claude-capable, with a deterministic fallback), plus Scheduling and Communications (deterministic, with Claude-phrased questions validated). All their actions go through a **tool gateway** that enforces permissions, Zod validation, retries and audit.
4. **System of record:** SQLite through `node:sqlite`, with versioned migrations. It holds the built-in CRM (contacts, leads, scoring), listings with provenance, the diary, the message outbox, documents, jobs, users, sessions, consents, usage and integration logs.
5. **Integrations and jobs:** provider adapters (email, calendar, CRM, listings, telephony, alerts, Claude) driven by a persistent job queue: outbox delivery, CRM and calendar sync, property sync, reminders, follow-ups, retention.

## 2. System architecture

```mermaid
flowchart LR
  WEB[Website form] --> API
  CHAT[Web chat] --> API
  MAIL[Email: Graph / Gmail / webhook] --> API
  TEL[Twilio SMS and voice] --> API
  STAFF[Staff dashboard, signed in] --> API
  API[Express API: auth, roles, CSRF, rate limits, signed webhooks] --> ORC[Orchestrator state machine]
  ORC --> AG[5 agents]
  AG --> GW[Tool gateway: permissions, validation, retry, audit]
  AG -. optional .-> CLAUDE[Claude API]
  GW --> DB[(SQLite: CRM, listings, diary, outbox, jobs)]
  ORC --> DB
  ORC --> LEADS[Lead service: score, status, next action]
  LEADS --> DB
  JOBS[Job runner] --> DB
  JOBS --> PROV[Provider adapters]
  PROV --> EXT[Microsoft 365, Google, Reapit, Alto, CRM webhook, property feed, Twilio, Slack, Teams]
```

## 3. Data flow of an enquiry

```mermaid
flowchart TD
  IN[Inbound message] --> V{Valid, signed, not a duplicate?}
  V -- no --> R[Rejected or ignored, audited]
  V -- yes --> REC[Receptionist: contact, open lead, intent]
  REC --> Q[Qualification: requirements, corrections, missing fields]
  Q -->|missing| ASK[Ask only what is missing] --> OUTBOX[(Outbox)]
  ASK --> REM[Reminder job, quiet hours]
  Q -->|complete| M[Matching: strict budget, stretch held back]
  M --> AP[Human approval] --> SEND[Shortlist and slots] --> OUTBOX
  SEND --> BOOK[Buyer picks option: external free/busy, then local transaction]
  BOOK --> CONF[Confirmation, staff alert, calendar_sync, viewing reminder, post-viewing job]
  REC & Q & M & BOOK --> SCORE[Lead service: score, status, next action] --> SYNC[crm_sync job]
  OUTBOX --> DEL[deliver_message job] --> PROVIDER[Email / SMS / chat]
```

## 4. Workflow states and lead statuses

The workflow state is the engine's internal step. The lead status is the business view for managers, and is **derived by rules**: agents cannot set it.

| Workflow state | Lead status |
|---|---|
| NEW | NEW |
| AWAITING_CUSTOMER_INFO | CONTACTED (no reply yet) / QUALIFYING |
| QUALIFIED, AWAITING_APPROVAL | QUALIFIED, or HIGH_PRIORITY when score ≥ threshold |
| SHORTLIST_SENT | VIEWING_INTEREST |
| VIEWING_BOOKED | VIEWING_BOOKED |
| FOLLOW_UP_SENT | FOLLOW_UP |
| NO_MATCH | NURTURE |
| ESCALATED | ESCALATED |
| CLOSED or opted out | CLOSED |
| FAILED | (unchanged) |

## 5. Reliability

| Concern | Mechanism |
|---|---|
| Provider outages | Outbox and jobs with retry and exponential backoff; the journey never depends on a third party being up. A message that finally fails is marked `failed` and the manager is alerted |
| Tool failures | Gateway retries (3); a failed step stops at FAILED with its payload saved, and Retry re-runs exactly that step |
| Duplicates | Unique Message-ID; form Idempotency-Key; unique open lead per contact; job deduplication keys; per-sender locks |
| Double booking | External free/busy check, plus a local `BEGIN IMMEDIATE` check-and-insert |
| Crashes | Jobs left `running` are recovered at start-up; all state is in the database; graceful shutdown on SIGTERM |
| Stale jobs | Every job re-checks the journey (person in control, state changed, opted out) and skips with a reason |
| AI failure | Deterministic fallback with the same tools; recorded in audit and usage logs |
| Schema changes | Numbered, transactional migrations (`schema_migrations`) |

## 6. Source layout

| Path | Responsibility |
|---|---|
| `src/config/` | Validated environment config, settings store, markets |
| `src/db/` | Database, migrations, demo seed |
| `src/core/` | Built-in CRM, listings, diary, message store, notifications, documents |
| `src/agents/` | Agents, tools, gateway, runner, rule-based NLU |
| `src/orchestrator/` | State machine |
| `src/leads/` | Scoring, statuses, profile, CSV, report |
| `src/jobs/` | Persistent job queue |
| `src/integrations/` | HTTP client, provider adapters, registry |
| `src/llm/` | Claude client and mode detection |
| `src/security/`, `src/privacy/` | Auth and roles, privacy tools |
| `src/api/server.ts` | Routes (public, webhooks, API, dev) |
| `src/evals/`, `evals/` | AI evaluation harness and cases |
| `src/cli.ts` | create-user, backup, migrate |
| `public/` | Dashboard, public form, chat, privacy notice |
| `db/postgres/schema.sql` | PostgreSQL target (not wired) |
