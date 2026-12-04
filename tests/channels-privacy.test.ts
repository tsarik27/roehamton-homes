import { describe, expect, it } from "vitest";
import request from "supertest";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeApp, inbound, outbound, signedIn, FIRST_ENQUIRY } from "./helpers.js";
import { createServer } from "../src/api/server.js";
import { twilioSignature } from "../src/integrations/telephony-alerts.js";
import { unsubscribeToken } from "../src/security/auth.js";
import { migrate } from "../src/db/database.js";

describe("Website enquiry form (public)", () => {
  it("creates a lead, records consent, and is idempotent per Idempotency-Key", async () => {
    const app = makeApp();
    const http = request(createServer(app));
    const form = { name: "Fran Form", email: "fran@example.com", phone: "07700 900456", message: "2 bed flat in Roehampton, up to £400k", preferredContactMethod: "phone", marketingConsent: true, privacyAck: true };
    const r1 = await http.post("/public/enquiry").set("idempotency-key", "abc-123").send(form);
    expect(r1.status).toBe(202);
    const r2 = await http.post("/public/enquiry").set("idempotency-key", "abc-123").send(form);
    expect(r2.body.status).toBe("duplicate");
    const c = app.services.crm.findContactByEmail("fran@example.com")!;
    expect(c).toMatchObject({ name: "Fran Form", preferred_contact_method: "phone", marketing_consent: 1, phone_normalised: "07700900456" });
    expect(app.services.crm.listLeads()).toHaveLength(1);
    const consents = app.db.prepare("SELECT purpose, granted, wording_version FROM consents WHERE contact_id = ?").all(c.id) as any[];
    expect(consents).toEqual([{ purpose: "marketing_emails", granted: 1, wording_version: "draft-2026-12" }]);
  });

  it("validates input: privacy acknowledgement required, bad email rejected, honeypot rejected", async () => {
    const http = request(createServer(makeApp()));
    expect((await http.post("/public/enquiry").send({ name: "A", email: "a@example.com", message: "hello there" })).status).toBe(400);
    expect((await http.post("/public/enquiry").send({ name: "A", email: "nope", message: "hello there", privacyAck: true })).status).toBe(400);
    expect((await http.post("/public/enquiry").send({ name: "A", email: "a@example.com", message: "hello there", privacyAck: true, website: "spam.example" })).status).toBe(400);
  });
});

