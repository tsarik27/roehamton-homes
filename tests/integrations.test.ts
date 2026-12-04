import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeApp, inbound, outbound, toShortlistSent, FIRST_ENQUIRY, FULL_REPLY } from "./helpers.js";
import { signPayload } from "../src/integrations/crm-property.js";
import { twilioSignature } from "../src/integrations/telephony-alerts.js";
import { londonToRfc3339 } from "../src/integrations/email-calendar.js";

/**
 * Contract tests: each adapter is exercised against a local fake of the
 * provider's HTTP API (URLs, auth headers and payloads follow the official
 * documentation). No real network call is made and no real credentials exist.
 */
type Call = { url: string; method: string; headers: Record<string, string>; body: string };
function fakeFetch(handler: (c: Call, n: number) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const f = (async (url: any, init: any = {}) => {
    const c: Call = { url: String(url), method: init.method ?? "GET", headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])), body: String(init.body ?? "") };
    calls.push(c);
    const r = handler(c, calls.length);
    return new Response(r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json", ...(r.headers ?? {}) } });
  }) as typeof fetch & { calls: Call[] };
  f.calls = calls;
  return f;
}
const GRAPH_ENV = { EMAIL_PROVIDER: "microsoft_graph", MS_TENANT_ID: "tenant-1", MS_CLIENT_ID: "client-1", MS_CLIENT_SECRET: "secret-1", MS_MAILBOX: "sales@agency.test",
  MS_GRAPH_BASE_URL: "https://graph.test/v1.0", MS_LOGIN_BASE_URL: "https://login.test" };

describe("Microsoft 365 email (Microsoft Graph)", () => {
  it("gets an app token once and sends each queued message with POST /users/{mailbox}/sendMail", async () => {
    const f = fakeFetch((c) => c.url.includes("/oauth2/v2.0/token") ? { status: 200, body: { access_token: "tok-123", expires_in: 3600 } } : { status: 202 });
    const app = makeApp(null, { env: GRAPH_ENV, fetchImpl: f });
    expect(app.integrations.email.status()).toMatchObject({ id: "microsoft_graph_mail", mode: "live", missing: [] });
    const r = await inbound(app, "graph@example.com", FIRST_ENQUIRY);
    await app.jobs.runDue();
    const token = f.calls.filter((c) => c.url === "https://login.test/tenant-1/oauth2/v2.0/token");
    expect(token).toHaveLength(1);
    expect(token[0].body).toContain("grant_type=client_credentials");
    expect(token[0].body).toContain(encodeURIComponent("https://graph.microsoft.com/.default"));
    const send = f.calls.find((c) => c.url === "https://graph.test/v1.0/users/sales%40agency.test/sendMail")!;
    expect(send.headers.authorization).toBe("Bearer tok-123");
    const payload = JSON.parse(send.body);
    expect(payload.message.toRecipients[0].emailAddress.address).toBe("graph@example.com");
    expect(payload.message.body.content).toMatch(/To stop receiving messages/); // unsubscribe link added at delivery
    expect(outbound(app, r.workflowId!)[0]).toMatchObject({ status: "sent", provider: "microsoft_graph_mail" });
    expect(app.services.email.list({ workflowId: r.workflowId! })[0].from_addr).toBe("graph@example.com");
  });

  it("answers the Graph subscription validation handshake", async () => {
    const app = makeApp(null, { env: { ...GRAPH_ENV, MS_WEBHOOK_CLIENT_STATE: "state-xyz" } });
    const request = (await import("supertest")).default;
    const { createServer } = await import("../src/api/server.js");
    const res = await request(createServer(app)).post("/webhooks/microsoft-graph?validationToken=abc%20123").send({});
    expect(res.status).toBe(200);
    expect(res.text).toBe("abc 123");
    const bad = await request(createServer(app)).post("/webhooks/microsoft-graph").send({ value: [{ clientState: "wrong", resource: "x" }] });
    expect(bad.status).toBe(401);
  });

  it("retries provider errors; after the last attempt the message is FAILED and the manager is told", async () => {
    const f = fakeFetch((c) => c.url.includes("/token") ? { status: 200, body: { access_token: "t" } } : { status: 503, body: { error: { message: "Service unavailable" } } });
    const app = makeApp(null, { env: GRAPH_ENV, fetchImpl: f });
    const r = await inbound(app, "fail@example.com", FIRST_ENQUIRY);
    for (let i = 0; i < 8; i++) { await app.jobs.runDue(); app.clock.advanceMinutes(70); }
    const msg = outbound(app, r.workflowId!)[0];
    expect(msg.status).toBe("failed");
    expect(msg.last_error).toMatch(/HTTP 503/);
    expect((app.services.notifications.list() as any[]).some((n) => n.title === "Message delivery failed")).toBe(true);
    expect(app.orchestrator.get(r.workflowId!).state).toBe("AWAITING_CUSTOMER_INFO"); // the journey itself is not lost
  });

  it("honours 429 Retry-After and then succeeds", async () => {
    const f = fakeFetch((c, n) => c.url.includes("/token") ? { status: 200, body: { access_token: "t" } } : n === 2 ? { status: 429, headers: { "retry-after": "1" } } : { status: 202 });
    const app = makeApp(null, { env: GRAPH_ENV, fetchImpl: f });
    const r = await inbound(app, "rl@example.com", FIRST_ENQUIRY);
    await app.jobs.runDue();
    expect(outbound(app, r.workflowId!)[0].status).toBe("sent");
    expect((app.db.prepare("SELECT status FROM integration_events WHERE operation='send_mail' ORDER BY id").all() as any[]).map((e) => e.status)).toEqual(["retry", "ok"]);
  });

  it("dry-run mode records the request but sends nothing and never reports it as sent", async () => {
    const f = fakeFetch(() => ({ status: 500 }));
    const app = makeApp(null, { env: { ...GRAPH_ENV, INTEGRATIONS_DRY_RUN: "true" }, fetchImpl: f });
    const r = await inbound(app, "dry@example.com", FIRST_ENQUIRY);
    await app.jobs.runDue();
    expect(f.calls.filter((c) => c.url.includes("sendMail"))).toHaveLength(0);
    expect(outbound(app, r.workflowId!)[0].status).toBe("dry_run");
    expect(app.integrations.email.status().mode).toBe("dry_run");
  });

  it("reports NOT CONFIGURED when selected without credentials and fails delivery loudly", async () => {
    const app = makeApp(null, { env: { EMAIL_PROVIDER: "microsoft_graph" } });
    const s = app.integrations.email.status();
    expect(s.mode).toBe("not_configured");
    expect(s.missing).toEqual(["MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_MAILBOX"]);
    await inbound(app, "nc@example.com", FIRST_ENQUIRY);
    await app.jobs.runDue();
    expect(app.jobs.list({ kind: "deliver_message" })[0].last_error).toMatch(/not configured/i);
  });
});

