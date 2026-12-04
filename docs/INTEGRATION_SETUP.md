# Integration Setup (technical)

The non-technical, step-by-step version for the owner is `USER_ACTION_PLAN.md`. This document describes how each adapter works, what it calls, and how it was verified.

## Architecture

- **The platform's own database is the system of record:** leads, contacts, diary, messages and listings. External systems are connected through adapters in `src/integrations/`:
  - **Outbound messages** are written to an outbox (status `queued`). The `deliver_message` job sends them through the configured provider and records `sent` (accepted by a real provider), `simulated` (local demo provider: nothing left the machine), `dry_run` or `failed`.
  - **External CRMs** are updated by the `crm_sync` job whenever the lead status changes.
  - **External calendars** are checked (free/busy) inside the booking tool, before the local transactional booking. The event is then created by the `calendar_sync` job.
  - **Listings** are pulled by the `property_sync` job.
- **Shared behaviour** (`src/integrations/http.ts`): request timeout (15 s), up to 3 attempts on network errors, 429 and 5xx, honouring `Retry-After`. Every call is logged in `integration_events` (no bodies or secrets). OAuth tokens are cached.
- **Job-level retries:** exponential backoff of 30 s, 60 s, 120 s and so on (capped at 1 h), up to `max_attempts`.
- **Provider status** (Integrations page): `local`, `live`, `dry_run`, `not_configured` or `disabled`, plus a verification level. Selecting a provider without its settings never falls back silently to the mock. It shows **NOT configured** and delivery fails visibly.
- **Test mode:** with `INTEGRATIONS_DRY_RUN=true`, write requests are recorded but never sent, and messages are marked `dry_run`, never `sent`. Read-only health checks still run.

## Adapters

| Capability | Adapter (file) | Endpoints called | Auth | Inbound | Verification |
|---|---|---|---|---|---|
| AI | `src/llm/claude.ts` | Anthropic Messages API via the official SDK | `ANTHROPIC_API_KEY` | - | Loop tested with a scripted double; **live not run** |
| Email | `GraphEmailProvider` (`email-calendar.ts`) | `POST /users/{mailbox}/sendMail`; `POST /subscriptions`; `GET /{resource}` | OAuth 2.0 client credentials (`/oauth2/v2.0/token`, scope `https://graph.microsoft.com/.default`) | `POST /webhooks/microsoft-graph`: echoes `validationToken`, checks `clientState`, fetches the message, ignores the mailbox's own messages. A fresh subscription is created daily (Graph mail subscriptions last at most about 3 days); overlapping subscriptions are harmless because inbound Message-IDs are de-duplicated | Contract test (fake server) |
| Email | `GmailProvider` | `POST users/me/messages/send` (base64url RFC 2822); `GET users/me/messages?q=is:unread in:inbox`; `POST …/modify` (remove UNREAD) | OAuth refresh-token grant | `inbound_poll` job every 2 minutes | Contract test |
| Calendar | `GoogleCalendarProvider` | `POST /freeBusy`; `POST /calendars/{id}/events` | same as Gmail | - | Contract test, including the GMT/BST offset |
| Calendar | `GraphCalendarProvider` | `POST /users/{mailbox}/calendar/getSchedule`; `POST /users/{calendarId}/events` | same as Graph mail (`Calendars.ReadWrite`) | - | Contract test (shape) |
| CRM | `WebhookCrmSync` (`crm-property.ts`) | `POST CRM_WEBHOOK_URL` with `{event:"lead.updated", lead}`; message bodies are not included | HMAC-SHA256 over `timestamp.body` in `x-rh-signature`, with `x-rh-timestamp` | - | Contract test (signature verified) |
| CRM | `ReapitCrmSync` | `POST /contacts`, `POST /applicants` (ids taken from `Location` headers) | client credentials (Basic auth) at `REAPIT_TOKEN_URL`; headers `api-version`, `reapit-customer` | - | Contract test; **field mapping unverified** |
| CRM | `AltoCrmSync` | `POST {ALTO_API_BASE_URL}{ALTO_LEAD_PATH}` | Bearer `ALTO_API_KEY` | - | **Unverified**: needs partner documentation |
| Listings | `JsonPropertyFeed` | `GET PROPERTY_FEED_URL` (Bearer optional) | | - | Contract test (upsert, reject, withdraw) |
| Listings | `ReapitPropertyFeed` | `GET /properties?marketingMode=selling&sellingStatus=forSale` | Reapit | - | **Mapping unverified** |
| SMS / voice | `TwilioProvider` (`telephony-alerts.ts`) | `POST /2010-04-01/Accounts/{sid}/Messages.json` (form) | Basic auth with the account SID and auth token | `POST /webhooks/twilio/sms`, `/voice`, `/voice/gather` (TwiML `<Gather input="speech">`). Every request is checked against `X-Twilio-Signature`, computed over `PUBLIC_BASE_URL + path` | Contract test plus signed-webhook tests |
| Alerts | `SlackAlerts`, `TeamsAlerts`, `EmailAlerts` | Slack incoming webhook `{text}`; Teams **Workflows** webhook (`type: message` with an Adaptive Card attachment; legacy Office 365 connectors retire in May 2026) | URL secret | - | Contract test |

## Inbound email via any other provider

`POST /webhooks/email/inbound` accepts JSON `{ messageId, from, fromName?, subject?, body, inReplyTo? }` signed with `WEBHOOK_SIGNING_SECRET`:

```
x-rh-timestamp: <unix seconds>
x-rh-signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Requests older than 5 minutes are rejected. Duplicate `messageId`s return `200 {status:"duplicate"}`. If intake fails, the response is 503 and the Message-ID is released, so the sender's retry is processed.

## Phone-only contacts

SMS and voice enquiries from unknown numbers create a contact with the placeholder address `phone-<number>@sms.invalid` (`.invalid` is a reserved domain that can never receive mail) and preferred method `sms`. Replies to such contacts go by SMS.

## Adding a provider

Implement the interface in `src/integrations/types.ts`, give it an honest `status()`, a read-only `health()` and HTTP calls through `http()`, select it in `registry.ts`, and add a contract test in `tests/integrations.test.ts`.