describe("Web chat", () => {
  it("starts a persistent conversation, continues it by token, and recovers it later", async () => {
    const app = makeApp();
    const http = request(createServer(app));
    const start = await http.post("/public/chat/start").send({ name: "Charlie Chat", email: "charlie@example.com", message: "Hi, 2 bed flat up to £400,000 please", privacyAck: true });
    expect(start.status).toBe(202);
    const token = start.body.token;
    expect(token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    await app.jobs.runDue();
    const history = await http.get(`/public/chat/${token}/messages`);
    expect(history.body.messages[0]).toMatchObject({ from: "you" });
    expect(history.body.messages[1].from).toBe("agency");
    const more = await http.post(`/public/chat/${token}/messages`).send({ message: "Flat or house, cash buyer, within 3 months, Saturdays" });
    expect(more.status).toBe(202);
    const wf = app.orchestrator.workflowForChatToken(token);
    expect(wf.channel).toBe("web_chat");
    expect(wf.state).toBe("AWAITING_APPROVAL");
    expect((await http.get("/public/chat/not-a-real-token/messages")).status).toBe(404);
    // The stored value is a hash: the raw token is not in the database
    expect(JSON.stringify(app.db.prepare("SELECT chat_token_hash FROM workflows").all())).not.toContain(token);
  });

  it("shows a person's messages when a negotiator takes over the chat", async () => {
    const app = makeApp();
    const pub = request(createServer(app));
    const { body } = await pub.post("/public/chat/start").send({ name: "Taylor Chat", email: "tchat@example.com", message: "Looking for a 2 bed flat in Roehampton", privacyAck: true });
    const wf = app.orchestrator.workflowForChatToken(body.token);
    const staff = await signedIn(app, "negotiator");
    await staff.post(`/api/workflows/${wf.id}/takeover`);
    await staff.post(`/api/workflows/${wf.id}/message`, { subject: "Hello", body: "Hi, I'm Amelia - happy to help personally." });
    const h = await pub.get(`/public/chat/${body.token}/messages`);
    expect(h.body.humanInControl).toBe(true);
    expect(h.body.messages.at(-1)).toMatchObject({ from: "agency", humanWritten: true });
  });
});

describe("Telephone (Twilio webhooks)", () => {
  const env = { TELEPHONY_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tw-token", TWILIO_FROM_NUMBER: "+447700900000", PUBLIC_BASE_URL: "https://agency.test" };
  const signed = (pathname: string, params: Record<string, string>) => twilioSignature("tw-token", `https://agency.test${pathname}`, params);

  it("turns an inbound SMS into a phone-identified lead; unsigned requests are rejected", async () => {
    const app = makeApp(null, { env });
    const http = request(createServer(app));
    const params = { From: "+447700900789", Body: "Hi, looking for a 3 bed house in Roehampton up to £700k", MessageSid: "SM1" };
    expect((await http.post("/webhooks/twilio/sms").type("form").send(params)).status).toBe(401);
    const ok = await http.post("/webhooks/twilio/sms").type("form").set("x-twilio-signature", signed("/webhooks/twilio/sms", params)).send(params);
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("<Response>");
    const contact = app.services.crm.findContactsByPhone("07700 900789")[0];
    expect(contact.email).toBe("phone-07700900789@sms.invalid");
    expect(contact.preferred_contact_method).toBe("sms");
    expect(app.services.crm.listLeads()).toHaveLength(1);
  });

  it("answers calls with a disclosed speech-capture prompt and records the transcript as an enquiry", async () => {
    const app = makeApp(null, { env });
    const http = request(createServer(app));
    const v = { From: "+447700900111", CallSid: "CA1" };
    const welcome = await http.post("/webhooks/twilio/voice").type("form").set("x-twilio-signature", signed("/webhooks/twilio/voice", v)).send(v);
    expect(welcome.text).toMatch(/transcribes what you say/);
    expect(welcome.text).toMatch(/<Gather input="speech"/);
    const g = { From: "+447700900111", CallSid: "CA1", SpeechResult: "I'm looking for a two bedroom flat with a budget of 400 thousand pounds" };
    const done = await http.post("/webhooks/twilio/voice/gather").type("form").set("x-twilio-signature", signed("/webhooks/twilio/voice/gather", g)).send(g);
    expect(done.text).toMatch(/text message/);
    expect(app.services.email.list({ direction: "inbound" })[0]).toMatchObject({ channel: "voice" });
    expect((app.services.notifications.list() as any[]).some((n) => n.title === "Phone enquiry received")).toBe(true);
  });
});

describe("Unsubscribe link (PECR)", () => {
  it("GET shows a confirmation (link scanners cannot unsubscribe); POST opts out", async () => {
    const app = makeApp();
    const r = await inbound(app, "unsub@example.com", FIRST_ENQUIRY);
    const contact = app.services.crm.findContactByEmail("unsub@example.com")!;
    const http = request(createServer(app));
    const t = unsubscribeToken(app.unsubscribeSecret, contact.id);
    const page = await http.get(`/public/unsubscribe?t=${encodeURIComponent(t)}`);
    expect(page.text).toMatch(/Yes, unsubscribe me/);
    expect(app.services.crm.getContact(contact.id).opted_out_at).toBeNull();
    await http.post("/public/unsubscribe").type("form").send({ t });
    expect(app.services.crm.getContact(contact.id).opted_out_at).not.toBeNull();
    expect(app.orchestrator.get(r.workflowId!).state).toBe("CLOSED");
    expect((await http.post("/public/unsubscribe").type("form").send({ t: "CON-x.forged" })).status).toBe(400);
  });
});

describe("Privacy: subject access, erasure, retention", () => {
  it("exports everything held about a buyer", async () => {
    const app = makeApp();
    await inbound(app, "sar@example.com", FIRST_ENQUIRY, { fromName: "Sam Access" });
    const c = app.services.crm.findContactByEmail("sar@example.com")!;
    const http = await signedIn(app, "manager");
    const res = await http.get(`/api/contacts/${c.id}/export`);
    expect(res.status).toBe(200);
    expect(res.body.contact.name).toBe("Sam Access");
    expect(res.body.messages.length).toBeGreaterThanOrEqual(2);
    expect(res.body.leads).toHaveLength(1);
  });

  it("erasure anonymises personal data, cancels tasks, keeps suppression, and needs explicit confirmation", async () => {
    const app = makeApp();
    const r = await inbound(app, "erase@example.com", FIRST_ENQUIRY, { fromName: "Eddie Erase" });
    const c = app.services.crm.findContactByEmail("erase@example.com")!;
    const http = await signedIn(app, "manager");
    expect((await http.post(`/api/contacts/${c.id}/erase`, { reason: "request" })).status).toBe(400); // no confirm
    const res = await http.post(`/api/contacts/${c.id}/erase`, { reason: "Erasure request 2026-12-07", confirm: "ERASE" });
    expect(res.status).toBe(200);
    const after = app.services.crm.getContact(c.id);
    expect(after.name).toBeNull();
    expect(after.email).toMatch(/^erased-[0-9a-f]{32}@erased\.invalid$/);
    expect(JSON.stringify(app.db.prepare("SELECT * FROM emails").all())).not.toContain("erase@example.com");
    expect(JSON.stringify(app.db.prepare("SELECT * FROM emails").all())).not.toContain("two-bedroom");
    expect(app.jobs.list({ workflowId: r.workflowId!, status: "pending" })).toHaveLength(0);
    expect(app.privacy.isSuppressed("erase@example.com")).toBe(true);
    expect(app.services.crm.findContactByEmail("erase@example.com")).toBeNull();
  });

  it("retention purge anonymises leads closed longer than the retention period", async () => {
    const app = makeApp();
    const r = await inbound(app, "old@example.com", FIRST_ENQUIRY);
    await app.orchestrator.close(r.workflowId!, "Mgr", "No longer looking");
    app.clock.advanceMinutes(60 * 24 * 366);
    const out = app.privacy.purgeExpired();
    expect(out.contactsAnonymised).toBe(1);
    expect(app.services.crm.findContactByEmail("old@example.com")).toBeNull();
  });
});

describe("Database migrations", () => {
  it("upgrades a v1 prototype database in place and maps old lead stages to the new statuses", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rh-mig-")), "old.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE contacts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, phone TEXT, source TEXT NOT NULL, marketing_consent INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE leads (id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, stage TEXT NOT NULL, requirements TEXT NOT NULL DEFAULT '{}', assigned_negotiator_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO contacts VALUES ('C1','a@example.com','A',NULL,'email',0,'t','t');
      INSERT INTO leads VALUES ('L1','C1','viewing_booked','{}',NULL,'t','t');`);
    const ran = migrate(old);
    expect(ran).toEqual([1, 2]);
    expect((old.prepare("SELECT status FROM leads WHERE id='L1'").get() as any).status).toBe("VIEWING_BOOKED");
    expect(migrate(old)).toEqual([]); // idempotent
    expect(() => old.exec("INSERT INTO leads (id,contact_id,status,created_at,updated_at) VALUES ('L2','C1','NEW','t','t')")).toThrow(/UNIQUE/); // one open lead per contact
    old.close();
  });
});
