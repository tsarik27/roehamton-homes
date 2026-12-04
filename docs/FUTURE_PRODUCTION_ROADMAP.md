# Future Production Roadmap

How to turn the assessment prototype into a commercial product. Nothing here has been done in the assessment release. Each step needs accounts, permissions, money or professional advice. The detailed owner checklist, with official links, is `USER_ACTION_PLAN.md`.

## Phase 1: foundations (mandatory before any real customer)

| Step | Work | Required permissions / approvals | Cost type |
|---|---|---|---|
| Hosting | UK or EU virtual server, Docker, Caddy HTTPS (`docker-compose.yml`, untested), domain and DNS | None beyond accounts | Monthly hosting, domain |
| Deployment hardening | Run the Docker image; set `NODE_ENV=production` and the secrets; schedule backups **and copy them off-site**; test a restore; uptime monitoring on `/readyz`; log shipping | - | Included / monitoring service |
| Data protection review | ICO registration; complete the privacy notice template; DPIA (AI processing); retention periods versus AML duties; PECR approach; processor agreements (host, email, Anthropic, Twilio, CRM) | Data protection adviser sign-off | ICO fee (£52–£3,763 a year by size) plus adviser fees |
| Security review | Independent penetration test; add SSO/MFA (e.g. Microsoft Entra ID or Google sign-in) for staff; review rate limits behind the proxy | - | Tester fees |
| Real listings | Agency feed or CRM property API; remove the DEMO DATA listings; check material information | Data owner / CRM supplier | Possibly CRM fees |

## Phase 2: live integrations

| Integration | Steps | Permissions needed |
|---|---|---|
| **Live AI (Claude)** | Create an Anthropic organisation and key; set a spend limit; `LLM_MODE=claude`; run `npm run eval` and compare with the offline baseline (18/19); review a sample of conversations; monitor token usage on Agent activity | API key; commercial and data-processing terms |
| **Email** (Microsoft 365 or Gmail) | Register the app; grant `Mail.Send` and `Mail.Read` (Graph) or the Gmail scopes; scope access to the sales mailbox; SPF/DKIM/DMARC; test in dry-run, then live | Tenant / Workspace admin consent |
| **Calendar** | Grant `Calendars.ReadWrite` or the Google `calendar` scope; set each negotiator's calendar id (Users page); test free/busy and event creation | Admin consent |
| **CRM** | Generic webhook (any CRM via middleware), or Reapit (developer registration, app review, installation by the agency, sandbox validation of the field mapping), or Alto (partner programme) | CRM provider approval |
| **SMS and phone** | Twilio account; UK number with an approved regulatory bundle; configure the webhooks; confirm the call-transcription disclosure with the adviser | Twilio regulatory approval |
| **Staff alerts** | Slack incoming webhook / Teams Workflows webhook | Workspace admin |

## Phase 3: scale and product maturity

| Area | Work |
|---|---|
| Database scaling | Move from SQLite to PostgreSQL (`db/postgres/schema.sql` provided): async data-access layer, `FOR UPDATE SKIP LOCKED` job claiming, exclusion constraint against double-booking, shared rate limiting and locks (e.g. Redis). Required before running more than one instance |
| Multi-agency SaaS | Tenant id on every table, per-tenant configuration and branding, billing |
| Product features | Buyer self-service rescheduling and cancellation; WhatsApp; portal lead ingestion (Rightmove/Zoopla lead emails); property alerts for consenting buyers; reporting dashboards; negotiator mobile view |
| Quality | Browser-automated UI tests, accessibility audit (WCAG 2.2 AA), load testing, live AI regression evals in CI |
| Operations | CI/CD pipeline, staging environment, error tracking, on-call alerting, documented incident and breach response |

## Suggested order

Phase 1 → email and real listings → **pilot** (one negotiator, every shortlist approved, about two weeks) → Claude key and live evaluation → calendar and CRM → only then consider relaxing approvals or scaling (phase 3).
