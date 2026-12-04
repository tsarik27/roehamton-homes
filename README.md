# Roehampton Homes: AI Buyer-Enquiry Automation Platform

An **assessment prototype** of an AI-powered buyer lead platform for a residential estate agency. It receives buyer enquiries, qualifies buyers with a team of AI agents, builds scored lead profiles, matches suitable homes in **Roehampton, London SW15**, coordinates viewings, follows up automatically and hands ready-to-call leads to the agency's managers. People stay in control of every high-impact decision.

> **Assessment release v2.1.0.**
> - Runs fully in **offline / demo mode**: no paid services, no API keys.
> - "Roehampton Homes", its staff, buyers and all listings are **fictional (DEMO DATA)**.
> - External provider adapters are implemented and tested against **simulated** providers only.
> - **This is not a claim of production readiness**; see [Known limitations](#known-limitations).

![Overview](docs/screenshots/v2/01-overview.jpg)

## Contents
[Business problem](#business-problem) · [Solution](#proposed-solution) · [Features](#main-features) · [Architecture](#architecture-overview) · [AI agents](#ai-agents) · [Tech stack](#technology-stack) · [Screenshots](#screenshots) · [Installation](#installation) · [Demo](#demo-startup) · [Testing](#testing) · [Configuration](#environment-configuration) · [Integrations](#integration-status) · [Security and privacy](#security-and-privacy) · [Limitations](#known-limitations) · [Roadmap](#future-roadmap) · [Documentation](#documentation)

## Business problem

Small and mid-size estate agencies lose buyers in the gap between enquiry and viewing:
- enquiries arrive at all hours and are answered late
- negotiators ask the same qualification questions over several emails
- matching and copying listing details is manual and error-prone
- diary coordination takes several messages
- CRM records are updated late, so managers cannot see who is ready to buy

High-impact steps (offers, mortgage questions, complaints) must stay with qualified people. The business analysis is in [docs/BUSINESS_PROCESS.md](docs/BUSINESS_PROCESS.md) and [docs/BUSINESS_SELECTION_REPORT.md](docs/BUSINESS_SELECTION_REPORT.md).

## Proposed solution

A workflow of purpose-specific AI agents under a deterministic orchestrator:

1. Answer every enquiry (website form, web chat, email, SMS, phone) immediately.
2. Identify the buyer and collect name, contact details, requirements, budget, timeline and funding position, without giving advice and without repeating questions.
3. Score the lead with an explanation.
4. Match authorised listings **strictly within budget**.
5. Let a negotiator **approve** the shortlist.
6. Offer real free viewing slots and book them without double-booking.
7. Follow up automatically.

The result is a qualified, structured lead in the CRM with a next action for the manager. A person can take over any conversation at any time.

## Main features

- **Multi-channel intake:** website enquiry form, persistent web chat, email webhook, SMS and voice webhooks (adapters), duplicate detection, idempotency.
- **AI qualification:** requirement extraction, correction handling ("actually £450k"), conversation context; budget is never taken from mortgage, deposit or salary figures.
- **Lead management (built-in CRM):** 11 statuses (NEW … HIGH_PRIORITY … CLOSED), an explainable score, next action, follow-up date, assigned manager and negotiator, notes, consent records, CSV export, printable lead report, de-duplication.
- **Property matching:** market-locked search, strict budget, explainable ranking; above-budget "stretch" options only with the buyer's permission; listing source and verification status.
- **Viewing scheduling:** slots from property viewing windows, buyer preferences and negotiator diaries; transactional booking; external free/busy check (adapter).
- **Automated follow-ups:** reminders for unanswered questions, viewing reminders and post-viewing feedback as persistent background jobs, with quiet hours, deduplication and retries; cancelled on reply, opt-out or takeover.
- **Human in the loop:** shortlist approval; escalation of offers, mortgage advice, complaints and requests for a person; takeover and hand-back; staff messaging.
- **Dashboard:** 18 role-based pages: overview, leads, high priority, lead detail, approvals, journeys, conversations, follow-up tasks, inventory, matching, calendar, CRM, agent activity, integrations, system health, settings, users and negotiators, customer simulator, faults and reset.
- **Security and privacy:** sign-in, 4 roles, CSRF protection, rate limits, signed webhooks, security headers; consent, opt-out, subject access export, erasure, retention.
- **Operations:** migrations, structured logs, health checks, backups, production build, Dockerfile.

## Architecture overview

```mermaid
flowchart LR
  WEB[Website form] --> API
  CHAT[Web chat] --> API
  MAIL[Email webhook] --> API
  TEL[SMS and voice webhooks] --> API
  STAFF[Staff dashboard] --> API
  API[Express API: auth, roles, CSRF, rate limits, signatures] --> ORC[Orchestrator state machine]
  ORC --> AG[5 AI agents]
  AG --> GW[Tool gateway: permissions, validation, retry, audit]
  AG -. optional .-> CLAUDE[Claude API]
  GW --> DB[(SQLite: CRM, listings, diary, outbox, jobs)]
  ORC --> LEADS[Lead service: score, status, next action]
  JOBS[Background jobs] --> PROV[Provider adapters]
  JOBS --> DB
  PROV --> EXT[Email, calendar, CRM, listings, SMS, alerts]
```

The platform's own database is the system of record. Outbound messages go through an **outbox**, and external systems are synchronised by **background jobs**, so a provider outage never loses an enquiry. Details: [docs/PROJECT_ARCHITECTURE.md](docs/PROJECT_ARCHITECTURE.md).

## AI agents

| Agent | Responsibility | Can use (least privilege) |
|---|---|---|
| **Receptionist** | Receives enquiries, recognises returning buyers, creates or updates the contact, opens or reuses the lead, classifies the intent | CRM contact and lead tools |
| **Qualification** | Builds the buyer profile from the conversation, applies corrections, finds missing information | Store requirements, notes |
| **Property Matching** | Searches authorised listings in the market, strictly within budget, with reasons; keeps stretch options separate | Property search (locked to the market) |
| **Scheduling** | Finds free slots, checks calendars, books without double-booking | Calendar tools |
| **Communications / Follow-up** | The only agent that messages buyers: questions, shortlist, confirmations, reminders, feedback, opt-out confirmation | Messaging, staff alerts, documents |
| **Orchestrator** (rules) | Workflow state, approvals, escalation, retries, follow-up scheduling; lead status set by rules only | - |

In **LIVE AI MODE** (with an Anthropic key) the first three agents run a Claude tool-use loop with validated structured output. In **OFFLINE DETERMINISTIC MODE** a rule-based policy calls the same tools. The mode is always shown in the dashboard. The AI never invents prices, addresses, availability or times, and never gives financial or legal advice. Details: [docs/AI_AGENTS.md](docs/AI_AGENTS.md).

## Technology stack

TypeScript · Node.js 22.13+ (tested on 24.19) · Express 5 · SQLite via built-in `node:sqlite` with migrations · Zod 4 · Anthropic TypeScript SDK (optional) · Vitest and Supertest · vanilla HTML/CSS/JS dashboard (no build step) · Docker and Caddy (deployment templates).

## Screenshots

| | |
|---|---|
| ![All leads](docs/screenshots/v2/02-all-leads.jpg) All leads, scored | ![Lead profile](docs/screenshots/v2/03-lead-profile.jpg) Lead profile and score explanation |
| ![Approvals](docs/screenshots/v2/04-approvals.jpg) Shortlist approval (stretch options held back) | ![Journey](docs/screenshots/v2/05-journey-shortlist.jpg) Customer journey |
| ![Follow-ups](docs/screenshots/v2/06-follow-up-tasks.jpg) Scheduled follow-ups | ![Integrations](docs/screenshots/v2/07-integrations.jpg) Honest integration status |
| ![Enquiry form](docs/screenshots/v2/08-public-enquiry-form.jpg) Public enquiry form | ![Simulator](docs/screenshots/v2/09-simulator-identity-fixed.jpg) Customer simulator |

## Installation

Requires **Node.js 22.13 or newer**. Nothing else (no database server, no API keys).

```
git clone https://github.com/tsarik27/roehamton-homes.git
cd roehamton-homes
npm ci
```

Full Windows and macOS/Linux instructions: [docs/INSTALLATION_GUIDE.md](docs/INSTALLATION_GUIDE.md).

## Demo startup

```
npm start
```

Open http://localhost:3000 and sign in with a demo account (demo mode only, never created in production):

| Email | Role | Password |
|---|---|---|
| `admin@roehampton-homes.test` | Admin | `RoehamptonDemo2026` |
| `manager@roehampton-homes.test` | Manager | `RoehamptonDemo2026` |
| `negotiator@roehampton-homes.test` | Negotiator | `RoehamptonDemo2026` |

Load the demo journeys (in a second terminal):

```
npm run demo -- --reset
npm run seed-scenarios
```

Public pages: http://localhost:3000/enquire.html and http://localhost:3000/chat.html.

## Testing

```
npm run typecheck   # TypeScript
npm test            # 132 automated tests: unit, API, agents, database, integrations (simulated), security, end-to-end
npm run eval        # AI evaluation (offline: 18/19 cases)
npm run build       # production build
```

Results of the release run: [docs/TESTING_REPORT.md](docs/TESTING_REPORT.md); raw output in [reports/test-run-output.txt](reports/test-run-output.txt).

## Environment configuration

Everything is optional in demo mode. All variables are documented in [.env.example](.env.example); the most relevant are `PORT`, `DB_FILE`, `LLM_MODE`, `ANTHROPIC_API_KEY`, `DEMO_ACCOUNTS`, `DEMO_PASSWORD`, `INTEGRATIONS_DRY_RUN`, and the `*_PROVIDER` selectors. With `NODE_ENV=production` the app refuses to start without HTTPS and the required secrets, and the demo accounts and development tools are disabled.

## Integration status

| Provider | Adapter | Tested with simulated provider | Tested with real provider | Needs |
|---|---|---|---|---|
| Anthropic Claude | Yes | Scripted double | **No** | API key |
| Microsoft 365 mail and calendar | Yes | Yes | **No** | Tenant, admin consent |
| Gmail and Google Calendar | Yes | Yes | **No** | Workspace, OAuth |
| CRM webhook (any CRM) | Yes | Yes | **No** | Endpoint and secret |
| Reapit | Yes (mapping unverified) | Yes | **No** | Partner approval |
| Alto | Thin (unverified) | - | **No** | Partner programme |
| Property feed | Yes | Yes | **No** | Authorised feed |
| Twilio SMS and voice | Yes | Yes | **No** | Account and UK regulatory bundle |
| Slack / Teams | Yes | Yes | **No** | Webhook URL |

In demo mode outbound messages are marked **`simulated`** and never reported as sent. Full table: [docs/INTEGRATION_STATUS.md](docs/INTEGRATION_STATUS.md).

## Security and privacy

- **Security:** scrypt password hashing, database sessions (HttpOnly, SameSite=Strict), lockout, 4 roles enforced on every route, CSRF header, rate limits, CSP and security headers, HMAC-signed webhooks with a replay window, Twilio signature validation, secrets only in the environment (never returned or logged), audit log.
- **Privacy:** consent records with the notice version, opt-out (link, reply, STOP), subject access export, erasure with suppression, configurable retention, data minimisation (never asks for deposits, bank or ID details), privacy notice template.

Technical features are **not** legal compliance; see [docs/SECURITY_AND_PRIVACY.md](docs/SECURITY_AND_PRIVACY.md).

## Known limitations

- No external provider has been tested with a real account. Live Claude has not been evaluated (no key).
- Offline language understanding misses budgets written in words (evaluation 18/19).
- Single-server SQLite; PostgreSQL is prepared (schema) but not implemented.
- Dockerfile and docker-compose were written but not run (Docker not available in the development environment).
- No SSO or MFA; no penetration test; the UI was tested manually (no browser automation).
- Buyers cannot reschedule or cancel automatically; no multi-agency tenancy.
- The privacy notice is a template; legal review is required before real use.

## Future roadmap

Hosting and hardening → data protection and security review → email and real listings → pilot → live Claude with evaluation → calendar and CRM → PostgreSQL and multi-agency. See [docs/FUTURE_PRODUCTION_ROADMAP.md](docs/FUTURE_PRODUCTION_ROADMAP.md) and the owner checklist [USER_ACTION_PLAN.md](USER_ACTION_PLAN.md).

## Documentation

| Document | Content |
|---|---|
| [docs/INSTALLATION_GUIDE.md](docs/INSTALLATION_GUIDE.md) | Setup and launch (Windows, macOS, Linux) |
| [docs/ASSESSMENT_HANDOVER.md](docs/ASSESSMENT_HANDOVER.md) | What is included, verified, and out of scope |
| [docs/INTEGRATION_STATUS.md](docs/INTEGRATION_STATUS.md) | Provider-by-provider status |
| [docs/FUTURE_PRODUCTION_ROADMAP.md](docs/FUTURE_PRODUCTION_ROADMAP.md) | Steps to a commercial product |
| [docs/TESTING_REPORT.md](docs/TESTING_REPORT.md) | Test method and actual results |
| [docs/IMPLEMENTATION_AUDIT.md](docs/IMPLEMENTATION_AUDIT.md) | Audit findings and fixes |
| [docs/PROJECT_ARCHITECTURE.md](docs/PROJECT_ARCHITECTURE.md), [docs/AI_AGENTS.md](docs/AI_AGENTS.md), [docs/API_DOCUMENTATION.md](docs/API_DOCUMENTATION.md) | Technical design |
| [docs/INTEGRATION_SETUP.md](docs/INTEGRATION_SETUP.md), [docs/SECURITY_AND_PRIVACY.md](docs/SECURITY_AND_PRIVACY.md), [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md) | Integrations, security, deployment |
| [docs/PRODUCTION_READINESS_REPORT.md](docs/PRODUCTION_READINESS_REPORT.md), [docs/DECISIONS_AND_LIMITATIONS.md](docs/DECISIONS_AND_LIMITATIONS.md), [docs/PROJECT_PROGRESS.md](docs/PROJECT_PROGRESS.md) | Readiness, decisions, history |
| [USER_ACTION_PLAN.md](USER_ACTION_PLAN.md) | Owner's go-live checklist |
| `reports/FINAL_PROJECT_REPORT.pdf` | Final technical and business report |

## Licence and data

Source code: all rights reserved by the repository owner (no open-source licence granted). All people, addresses and listings in this repository are fictional; `example.com` and `.test` addresses are reserved for documentation.
