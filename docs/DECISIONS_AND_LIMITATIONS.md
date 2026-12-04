# Decisions and Limitations (v2)

## Key decisions

| # | Decision | Why |
|---|---|---|
| D1 | The platform's own database is the system of record; external CRMs, calendars and email are synced through adapters and jobs | A third-party outage never loses an enquiry or blocks a journey; mocks and real providers share one code path |
| D2 | Outbox pattern for every outbound message | Delivery retries, honest delivery status, no message lost on provider errors |
| D3 | Lead status and score are deterministic rules, not LLM decisions | Auditable, repeatable, explainable to managers |
| D4 | Strict budget by default; stretch options only with explicit buyer consent | Requirement; avoids pressure selling |
| D5 | The AI may phrase questions, but never facts | Prices, addresses and times always come from data; composed text is validated |
| D6 | Explicit LIVE / OFFLINE mode, never silent | Requirement; staff must know whether Claude is in use |
| D7 | Shortlist approval kept on by default (a setting) | Material-information risk; can be relaxed after a pilot |
| D8 | SQLite with migrations for one server; PostgreSQL schema prepared but not wired | Avoids unnecessary infrastructure now; clear path later |
| D9 | Built-in auth (scrypt, DB sessions, 4 roles) rather than an identity provider | Works without external accounts; SSO recommended next |
| D10 | Dev tools (simulator, faults, reset) are compiled in but absent in production | Testing convenience without production exposure |
| D11 | No portal scraping; listings only from authorised feeds or the CRM | Legal and terms-of-use compliance |
| D12 | Phone-only buyers get a placeholder `@sms.invalid` address | Keeps one contact model; the reserved TLD can never receive mail |
| D13 | Reapit and Alto adapters marked "unverified mapping" | Honest; partner documentation and sandbox access are required |

## Limitations

| Area | Limitation |
|---|---|
| External providers | **None tested with a real account.** Contract-tested against local fakes built from official documentation |
| AI | Live Claude not evaluated (no key). Offline NLU misses numbers written in words (eval 18/19) |
| Data | Listings, negotiators and the agency are fictional DEMO DATA until the owner connects real data |
| Database | Single server (SQLite). PostgreSQL not implemented |
| Deployment | Docker and compose not run (Docker unavailable here); the production build itself was smoke-tested |
| Security | No SSO or MFA; in-memory rate limits; no penetration test; SQLite file not encrypted by the app (use volume encryption) |
| Process | Buyers cannot reschedule or cancel automatically (staff handle it); no multi-agency tenancy; no WhatsApp |
| Legal | Privacy notice is a template; DPIA, retention and PECR decisions are the agency's, with its adviser |
