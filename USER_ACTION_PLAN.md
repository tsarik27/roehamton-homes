# What you need to do to go live — owner's action plan

This plan is for the project owner, who does not need to be a software engineer. It lists everything **you** must create, buy, approve or decide before the platform can handle real buyers. The software side is built and tested. What remains depends on your accounts, your money, your legal decisions and approvals from other companies.

> **Honest status.** The platform runs today on your computer in **offline deterministic mode**. It uses rule-based agents, a local message outbox and built-in demo listings. **No real email, calendar, CRM, phone or AI provider has been connected yet.** That requires the credentials below, which only you can obtain. Each adapter has been tested against a local stand-in built from the provider's official documentation. None has been tested against a real account.

---

## The order to do things in

| Step | What | Mandatory before real customers? | Cost | Needs someone else's approval? |
|---|---|---|---|---|
| 1 | Decide who the legal "data controller" is and register with the ICO (section I) | **Yes** | ICO fee £52–£3,763 per year depending on size | No |
| 2 | Domain and hosting (section G) | **Yes** | Domain and server fees (monthly) | No |
| 3 | Production deployment, database and backups (section H) | **Yes** | Included in hosting | No |
| 4 | Security set-up: secrets, admin account, staff users (section I) | **Yes** | Free | No |
| 5 | Email: Microsoft 365 or Gmail (section B) | **Yes** | Your existing business email subscription | Your IT admin's consent |
| 6 | Real property listings you are authorised to use (section E) | **Yes** (demo listings must never be shown to the public) | Depends on CRM / feed | Your CRM supplier, possibly |
| 7 | Anthropic Claude API key (section A) | Strongly recommended (the system works without it, but with rule-based language understanding) | Pay per use | No |
| 8 | Calendar: Google or Outlook (section C) | Recommended | Included in email subscription | Your IT admin's consent |
| 9 | Agency-specific configuration (section J) | **Yes** | Free | No |
| 10 | Real CRM: Reapit, Alto or a generic webhook (section D) | Optional (the built-in CRM and CSV export work without it) | Partner fees may apply | **Yes**, the CRM provider must approve |
| 11 | Telephone and SMS: Twilio (section F) | Optional | Pay per use plus a number rental | Twilio regulatory approval for UK numbers |
| 12 | Legal review with your data protection adviser (section I) | **Yes** | Adviser's fees | Your adviser's sign-off |

**What you can test for free, today:** everything in "dry-run" mode (`INTEGRATIONS_DRY_RUN=true`). Requests are recorded on the Integrations page but nothing is sent. The Twilio trial, Google Cloud project and Microsoft Entra app registration are free to create.

**Where every secret goes:** in a file called `.env` next to the application on your server. Copy `.env.example`, which lists every variable name. Never email a secret, put it in chat, or commit it to source control. The dashboard only ever shows *whether* a secret is set, never its value.

---

## A. Anthropic Claude API key (the AI)

1. **Provider:** Anthropic.
2. **Why:** Claude understands free-text buyer messages much better than the built-in rules. For example, it understands "three hundred and ninety grand", which the offline mode gets wrong; this is a measured result in `reports/eval-offline-deterministic-*.json`. Claude can also write friendlier question emails. It still cannot invent prices, listings or viewing times: those always come from your data, and every Claude output is validated.
3. **Sign up:** https://console.anthropic.com/
4. **Free or paid:** paid per use (per token). Prices: https://www.anthropic.com/pricing. Once it is running, the **Agent activity** page shows the tokens actually used per agent, so you can watch real costs.
5. **Account:** an Anthropic Console organisation for your business. Add a payment method and set a monthly spend limit in the Console.
6. **Access to request:** none beyond a normal API key.
7. **Environment variables:** `ANTHROPIC_API_KEY`, optionally `CLAUDE_MODEL` (default `claude-opus-5-5`) and `LLM_MODE=claude` (this makes a missing key show as an error instead of quietly running offline).
8. **Where to find it:** Console, then **API keys**, then **Create key**. Copy it once.
9. **Where to put it:** `.env` on the server.
10. **Webhook:** none.
11. **How to test:**
    - Restart the app. The bar at the top of the dashboard must say **LIVE AI MODE**.
    - Run `npm run eval` on the server, or anywhere with the key set. It runs 19 realistic buyer messages through the agents and prints a score; compare it with the offline baseline (18/19).
    - Check **Agent activity** for token usage.
