# API Documentation (v2)

Base URL: your `PUBLIC_BASE_URL`. JSON bodies. Errors share one shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "email: Invalid email address" } }
```

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 400 | Invalid input |
| `UNAUTHORIZED` | 401 | Not signed in, bad credentials, or a bad webhook signature |
| `FORBIDDEN` | 403 | Role not allowed, or missing CSRF header |
| `NOT_FOUND` | 404 | Unknown id |
| `CONFLICT` / `DUPLICATE` / `INVALID_STATE` / `OPTED_OUT` | 409 | Business-rule conflict |
| `RATE_LIMITED` | 429 | Too many requests (`Retry-After` set) |
| `PROVIDER_ERROR` | 502 | External provider failed |
| `SERVICE_UNAVAILABLE` / `NOT_CONFIGURED` | 503 | Temporary outage / provider not configured |

## Health (no auth)
`GET /healthz` returns `{ok:true}`. `GET /readyz` returns `{ok, schemaVersion, aiMode}` (503 if the database is unavailable).

## Public (no auth, rate-limited 30/min/IP)
| Endpoint | Body | Notes |
|---|---|---|
| `GET /public/config` | | Agency name, privacy notice version |
| `POST /public/enquiry` | `{name, email, phone?, message, preferredContactMethod?, marketingConsent?, privacyAck:true}` | Header `Idempotency-Key` makes retries safe. Returns 202 |
| `POST /public/chat/start` | `{name, email, message, privacyAck:true}` | Returns `{token}` (store it client-side; only its hash is stored) |
| `GET /public/chat/:token/messages` | | `{state, humanInControl, messages[]}` |
| `POST /public/chat/:token/messages` | `{message}` | |
| `GET/POST /public/unsubscribe` | `t` (signed token) | GET shows a confirmation; POST opts out |

## Webhooks (signed; see INTEGRATION_SETUP.md)
`POST /webhooks/email/inbound` (HMAC), `POST /webhooks/microsoft-graph` (validationToken / clientState), `POST /webhooks/twilio/sms`, `/webhooks/twilio/voice`, `/webhooks/twilio/voice/gather` (X-Twilio-Signature).

## Authenticated API (`/api`)
Session cookie from `POST /api/auth/login {email,password}`. **Every non-GET request needs the header `x-requested-with: rh-dashboard`.** Minimum role in brackets (V viewer, N negotiator, M manager, A admin).

| Endpoint | Role | Description |
|---|---|---|
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | - | Session, current user, AI mode |
| `GET /api/overview` | V | KPIs, leads by status, AI mode |
| `GET /api/workflows`, `GET /api/workflows/:id` | V | Journeys; detail with contact, lead, messages, events, documents, approvals, jobs, audit |
| `POST /api/workflows/:id/takeover` / `release` / `retry` / `follow-up` | N | Human control, recovery, follow-up now |
| `POST /api/workflows/:id/select-slot {slotId}` | N | Book on the buyer's behalf |
| `POST /api/workflows/:id/message {subject, body}` | N | Staff message (queued for delivery on the journey's channel) |
| `POST /api/workflows/:id/opt-out` | N | Record an opt-out |
| `POST /api/workflows/:id/close {reason}` | M | Close the lead; cancels tasks |
| `GET /api/leads?status=&minScore=&q=` | V | Leads sorted by score |
| `GET /api/leads/:id` | V | Full buyer profile, matches, conversation, viewings, consents, notes |
| `GET /api/leads/:id/report` | V | Printable HTML lead report |
| `GET /api/leads.csv?status=` | M | CSV export (UTF-8 BOM; formula-safe) |
| `PATCH /api/leads/:id {assignedManager, assignedNegotiatorId, status, followUpAt, nextAction}` | M | Assignment (audited) |
| `POST /api/leads/:id/notes {body}` | N | Add a CRM note |
| `GET /api/approvals?status=`, `POST /api/approvals/:id/decision {decision, note?}` | V / N | Shortlist approvals (the approver is the signed-in user) |
| `GET /api/properties`, `PATCH /api/properties/:id/status`, `POST /api/properties/sync` | V / M / M | Inventory |
| `POST /api/matching/preview {maxBudget, minBedrooms, propertyType, mustHaves}` | N | Within-budget matches plus separate stretch options |
| `GET /api/calendar/negotiators`, `GET /api/calendar/events` | V | Diary |
| `GET /api/calendar/negotiators/all`, `POST /api/calendar/negotiators`, `PATCH /api/calendar/negotiators/:id` | A | Manage negotiators and their calendar ids |
| `GET /api/jobs?status=&kind=`, `POST /api/jobs/:id/cancel`, `POST /api/jobs/:id/run-now` | V / M / M | Follow-up and background tasks |
| `GET /api/audit?workflowId=`, `GET /api/agents`, `GET /api/ai/usage` | V | Audit, tool permissions, Claude token usage |
| `GET /api/integrations`, `POST /api/integrations/health`, `GET /api/integrations/events`, `POST /api/integrations/test-alert` | V / M / M / A | Provider status and health |
| `GET /api/system/health`, `POST /api/system/backup` | M / A | System and backups |
| `GET /api/settings`, `PUT /api/settings/:key {value}` | V / A | Business settings |
| `GET/POST /api/users`, `PATCH /api/users/:id`, `POST /api/users/:id/password` | A | User management |
| `GET /api/contacts?q=`, `GET /api/contacts/:id/export`, `POST /api/contacts/:id/erase {reason, confirm:"ERASE"}` | V / M / M | CRM contacts and privacy |

### Development only (absent when `ENABLE_DEV_TOOLS` is false, which is always the case in production)
`POST /api/dev/simulate-inbound` (N), `GET /api/dev/messages?address=` (N), `POST /api/dev/run-jobs` (N), `GET/POST /api/dev/faults` (A for POST), `POST /api/dev/reset` (A).
