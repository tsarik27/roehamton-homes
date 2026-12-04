import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, signedIn, inbound, FIRST_ENQUIRY, FULL_REPLY } from "./helpers.js";
import { createServer } from "../src/api/server.js";
import { hashPassword, verifyPassword, unsubscribeToken, verifyUnsubscribeToken } from "../src/security/auth.js";
import { loadConfig } from "../src/config/env.js";

const SECRET = "test-webhook-secret-0123456789";
const sign = (body: string, ts = Math.floor(Date.parse("2026-12-07T09:00:00Z") / 1000)) =>
  ({ ts: String(ts), sig: "sha256=" + crypto.createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex") });

describe("Authentication and sessions", () => {
  it("hashes passwords with scrypt and verifies them in constant time", () => {
    const h = hashPassword("correct-horse-42");
    expect(h).toMatch(/^scrypt\$/);
    expect(h).not.toContain("correct-horse-42");
    expect(verifyPassword("correct-horse-42", h)).toBe(true);
    expect(verifyPassword("wrong-horse-42", h)).toBe(false);
  });

  it("rejects weak passwords", () => {
    const app = makeApp();
    expect(() => app.users.create({ email: "a@b.test", name: "A", role: "admin", password: "short" })).toThrow(/12 characters/);
    expect(() => app.users.create({ email: "a@b.test", name: "A", role: "admin", password: "onlyletterslong" })).toThrow(/letters and numbers/);
  });

  it("requires sign-in for the API and sets a HttpOnly, SameSite=Strict session cookie", async () => {
    const app = makeApp();
    const http = request(createServer(app));
    expect((await http.get("/api/leads").set("x-requested-with", "rh-dashboard")).status).toBe(401);
    app.users.create({ email: "neg@agency.test", name: "Neg", role: "negotiator", password: "correct-horse-42" });
    const res = await http.post("/api/auth/login").send({ email: "neg@agency.test", password: "correct-horse-42" });
    expect(res.status).toBe(200);
    const cookie = res.headers["set-cookie"][0];
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(res.body.user.password_hash).toBeUndefined();
  });

  it("locks an account after 5 failed sign-ins", async () => {
    const app = makeApp();
    app.users.create({ email: "lock@agency.test", name: "L", role: "viewer", password: "correct-horse-42" });
    for (let i = 0; i < 5; i++) expect(() => app.users.login("lock@agency.test", "nope", {})).toThrow(/incorrect/);
    expect(() => app.users.login("lock@agency.test", "correct-horse-42", {})).toThrow(/Too many failed attempts/);
  });

  it("logout invalidates the session server-side", async () => {
    const app = makeApp();
    const http = await signedIn(app, "viewer");
    expect((await http.get("/api/leads")).status).toBe(200);
    await http.post("/api/auth/logout");
    expect((await http.get("/api/leads")).status).toBe(401);
  });
});

describe("Authorisation, CSRF and headers", () => {
  it("blocks state-changing requests without the CSRF header", async () => {
    const app = makeApp();
    const http = await signedIn(app, "admin");
    const res = await http.agent.post("/api/dev/reset").send({});
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/CSRF/);
  });

  it("enforces roles: viewers cannot approve, negotiators cannot export or manage users", async () => {
    const app = makeApp();
    const r = await inbound(app, "rbac@example.com", FIRST_ENQUIRY);
    await inbound(app, "rbac@example.com", FULL_REPLY);
    const approval = app.orchestrator.listApprovals("pending")[0];
    const viewer = await signedIn(app, "viewer");
    expect((await viewer.post(`/api/approvals/${approval.id}/decision`, { decision: "approved" })).status).toBe(403);
    expect((await viewer.get(`/api/workflows/${r.workflowId}`)).status).toBe(200);
    const neg = await signedIn(app, "negotiator");
    expect((await neg.get("/api/leads.csv")).status).toBe(403);
    expect((await neg.get("/api/users")).status).toBe(403);
    expect((await neg.put("/api/settings/agency.name", { value: "X" })).status).toBe(403);
    const mgr = await signedIn(app, "manager");
    expect((await mgr.get("/api/leads.csv")).status).toBe(200);
    expect((await mgr.post("/api/system/backup")).status).toBe(403);
  });

  it("sets security headers and hides the framework", async () => {
    const res = await request(createServer(makeApp())).get("/healthz");
    expect(res.headers["content-security-policy"]).toMatch(/default-src 'self'/);
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("rate-limits repeated sign-in attempts", async () => {
    const http = request(createServer(makeApp()));
    let limited = false;
    for (let i = 0; i < 25; i++) {
      const r = await http.post("/api/auth/login").send({ email: "x@agency.test", password: "nope-nope-42" });
      if (r.status === 429) { limited = true; break; }
    }
    expect(limited).toBe(true);
  });
});

describe("Webhook verification", () => {
  it("accepts a correctly signed inbound email and rejects bad, missing or replayed signatures", async () => {
    const app = makeApp(null, { env: { WEBHOOK_SIGNING_SECRET: SECRET } });
    const http = request(createServer(app));
    const body = JSON.stringify({ messageId: "<wh-1>", from: "hook@example.com", subject: "Hi", body: FIRST_ENQUIRY });
    const good = sign(body);
    const ok = await http.post("/webhooks/email/inbound").set("content-type", "application/json").set("x-rh-timestamp", good.ts).set("x-rh-signature", good.sig).send(body);
    expect(ok.status).toBe(202);
    const tampered = await http.post("/webhooks/email/inbound").set("content-type", "application/json").set("x-rh-timestamp", good.ts).set("x-rh-signature", good.sig).send(body.replace("Hi", "Ho"));
    expect(tampered.status).toBe(401);
    expect((await http.post("/webhooks/email/inbound").set("content-type", "application/json").send(body)).status).toBe(401);
    const old = sign(body, Math.floor(Date.parse("2026-12-07T08:00:00Z") / 1000));
    expect((await http.post("/webhooks/email/inbound").set("content-type", "application/json").set("x-rh-timestamp", old.ts).set("x-rh-signature", old.sig).send(body)).status).toBe(401);
  });

  it("refuses to accept webhooks when no signing secret is configured", async () => {
    const res = await request(createServer(makeApp())).post("/webhooks/email/inbound").send({});
    expect(res.status).toBe(503);
  });

  it("unsubscribe tokens are signed and cannot be forged", () => {
    const t = unsubscribeToken("s3cret-s3cret-s3cret", "CON-1");
    expect(verifyUnsubscribeToken("s3cret-s3cret-s3cret", t)).toBe("CON-1");
    expect(verifyUnsubscribeToken("s3cret-s3cret-s3cret", "CON-2." + t.split(".")[1])).toBeNull();
  });
});

describe("Production configuration safety", () => {
  it("refuses unsafe production settings", () => {
    expect(() => loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "http://x.test" })).toThrow(/https/);
    expect(() => loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://x.test", WEBHOOK_SIGNING_SECRET: SECRET, UNSUBSCRIBE_SECRET: SECRET, ENABLE_DEV_TOOLS: "true" })).toThrow(/ENABLE_DEV_TOOLS/);
    const ok = loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://x.test", WEBHOOK_SIGNING_SECRET: SECRET, UNSUBSCRIBE_SECRET: SECRET });
    expect(ok.devTools).toBe(false);
  });

  it("development tools and the simulator endpoint do not exist when dev tools are off", async () => {
    const app = makeApp(null, { config: { devTools: false } });
    const http = await signedIn(app, "admin");
    expect((await http.post("/api/dev/reset")).status).toBe(404);
    expect((await http.post("/api/dev/simulate-inbound", {})).status).toBe(404);
  });

  it("never exposes secrets through the API", async () => {
    const app = makeApp(null, { env: { ANTHROPIC_API_KEY: "sk-ant-test-should-not-leak", SLACK_WEBHOOK_URL: "https://hooks.slack.test/T/B/secret", STAFF_ALERTS: "slack" } });
    const http = await signedIn(app, "admin");
    const text = JSON.stringify((await http.get("/api/integrations")).body) + JSON.stringify((await http.get("/api/system/health")).body);
    expect(text).not.toContain("sk-ant-test-should-not-leak");
    expect(text).not.toContain("hooks.slack.test");
  });
});

describe("Negotiator management", () => {
  it("admins can add, rename and deactivate negotiators; inactive ones are not offered for viewings", async () => {
    const app = makeApp();
    const http = await signedIn(app, "admin");
    const created = await http.post("/api/calendar/negotiators", { name: "Real Person", email: "real.person@agency.test", phone: "020 7946 0000", calendarId: "real.person@agency.test" });
    expect(created.status).toBe(201);
    const upd = await http.patch(`/api/calendar/negotiators/NEG-01`, { name: "Renamed Negotiator", active: false });
    expect(upd.body).toMatchObject({ name: "Renamed Negotiator", active: 0 });
    expect(app.services.calendar.listNegotiators().map((n) => n.id)).not.toContain("NEG-01");
    const neg = await signedIn(app, "negotiator");
    expect((await neg.post("/api/calendar/negotiators", { name: "X", email: "x@agency.test", phone: "123" })).status).toBe(403);
  });
});

describe("Demo accounts (assessment mode)", () => {
  it("are available in demo mode and never in production", async () => {
    const { ensureDemoAccounts } = await import("../src/security/demo.js");
    const app = makeApp();
    expect(app.cfg.demoAccounts).toBe(true);
    expect(ensureDemoAccounts(app.users, app.cfg.DEMO_PASSWORD)).toHaveLength(3);
    expect(ensureDemoAccounts(app.users, app.cfg.DEMO_PASSWORD)).toHaveLength(0); // idempotent
    expect(app.users.login("negotiator@roehampton-homes.test", "RoehamptonDemo2026", {}).user.role).toBe("negotiator");
    const cfg = loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://x.test", WEBHOOK_SIGNING_SECRET: SECRET, UNSUBSCRIBE_SECRET: SECRET, DEMO_ACCOUNTS: "true" });
    expect(cfg.demoAccounts).toBe(false);
    const prod = makeApp(null, { config: { demoAccounts: false } });
    expect((await request(createServer(prod)).get("/public/config")).body.demoLogin).toBeNull();
  });
});