12. **Approval needed:** No. **Also do:** read Anthropic's commercial terms and data-processing terms (https://www.anthropic.com/legal/commercial-terms), and list Anthropic as a processor in your privacy notice (it already appears in the template).

---

## B. Email: Microsoft 365 *or* Gmail (choose one)

Buyers' emails must reach the platform, and its replies must leave from your real address.

### Option B1: Microsoft 365 (Exchange Online)
1. **Provider:** Microsoft (Entra ID and Microsoft Graph).
2. **Why:** sending replies from your shared sales mailbox, and receiving buyer emails automatically.
3. **Register the app:** https://entra.microsoft.com, then **App registrations**, then **New registration** (guide: https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app).
4. **Cost:** included in your Microsoft 365 subscription. A *shared mailbox* (e.g. `sales@yourdomain`) normally needs no extra licence; confirm with your Microsoft 365 admin.
5. **Account:** you need a Microsoft 365 **Global Administrator** (or someone who can grant admin consent).
6. **Permissions to grant (Application permissions, then "Grant admin consent"):**
   - `Mail.Send` and `Mail.Read`
   - `Calendars.ReadWrite`, only if you also use Outlook calendars (section C)
   - **Restrict the app to the sales mailbox only** with Exchange Online "RBAC for Applications". Microsoft's guide: https://learn.microsoft.com/en-us/graph/auth-limit-mailbox-access. Verify the restriction with the `Test-ServicePrincipalAuthorization` cmdlet that the guide describes; community reports disagree on edge cases, so test it.
7. **Environment variables:** `EMAIL_PROVIDER=microsoft_graph`, `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_MAILBOX` (e.g. `sales@yourdomain.co.uk`), `MS_WEBHOOK_CLIENT_STATE` (any long random text you make up).
8. **Where to find them:**
   - Tenant ID and Client ID: the app's **Overview** page.
   - Client secret: **Certificates & secrets**, then **New client secret**. Copy the *Value*, and note its expiry date in your calendar.
9. **Where to put them:** `.env`.
10. **Webhook:** none to configure by hand. Within a day of start-up, and every day after, the platform creates or renews a Graph subscription pointing to `https://<your-domain>/webhooks/microsoft-graph`. The site must be live on HTTPS first (section G). Docs: https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks
11. **How to test:**
    - First set `INTEGRATIONS_DRY_RUN=true`, restart, and open **Integrations**, then **Run health checks**. Microsoft 365 must show **OK** ("Mailbox … reachable").
    - Then set dry-run back to `false`. Send an email from a personal address to the sales mailbox. Within a minute it should appear under **Conversations**, and the reply should arrive in your personal inbox.
12. **Approval needed:** your own Microsoft 365 administrator's consent only.