describe("Gmail and Google Calendar", () => {
  const G = { GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsec", GOOGLE_REFRESH_TOKEN: "grefresh", GOOGLE_SENDER_EMAIL: "sales@agency.test",
    GOOGLE_TOKEN_URL: "https://oauth.test/token", GMAIL_BASE_URL: "https://gmail.test/gmail/v1", GOOGLE_CALENDAR_BASE_URL: "https://gcal.test/calendar/v3" };

  it("sends an RFC 2822 message via users.messages.send using a refreshed token", async () => {
    const f = fakeFetch((c) => c.url.includes("oauth.test") ? { status: 200, body: { access_token: "g-tok" } } : { status: 200, body: { id: "gm-1" } });
    const app = makeApp(null, { env: { ...G, EMAIL_PROVIDER: "gmail" }, fetchImpl: f });
    const r = await inbound(app, "gm@example.com", FIRST_ENQUIRY);
    await app.jobs.runDue();
    expect(f.calls[0].body).toContain("grant_type=refresh_token");
    const send = f.calls.find((c) => c.url === "https://gmail.test/gmail/v1/users/me/messages/send")!;
    const raw = Buffer.from(JSON.parse(send.body).raw, "base64url").toString("utf8");
    expect(raw).toMatch(/^From: sales@agency.test\r\nTo: gm@example.com\r\nSubject: A few quick questions/);
    expect(outbound(app, r.workflowId!)[0]).toMatchObject({ status: "sent", provider_message_id: "gm-1" });
  });

  it("checks Google free/busy before booking: a busy external calendar is treated as a conflict", async () => {
    let busy = true;
    const f = fakeFetch((c) => {
      if (c.url.includes("oauth.test")) return { status: 200, body: { access_token: "g" } };
      if (c.url.endsWith("/freeBusy")) { const id = JSON.parse(c.body).items[0].id; return { status: 200, body: { calendars: { [id]: { busy: busy ? [{ start: "x", end: "y" }] : [] } } } }; }
      if (c.url.includes("/events")) return { status: 200, body: { id: "gcal-ev-1" } };
      return { status: 404 };
    });
    const app = makeApp(null, { env: { ...G, CALENDAR_PROVIDER: "google" }, fetchImpl: f });
    const wfId = await toShortlistSent(app, "cal@example.com");
    await inbound(app, "cal@example.com", "Option 1");
    expect(outbound(app, wfId).at(-1)!.subject).toBe("Updated viewing times"); // external calendar said busy
    busy = false;
    await inbound(app, "cal@example.com", "Option 1");
    expect(app.orchestrator.get(wfId).state).toBe("VIEWING_BOOKED");
    const fb = JSON.parse(f.calls.find((c) => c.url.endsWith("/freeBusy"))!.body);
    expect(fb.timeZone).toBe("Europe/London");
    expect(fb.timeMin).toMatch(/^2026-12-\d\dT\d\d:\d\d:00\+00:00$/); // GMT in December
    await app.jobs.runDue();
    const ev = app.services.calendar.listEvents({ workflowId: wfId })[0];
    expect(ev).toMatchObject({ sync_status: "synced", external_event_id: "gcal-ev-1", external_provider: "google_calendar" });
  });

  it("converts London wall-clock time to the correct UTC offset in summer and winter", () => {
    expect(londonToRfc3339("2026-12-12T10:00")).toBe("2026-12-12T10:00:00+00:00");
    expect(londonToRfc3339("2026-07-12T10:00")).toBe("2026-07-12T10:00:00+01:00");
  });
});

