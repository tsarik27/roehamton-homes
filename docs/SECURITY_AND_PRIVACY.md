# Security and Privacy

> These are **technical capabilities**. They do not by themselves make the agency compliant with UK GDPR, the Data Protection Act 2018 or PECR. The items in section 4 must be reviewed with the agency's data protection adviser before real customers are accepted.

## 1. Security controls implemented

| Control | Implementation | Tested |
|---|---|---|
| Authentication | Email and password. scrypt (N=16384, r=8, p=1, 16-byte salt). Password policy: 12+ characters with letters and numbers. Timing equalised for unknown users | Yes |
| Sessions | 32-byte random token in an HttpOnly, SameSite=Strict cookie (`Secure` in production). Only the SHA-256 of the token is stored. 12 h expiry. Logout deletes the session server-side. Changing a role or deactivating a user ends their sessions | Yes |
| Account lockout | 5 failed sign-ins lock the account for 15 minutes | Yes |
| Roles | `viewer` < `negotiator` < `manager` < `admin`, enforced on every API route. The approver identity comes from the session, never from the request | Yes |
| CSRF | State-changing API calls need the `x-requested-with: rh-dashboard` header (forms cannot set it cross-site, and CORS is never enabled), plus SameSite=Strict cookies | Yes |
| Rate limiting | Public endpoints 30 per minute per IP; sign-in 20 per 15 minutes per IP; webhooks 300 per minute. In-memory: use a shared store behind several instances | Yes |
| Input validation | Zod schemas on every endpoint, tool and agent output. Body size limits. Honeypot on the public form | Yes |
| Output encoding | Every dynamic value in the dashboard, lead report and public pages is HTML-escaped. CSV cells are protected against formula injection | Yes |
| Security headers | CSP (`default-src 'self'`; no inline scripts), X-Frame-Options DENY, nosniff, Referrer-Policy, Permissions-Policy, HSTS in production. `x-powered-by` removed | Yes |
| Webhooks | HMAC-SHA256 with a 5-minute replay window (generic email); Twilio `X-Twilio-Signature`; Microsoft Graph `clientState`. Constant-time comparison | Yes |
| Unsubscribe links | HMAC-signed tokens. GET shows a confirmation; only POST unsubscribes (link scanners cannot unsubscribe people) | Yes |
| Secrets | Only from environment variables. Never returned by any API (tested). Redacted from logs by key name | Yes |
| Production safety | Start-up refuses production without an https `PUBLIC_BASE_URL`, `WEBHOOK_SIGNING_SECRET` and `UNSUBSCRIBE_SECRET`. Dev tools (`/api/dev/*`, simulator, fault injection, reset) do not exist in production. Caddy also blocks `/api/dev/*` | Yes |
| Least privilege for AI | Each agent can call only its allow-listed tools. Lead status cannot be set by agents. Property search is locked to the agency's market. Only the Communications agent can message buyers. Claude-written text is validated | Yes |
| Audit log | Every agent action, tool call, human decision, export, erasure, setting change and sign-in | Yes |
| Backups | `VACUUM INTO` online snapshot with an integrity check, keeping the newest 14 | Run locally |

Not implemented: SSO, MFA, an IP allow-list for staff, encryption at rest of the SQLite file (use disk or volume encryption from your host), WAF and DDoS protection, and an independent penetration test.

## 2. Privacy capabilities implemented

| Requirement | Capability |
|---|---|
| Data minimisation | The system asks only for search requirements, timeline and funding *position*. It never asks for deposit amounts, bank details or ID. A deposit is recorded only if the buyer volunteers it |
| Transparency | `public/privacy.html` template. The form requires the privacy acknowledgement. Web chat and phone prompts disclose automation and transcription |
| Consent records | `consents` table: purpose, granted or withdrawn, source, privacy notice version, timestamp |
| Marketing (PECR) | Separate optional marketing tick-box. Service replies are separate from marketing |
| Opt-out | "stop" or "unsubscribe" in any message, the unsubscribe link in every email, and STOP by SMS: the workflow closes, scheduled tasks are cancelled, one confirmation is sent, and later messages are blocked at the message store |
| Right of access | Manager action **Export data**: JSON of everything held |
| Right to erasure | Manager action **Erase personal data** (typed confirmation): the contact is anonymised; notes, documents and message bodies are removed; tasks are cancelled; a one-way hash keeps the person suppressed; the audit entry records who and why |
| Retention | A daily job anonymises contacts whose leads have been closed longer than the configured period, and deletes old audit entries and expired sessions |
| Human oversight | Shortlist approval by a person. Offers, advice, complaints and requests for a person are always escalated. Takeover at any time |
| No regulated advice | Mortgage-advice requests are escalated; message templates state that no mortgage, legal or financial advice is given |

## 3. Data flows to third parties (when configured)

Anthropic (message text, for AI processing), the email provider (messages), the calendar provider (viewing time and title with the buyer's name), the CRM (the lead profile, without message bodies), Twilio (SMS and voice), Slack or Teams (alert text, which can include a buyer's name). Configure only those you need, and list them in the privacy notice.

## 4. What the agency must review with its adviser before real customers

1. Controller identity, ICO registration and the lawful basis for each purpose.
2. Privacy notice text (template provided) and the AI and transcription disclosures.
3. A DPIA for AI-assisted processing; confirm that no solely automated decision with legal or similarly significant effect is made. Shortlists are approved by a person and offers are handled by people.
4. Processor agreements and international transfers (Anthropic, email, CRM, Twilio, host).
5. Retention periods versus anti-money-laundering record-keeping duties.
6. PECR position for service messages and reminders, versus marketing.
7. The subject access and erasure procedure, and response times.
8. Redress scheme and complaints procedure wording in the footer.
9. Breach response plan and who is notified.