### Option B2: Gmail (Google Workspace)
1. **Provider:** Google (Google Cloud and the Gmail API).
2. **Why:** same as B1.
3. **Set up:** https://console.cloud.google.com/
   - Create a project.
   - **Enable the Gmail API** (and the Google Calendar API if you use section C).
   - Configure the OAuth consent screen (https://developers.google.com/workspace/guides/configure-oauth-consent). Choose **Internal** user type if you have Google Workspace, so no Google verification is needed.
   - Create an OAuth client ID (https://developers.google.com/workspace/guides/create-credentials).
4. **Cost:** included in your Google Workspace subscription. A business Gmail address requires Google Workspace (paid).
5. **Account:** a Google Workspace admin, signed in as the sales mailbox when you generate the token.
6. **Scopes to request:** `https://www.googleapis.com/auth/gmail.send`, `https://www.googleapis.com/auth/gmail.modify` (to mark processed emails as read), and `https://www.googleapis.com/auth/calendar` if you use section C.
7. **Environment variables:** `EMAIL_PROVIDER=gmail`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_SENDER_EMAIL`.
8. **Where to find them:**
   - Client ID and secret: **APIs & Services**, then **Credentials**.
   - Refresh token: use Google's OAuth Playground (https://developers.google.com/oauthplayground/). Click the cog, tick "Use your own OAuth credentials", authorise the scopes above while signed in as the sales mailbox, and choose "Exchange authorization code for tokens".
   - **Important:** if the consent screen is left in **Testing** status, Google refresh tokens expire after **7 days**. Use an Internal app or move it to **In production**, then generate a new token.
9. **Where to put them:** `.env`.
10. **Webhook:** none. The platform checks the mailbox for unread messages every two minutes.
11. **How to test:** as in B1, using **Run health checks** and then a real test email.
12. **Approval needed:** none for Internal apps. External apps that use restricted Gmail scopes need Google verification, which can take weeks.

> **Also mandatory for either option:** set up SPF, DKIM and DMARC for your domain with your email provider so replies do not land in spam.

---

## C. Calendar: Google Calendar *or* Outlook

1. **Provider:** Google Calendar API, or Microsoft Graph (Outlook).
2. **Why:**
   - Before booking a viewing, the platform checks the negotiator's real calendar is free.
   - After booking, it adds the viewing to that calendar.
   - The platform's own diary still prevents double bookings within the platform.
3. **Set up:** the same app or project as section B (enable the Calendar API, or add `Calendars.ReadWrite`).
4. **Cost:** included in your subscription.
5. **Account:** each negotiator needs a calendar in your Microsoft 365 or Google Workspace.
6. **Permissions:** Microsoft `Calendars.ReadWrite` (Application), or the Google `calendar` scope.
7. **Environment variables:** `CALENDAR_PROVIDER=microsoft_graph` (reuses the `MS_*` values) or `CALENDAR_PROVIDER=google` (reuses the `GOOGLE_*` values, optionally `GOOGLE_CALENDAR_ID`).
8. **Where to find:** as in section B.
9. **Where to put:**
   - The variables go in `.env`.
   - Each negotiator's calendar address goes on the **Users** page, in the Negotiators table, under "External calendar id".
   - **Replace the two fictional demo negotiators with your real staff** (section J).
10. **Webhook:** none.
11. **How to test:** **Run health checks**. Then book a test viewing with the customer simulator. The **Viewing calendar** page should show sync status `synced`, and the event should appear in Outlook or Google Calendar.
12. **Approval needed:** your IT admin's consent.

---

## D. Real CRM: Reapit, Alto or generic webhook (optional)

The platform already has its own CRM: lead profiles, scoring, CSV export and printable reports. Connect an external CRM only if your negotiators work in one.

### D1. Generic webhook: works with any system that can receive signed JSON
- **Why:** pushes each qualified or updated lead to your own system, or to Zapier, Make or n8n, which can create the record in HubSpot, Salesforce and others.
- **Cost:** free on the platform side.
- **Variables:** `CRM_PROVIDER=webhook`, `CRM_WEBHOOK_URL`, `CRM_WEBHOOK_SECRET` (a long random value you choose and also give to the receiving system).
- **How the receiver must check messages:** compute HMAC-SHA256 of `timestamp + "." + body` with the secret, compare it with the `x-rh-signature` header, and reject timestamps (`x-rh-timestamp`) older than 5 minutes.
- **Test:** **Integrations**, then **Run health checks**. This sends a signed `ping` event.

### D2. Reapit Foundations
1. **Provider:** Reapit.
2. **Why:** creates a contact and a buying applicant in Reapit AgencyCloud for each qualified lead. It can also read your for-sale listings (section E).
3. **Register:** the developer portal (https://foundations-documentation.reapit.cloud/developer-portal; programme overview: https://reapit.com/foundations).
4. **Cost:** set by Reapit's partner and AppMarket terms; ask Reapit. No figure is assumed here.
5. **Account:** a Reapit developer account. Your agency must be a Reapit AgencyCloud customer.
6. **Access to request:**
   - Register an app with **client credentials** (machine-to-machine) access to contacts, applicants, negotiators and properties.
   - Submit the app for Reapit's review.
   - A Reapit **admin user at your agency installs it** from the AppMarket.
7. **Variables:** `CRM_PROVIDER=reapit`, `REAPIT_CLIENT_ID`, `REAPIT_CLIENT_SECRET`, `REAPIT_CUSTOMER_ID`, `REAPIT_OFFICE_ID`, `REAPIT_NEGOTIATOR_ID`.
8. **Where to find:**
   - Client ID and secret: the developer portal app page.
   - Customer, office and negotiator IDs: Reapit support or your AgencyCloud admin.
9. **Where:** `.env`.
10. **Webhook:** none required.
11. **Test:**
    - Use the Reapit **sandbox** customer first.
    - Run health checks.
    - Qualify a test lead and check the applicant in the sandbox.
    - **The field mapping is marked "unverified" in the code and must be checked in the sandbox before go-live.**
12. **Approval needed:** **Yes**: Reapit's app review, plus installation by your agency.

### D3. Alto (Zoopla)
- Alto's partner APIs are available only through Zoopla's partner programme (https://developers.zoopla.co.uk/docs/alto-apis-zoopla-apis).
- The adapter sends the lead to a configurable endpoint (`ALTO_API_BASE_URL`, `ALTO_API_KEY`, `ALTO_LEAD_PATH`). The real endpoint and field mapping **must be taken from the partner documentation you receive**; this is clearly marked as unverified.
- **Approval needed: yes**, acceptance into the partner programme.

---

## E. Real property listings and authorised access (mandatory before going public)

1. **Why:** the 16 built-in listings are **fictional DEMO DATA**. They are marked as such in every message and must never be shown to real buyers.
2. **Options:**
   - (a) your CRM's property API (Reapit: `PROPERTY_PROVIDER=reapit`, reusing the section D2 credentials)
   - (b) an agency-owned inventory feed (`PROPERTY_PROVIDER=json_feed`)
3. **Never** scrape Rightmove, Zoopla or OnTheMarket. Their terms forbid it, and the platform does not do it.
4. **Cost:** depends on your CRM supplier, or your web developer's work for a feed.
5. **Account:** whoever controls your listings data.
6. **Access:** read access to properties *you are instructed to sell*.
7. **Variables:** `PROPERTY_PROVIDER`, plus `PROPERTY_FEED_URL` and `PROPERTY_FEED_TOKEN` for a JSON feed, and `PROPERTY_SYNC_MINUTES` (default 60).
8. **Feed format** (if your web developer builds one): HTTPS, returning `{ "properties": [ … ] }` with fields `id, type (flat|maisonette|house), title, address, area, postcode_district (e.g. SW15), price, bedrooms, bathrooms, status (available|under_offer|sold_stc|withdrawn)` and optionally `description, features, tenure, epc, council_tax_band, viewing_windows`. Invalid entries are rejected and reported, never guessed.
9. **Where:** `.env`.
10. **Webhook:** none (the platform pulls the feed on a schedule).
11. **Test:**
    - **Property inventory**, then **Sync now**.
    - Real listings appear with source `agency_feed`, or `reapit`, and status "verified".
    - Listings that disappear from the feed are withdrawn automatically.
12. **Then remove the demo listings:** set each to `withdrawn`, or ask your developer to delete them. Check that no listing on the **Property inventory** page shows **DEMO DATA**.

**Also make sure listing text includes the material information required by NTSELAT guidance** (https://www.nationaltradingstandards.uk/news/full-material-information-guidance-published/). The platform only repeats what your data contains.

---

## F. Telephone and SMS: Twilio (optional)

1. **Provider:** Twilio.
2. **Why:** buyers can text the agency, or call, and their speech is turned into an enquiry. Buyers who prefer SMS get replies by text.
3. **Sign up:** https://www.twilio.com/try-twilio (Console: https://console.twilio.com).
4. **Cost:** pay per message and per minute, plus a monthly number rental (UK pricing: https://www.twilio.com/en-us/sms/pricing/gb). The free trial can only message phone numbers you have verified.
5. **Account:** a Twilio account upgraded from trial, plus a **UK phone number**.
6. **Approval:**
   - UK numbers need an approved **Regulatory Compliance bundle**: business name, registration and UK address (https://www.twilio.com/en-us/guidelines/gb/regulatory).
   - Approval is by Twilio and can take days.
7. **Variables:** `TELEPHONY_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` (e.g. `+44…`).
8. **Where to find:** Twilio Console home page (Account SID, Auth Token); your number under **Phone Numbers**.
9. **Where:** `.env`. Your `PUBLIC_BASE_URL` must exactly match your public HTTPS address, or every webhook will be rejected as unsigned.
10. **Webhooks** (Console, then your number's configuration):
    - **A message comes in:** `https://<your-domain>/webhooks/twilio/sms` (HTTP POST).
    - **A call comes in:** `https://<your-domain>/webhooks/twilio/voice` (HTTP POST).
11. **Test:**
    - Run health checks.
    - Text the number from your phone: a lead appears with channel `sms`.
    - Call it and speak an enquiry: a lead appears with channel `voice`, and staff get a "Phone enquiry received" alert.
12. **Also:** callers are told that the line transcribes what they say. Confirm this wording, and your call-handling notice, with your adviser.

---

## G. Domain and hosting (mandatory)

1. **Domain:** buy or use a domain from any registrar. Create a sub-domain such as `leads.youragency.co.uk`.
2. **Server:** a small Linux virtual server from any reputable UK or EU host. Start with 2 vCPU and 2–4 GB RAM, then grow based on monitoring. Choose a UK or EU region for data residency, and confirm this with your adviser.
3. **DNS:** create an **A record** for the sub-domain pointing at the server's IP address.
4. **HTTPS:** the included `docker-compose.yml` runs **Caddy**, which obtains and renews the certificate automatically (https://caddyserver.com/docs/automatic-https). Edit `Caddyfile` to replace `leads.example.co.uk` with your domain.
5. **Set** `PUBLIC_BASE_URL=https://leads.youragency.co.uk` in `.env`.
6. **Test:** open `https://leads.youragency.co.uk/readyz`. It must show `"ok":true`, and the browser padlock must be valid.

---

## H. Database and production deployment (mandatory)

Your technical helper runs these steps. Full detail is in `docs/DEPLOYMENT_GUIDE.md`.
1. Install Docker on the server. Copy the project there and create `.env` from `.env.example`.
2. Set `NODE_ENV=production`, plus the secrets in section I. The app **refuses to start** in production without HTTPS and the required secrets.
3. Run `docker compose up -d --build`. **The Docker setup was written but could not be tested on the development computer, because Docker was not installed. Test it on the server before announcing the service.**
4. The database is SQLite, stored in a Docker volume. That is suitable for one office and one server. A move to PostgreSQL for several servers or offices is prepared (`db/postgres/schema.sql`) but **not yet implemented**; see the deployment guide.
5. **Backups:**
   - Schedule `docker compose exec app node dist/cli.js backup` daily (cron). Backups are integrity-checked and the newest 14 are kept.
   - **Also copy the backups off the server**, for example to encrypted cloud storage.
   - Test a restore once (see the guide).
6. **Monitoring:** point an uptime monitor at `/readyz`. Logs are JSON on stdout: `docker compose logs -f app`.

---

## I. Security and privacy set-up (mandatory)

1. **Secrets:** generate `WEBHOOK_SIGNING_SECRET` and `UNSUBSCRIBE_SECRET`, each a long random value. Example: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. **First admin:**
   - Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12+ characters, letters and numbers) for the first start only, then remove them from `.env`.
   - Or run `docker compose exec app node dist/cli.js create-user --email you@agency.co.uk --name "Your Name" --role admin`.
3. **Staff accounts:**
   - Create one named account per person under **Users**. Never share accounts.
   - Roles:
     - **Viewer:** read only
     - **Negotiator:** approve shortlists, take over conversations, message buyers
     - **Manager:** also assign or close leads, export CSV, privacy actions
     - **Admin:** also users, settings and backups
4. **ICO registration:** pay the data protection fee (https://ico.org.uk/for-organisations/data-protection-fee/), between £52 and £3,763 a year depending on size, unless you are exempt. Use the ICO self-assessment to check.
5. **Privacy notice:** complete `public/privacy.html` (a template, with every [bracket] filled in). When the wording changes, update the setting "Version of the privacy notice". Every consent record stores the version shown.
6. **DPIA:** do a Data Protection Impact Assessment, because the system uses AI to process personal data (https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/data-protection-impact-assessments-dpias/).
7. **Data processing agreements:** have signed processor terms with your host, email provider, Anthropic, Twilio and your CRM supplier.
8. **Retention:** decide how long to keep closed leads and audit records. Set them in **Settings** (defaults: 365 and 730 days). Your anti-money-laundering record-keeping duties for buyers who proceed may require longer, so ask your adviser.
9. **Marketing (PECR):** new-listing emails go only to buyers who ticked the marketing box. Replies to an enquiry are service messages. Every email carries an unsubscribe link, and "STOP" works on SMS. Confirm this approach with your adviser (https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/).
10. **Data subject requests:** on a lead's page, a manager can **Export data** (subject access) or **Erase personal data** (erasure, which cannot be undone). Agree an internal procedure and response times.
11. **What the platform must not be used for:**
    - It never gives mortgage, legal or financial advice. Those questions are escalated to a person.
    - Offers, AML/ID checks and complaints stay with your staff.
    - Do not ask buyers for deposit amounts. The system records a deposit only if the buyer volunteers it.

> **Technical features are not legal compliance.** Have your data protection adviser and your redress scheme / compliance lead review the privacy notice, DPIA, retention periods, the AI disclosure and the marketing approach **before accepting real customers**.

---

## J. Agency-specific configuration (mandatory)

In **Settings** (admin):

| Setting | What to enter |
|---|---|
| Agency name | Your trading name, as it should appear in buyer emails |
| Footer | Remove the "demonstration system" wording. Add your legal name, address, redress scheme membership and a no-advice statement |
| Manager name | Who receives escalations |
| Shortlist approval | Keep **Yes** until you trust the matching (recommended for launch) |
| Stretch % | How far above budget an option may be, shown only with the buyer's permission |
| Follow-up timings and quiet hours | When reminders and feedback requests are sent |
| High-priority score threshold | When a lead becomes HIGH_PRIORITY (default 75) |
| Retention periods | From section I |

Also:
- **Negotiators:** on the **Users** page (Negotiators table), add your real staff with their calendar addresses, then set the two fictional demo negotiators (Amelia Hart and Daniel Mensah) to Active = No.
- **Market:** Roehampton (SW15) is configured. Adding another area is a configuration change in `src/config/markets.ts`.
- **Test the whole journey** with a colleague acting as a buyer, from your public form `https://<your-domain>/enquire.html` to a booked viewing, before announcing it.

---

## Checklist before the first real customer

- [ ] ICO fee paid; privacy notice completed and reviewed; DPIA done; processor agreements signed
- [ ] Live on HTTPS at your domain; `/readyz` OK; backups scheduled **and a restore tested**
- [ ] `NODE_ENV=production`; secrets set; demo admin not used; one named account per staff member
- [ ] Email connected (health check OK, a real test email answered); SPF, DKIM and DMARC set
- [ ] Real listings synchronised; **no DEMO DATA listings visible**; demo negotiators replaced
- [ ] Footer and agency name updated (no "demonstration" wording)
- [ ] Claude key added and **LIVE AI MODE** shown (recommended), or a conscious decision to run offline
- [ ] One complete end-to-end test with a colleague, from the public form to the follow-up