describe("CRM synchronisation", () => {
  it("pushes qualified leads to a generic CRM webhook with a verifiable HMAC signature", async () => {
    const f = fakeFetch(() => ({ status: 200, body: { id: "ext-42" } }));
    const app = makeApp(null, { env: { CRM_PROVIDER: "webhook", CRM_WEBHOOK_URL: "https://crm.test/hook", CRM_WEBHOOK_SECRET: "crm-secret-0123456789" }, fetchImpl: f });
    await inbound(app, "crm@example.com", FIRST_ENQUIRY, { fromName: "Casey CRM" });
    await inbound(app, "crm@example.com", FULL_REPLY);
    await app.jobs.runDue();
    const posts = f.calls.filter((c) => c.url === "https://crm.test/hook");
    expect(posts.length).toBeGreaterThan(0);
    const p = posts[0];
    expect(p.headers["x-rh-signature"]).toBe(signPayload("crm-secret-0123456789", p.headers["x-rh-timestamp"], p.body));
    const body = JSON.parse(p.body);
    expect(body.event).toBe("lead.updated");
    expect(body.lead.profile.fullName).toBe("Casey CRM");
    expect(body.lead.conversation).toBeUndefined(); // message bodies are not pushed to third parties
    expect((app.audit.list() as any[]).some((a) => a.action === "crm_synced")).toBe(true);
  });

  it("an external CRM outage never blocks the buyer journey (sync is retried in the background)", async () => {
    const f = fakeFetch(() => ({ status: 500, body: { message: "CRM down" } }));
    const app = makeApp(null, { env: { CRM_PROVIDER: "webhook", CRM_WEBHOOK_URL: "https://crm.test/hook", CRM_WEBHOOK_SECRET: "crm-secret-0123456789" }, fetchImpl: f });
    const r = await inbound(app, "crmdown@example.com", FIRST_ENQUIRY);
    await inbound(app, "crmdown@example.com", FULL_REPLY);
    await app.jobs.runDue();
    expect(app.orchestrator.get(r.workflowId!).state).toBe("AWAITING_APPROVAL");
    const job = app.jobs.list({ kind: "crm_sync" })[0];
    expect(job.status).toBe("pending"); // scheduled for retry
    expect(job.last_error).toMatch(/HTTP 500/);
  });

  it("Reapit adapter uses client-credentials and the documented Platform API headers", async () => {
    const f = fakeFetch((c) => c.url.includes("/token") ? { status: 200, body: { access_token: "r-tok" } }
      : { status: 201, headers: { location: c.url.endsWith("/contacts") ? "https://platform.test/contacts/RPC-1" : "https://platform.test/applicants/RPA-9" } });
    const app = makeApp(null, { env: { CRM_PROVIDER: "reapit", REAPIT_CLIENT_ID: "rid", REAPIT_CLIENT_SECRET: "rsec", REAPIT_CUSTOMER_ID: "SBOX", REAPIT_OFFICE_ID: "OF1", REAPIT_NEGOTIATOR_ID: "NG1",
      REAPIT_TOKEN_URL: "https://connect.test/token", REAPIT_API_BASE_URL: "https://platform.test" }, fetchImpl: f });
    expect(app.integrations.crm.status().verification).toBe("unverified_mapping");
    await inbound(app, "reapit@example.com", FIRST_ENQUIRY, { fromName: "Riley Reapit" });
    await inbound(app, "reapit@example.com", FULL_REPLY);
    await app.jobs.runDue();
    const tok = f.calls.find((c) => c.url === "https://connect.test/token")!;
    expect(tok.headers.authorization).toBe("Basic " + Buffer.from("rid:rsec").toString("base64"));
    const contact = f.calls.find((c) => c.url === "https://platform.test/contacts")!;
    expect(contact.headers["reapit-customer"]).toBe("SBOX");
    expect(contact.headers["api-version"]).toBe("2020-01-31");
    expect(JSON.parse(contact.body)).toMatchObject({ forename: "Riley", surname: "Reapit", email: "reapit@example.com" });
    const applicant = JSON.parse(f.calls.find((c) => c.url === "https://platform.test/applicants")!.body);
    expect(applicant).toMatchObject({ marketingMode: "buying", buying: { priceTo: 400000 }, related: [{ associatedId: "RPC-1", associatedType: "contact" }] });
  });
});

