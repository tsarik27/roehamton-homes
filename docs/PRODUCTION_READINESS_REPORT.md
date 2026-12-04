# Production Readiness Report

**Verdict: not yet production-ready, but deployment-ready once the owner's actions are complete.**

The software is a complete, tested platform: enquiry intake on four channels, AI-assisted qualification, scored lead profiles, strict matching, human-approved shortlists, conflict-safe viewings, scheduled follow-ups, privacy tools, authentication and an operations dashboard. It must **not** be called production-ready yet, because:

1. **No real provider has been connected.** Email, calendar, CRM, telephony and AI adapters are implemented and contract-tested against local fakes only. Each must be tested with real credentials (see `USER_ACTION_PLAN.md`).
2. **Live AI has not been evaluated.** Offline mode scores 18/19 on the evaluation set; Claude mode has not been measured.
3. **The listings are DEMO DATA.** Real, authorised inventory must be connected and the demo listings removed.
4. **Legal review is pending:** privacy notice, DPIA, retention, PECR approach, ICO registration.
5. **The deployment has not been run.** The Docker and HTTPS configuration is written but untested here, and there has been no restore test or off-site backup.
6. **There has been no independent security review or penetration test.**

## Readiness by area

| Area | Ready? | Evidence | Remaining |
|---|---|---|---|
| Core workflow (enquiry to follow-up) | Yes (software) | Complete scenario test over HTTP | Real-world pilot |
| Lead management | Yes | Scoring, statuses, profile, CSV, report tests | Agency tuning of the score threshold |
| AI agents | Partly | Offline 18/19; loop tested with a double; fallback tested | Live key, live eval, cost monitoring |
| Email | Code ready | Graph and Gmail contract tests | Tenant or Workspace set-up, SPF/DKIM/DMARC, live test |
| Calendar | Code ready | Free/busy and insert contract tests | Consent, negotiator calendar ids, live test |
| CRM sync | Webhook ready; Reapit and Alto partial | Contract tests; mappings marked unverified | Partner approval and sandbox validation |
| Property data | Code ready | Feed import, reject and withdraw tests | An authorised data source; remove demo data |
| Telephony | Code ready | SMS and signature tests | Twilio account and UK regulatory bundle |
| Security | Strong baseline | 16 security tests | SSO/MFA (recommended), penetration test |
| Privacy | Capabilities ready | Export, erase, retention and opt-out tests | Legal review, DPIA, ICO |
| Database | Ready for one server | Migrations, transactions, backups with integrity check | Off-site backups; PostgreSQL only if scaling |
| Operations | Mostly | Build smoke test, health endpoints, JSON logs | Run Docker on the server, uptime monitor, alerting |

## Recommended launch path

1. Complete sections G, H and I of the action plan, plus email (B).
2. Run a **pilot**: real listings, approval required for every shortlist, a single negotiator, about two weeks, with every AI message reviewed.
3. Add the Claude key, run `npm run eval`, compare it with the offline baseline, and watch token costs on **Agent activity**.
4. Connect the calendar and CRM; validate the Reapit mapping in its sandbox.
5. Only then consider relaxing the approval gate (setting) for low-risk cases.
