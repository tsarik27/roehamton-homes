# Integration Status

**Release:** v2.1.0 (assessment release), 4 December 2026.

This is an **assessment prototype**. It runs fully in **offline / demo mode** without any paid service or real credential. No paid account was created, activated or used.

## Legend

| Code | Meaning |
|---|---|
| **A** | Adapter implemented in the code |
| **B** | Tested with a **simulated** provider: a local fake HTTP server built from the provider's official documentation, inside the automated tests |
| **C** | Tested with the **real** provider (a real account) |
| **D** | Requires credentials, permissions or partner approval before it can be used for real |

## Status by provider

| Provider | Purpose | A | B | C | D: what is needed | Code / test |
|---|---|---|---|---|---|---|
| **Anthropic Claude API** | Language understanding (Receptionist, Qualification, Matching); phrasing of question emails | Yes | Partly: the tool-use loop was run against a *scripted test double*, not an HTTP fake | **No** | API key (paid per use) | `src/llm/claude.ts`, `src/agents/runner.ts`; `tests/agents.test.ts`, `tests/complete-scenario.test.ts` |
| **Microsoft 365 email** (Graph) | Send from the shared mailbox; receive buyer emails (change notifications) | Yes | Yes | **No** | Entra app registration, admin consent (`Mail.Send`, `Mail.Read`), mailbox scoping | `src/integrations/email-calendar.ts`; `tests/integrations.test.ts` |
| **Outlook calendar** (Graph) | Free/busy before booking; create the viewing event | Yes | Yes (payload shape) | **No** | `Calendars.ReadWrite` admin consent | same |
| **Gmail** | Send; poll inbound | Yes | Yes | **No** | Google Workspace, OAuth client, refresh token | same |
| **Google Calendar** | Free/busy before booking; create the event | Yes | Yes (including busy → conflict, GMT/BST offsets) | **No** | Calendar API enabled, OAuth consent | same |
| **Generic CRM webhook** | Push qualified leads to any CRM or middleware (signed JSON) | Yes | Yes (signature verified; outage does not block the journey) | **No** | A receiving HTTPS endpoint and shared secret | `src/integrations/crm-property.ts` |
| **Reapit Foundations** | Create contact and buying applicant; read listings | Yes | Yes (auth headers and payload) | **No** | Developer registration, **partner app approval**, installation by the agency. **Field mapping unverified** | same |
| **Alto (Zoopla)** | Push leads | Thin adapter | Not separately | **No** | **Partner programme acceptance**; endpoint and mapping must come from partner documentation (**unverified**) | same |
| **Agency property feed** (JSON over HTTPS) | Import authorised listings | Yes | Yes (import, reject invalid, withdraw vanished) | **No** | A feed the agency is authorised to publish | same |
| **Twilio SMS** | Send and receive SMS; STOP handling | Yes | Yes (API contract, request signature validation, signed webhooks) | **No** | Twilio account, a UK number with an **approved regulatory bundle** (paid) | `src/integrations/telephony-alerts.ts`; `tests/channels-privacy.test.ts` |
| **Twilio voice** | Inbound call → disclosed speech capture → enquiry | Yes | Yes (signed webhooks, TwiML) | **No** | As above | same |
| **Slack** | Staff alerts | Yes | Yes | **No** | Incoming webhook URL | same |
| **Microsoft Teams** (Workflows webhook) | Staff alerts | Yes | Yes | **No** | Workflows webhook URL | same |
| **Staff alert email** | Staff alerts via the email provider | Yes | Covered by email | **No** | An email provider | same |

**No provider has been tested with a real account (column C is "No" for every row).**

## What runs in demo mode instead

| Capability | Demo-mode component | How it is labelled |
|---|---|---|
| AI | Rule-based agents and templates | Banner **OFFLINE DETERMINISTIC MODE**; messages marked `generated_by: template` |
| Email out | Local outbox | Message status **`simulated`**, never `sent`. Overview: "Messages simulated (demo, not delivered)" |
| Email in | Customer simulator, `/api/dev/simulate-inbound`, public form, web chat | Development tools disabled in production |
| Calendar | Built-in diary (conflict-safe) | Event sync status `local_only` |
| CRM | Built-in CRM (leads, scoring, CSV) | Integrations page: "Built-in CRM only" |
| Listings | 16 fictional listings | **DEMO DATA** in the dashboard and in every buyer message |
| SMS / voice | Off | "Telephony not enabled" |

## Switching a provider on (future)

Set the provider variables in `.env` (see `.env.example`). For a safe first test use `INTEGRATIONS_DRY_RUN=true`: requests are recorded, not sent, and messages show `dry_run`. Then use **Integrations → Run health checks**. Step-by-step instructions: `USER_ACTION_PLAN.md`. Technical details: `docs/INTEGRATION_SETUP.md`.