describe("Staff alerts (Slack / Teams)", () => {
  it("fans escalations out to Slack and Teams with the documented payload shapes", async () => {
    const f = fakeFetch(() => ({ status: 200, body: "ok" }));
    const app = makeApp(null, { env: { STAFF_ALERTS: "dashboard,slack,teams", SLACK_WEBHOOK_URL: "https://hooks.slack.test/x", TEAMS_WEBHOOK_URL: "https://teams.test/wf" }, fetchImpl: f });
    await inbound(app, "alert@example.com", "I want to put in an offer on the flat at Heathview Court");
    await app.jobs.runDue();
    const slack = JSON.parse(f.calls.find((c) => c.url === "https://hooks.slack.test/x")!.body);
    expect(slack.text).toMatch(/Human attention needed/);
    const teams = JSON.parse(f.calls.find((c) => c.url === "https://teams.test/wf")!.body);
    expect(teams.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
  });
});

describe("Authorised property inventory feed", () => {
  it("imports valid listings, rejects invalid ones, and withdraws listings that disappear", async () => {
    let items: any[] = [
      { id: "AG-100", type: "flat", title: "2 bed flat", address: "1 Example Road, London SW15 5AA", area: "Roehampton Lane", postcode_district: "SW15", price: 390000, bedrooms: 2, bathrooms: 1, status: "available" },
      { id: "AG-101", type: "house", title: "3 bed house", address: "2 Example Road, London SW15 5AB", area: "Roehampton Village", postcode_district: "SW15", price: 720000, bedrooms: 3, bathrooms: 2, status: "available" },
      { id: "bad id", type: "castle", price: -1 },
    ];
    const f = fakeFetch(() => ({ status: 200, body: { properties: items } }));
    const app = makeApp(null, { env: { PROPERTY_PROVIDER: "json_feed", PROPERTY_FEED_URL: "https://feed.test/listings", PROPERTY_FEED_TOKEN: "feed-token" }, fetchImpl: f });
    app.jobs.enqueue("property_sync");
    await app.jobs.runDue();
    expect(f.calls[0].headers.authorization).toBe("Bearer feed-token");
    const p = app.services.properties.get("AG-100");
    expect(p).toMatchObject({ source: "agency_feed", verification_status: "verified", is_demo: 0, status: "available" });
    const sync = (app.audit.list() as any[]).find((a) => a.action === "property_sync");
    expect(JSON.parse(sync.output)).toMatchObject({ upserted: 2, withdrawn: 0, rejected: 1 });
    items = items.slice(0, 1);
    app.jobs.enqueue("property_sync", { dedupeKey: "second" });
    await app.jobs.runDue();
    expect(app.services.properties.get("AG-101")).toMatchObject({ status: "withdrawn", verification_status: "stale" });
  });
});

describe("Twilio SMS", () => {
  it("sends SMS with the Messages API form contract and validates webhook signatures", async () => {
    const f = fakeFetch(() => ({ status: 201, body: { sid: "SM123" } }));
    const app = makeApp(null, { env: { TELEPHONY_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tw-token", TWILIO_FROM_NUMBER: "+447700900000", TWILIO_API_BASE_URL: "https://twilio.test" }, fetchImpl: f });
    const r = await app.integrations.sms.send("+447700900123", "Hello");
    expect(r.sid).toBe("SM123");
    const c = f.calls[0];
    expect(c.url).toBe("https://twilio.test/2010-04-01/Accounts/AC1/Messages.json");
    expect(c.headers.authorization).toBe("Basic " + Buffer.from("AC1:tw-token").toString("base64"));
    expect(new URLSearchParams(c.body).get("To")).toBe("+447700900123");
    const params = { From: "+447700900123", Body: "hi" };
    const url = "https://example.test/webhooks/twilio/sms";
    const expected = crypto.createHmac("sha1", "tw-token").update(url + "Bodyhi" + "From+447700900123").digest("base64");
    expect(twilioSignature("tw-token", url, params)).toBe(expected);
    expect(app.integrations.sms.validateSignature(url, params, expected)).toBe(true);
    expect(app.integrations.sms.validateSignature(url, { ...params, Body: "tampered" }, expected)).toBe(false);
  });
});
