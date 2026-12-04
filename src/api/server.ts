import express, { type Request, type Response, type NextFunction } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { AppContainer } from "../app.js";
import { AppError } from "../shared/errors.js";
import { json } from "../db/database.js";
import { describeConfig } from "../config/env.js";
import { LEAD_STATUSES } from "../core/crm.js";
import { rankProperties, typesFor } from "../agents/agents.js";
import { BuyerRequirements, EMPTY_REQUIREMENTS } from "../shared/types.js";
import {
  authenticate, rateLimit, readCookie, requireCsrfHeader, requireRole, securityHeaders, sessionCookie, SESSION_COOKIE,
  verifySignedWebhook, verifyUnsubscribeToken, ROLES,
} from "../security/auth.js";
import { twimlSay, twimlVoiceWelcome } from "../integrations/telephony-alerts.js";
import { normalisePhone } from "../core/crm.js";
import { getMarket } from "../config/markets.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function body<T>(schema: z.ZodType<T>, req: Request): T {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) throw new AppError("VALIDATION_ERROR", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), r.error.issues);
  return r.data;
}
const p = (req: Request, k: string) => String(req.params[k]);
const q = (req: Request, k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : undefined);
const who = (req: Request) => req.auth!.user.name;
const auditRows = (rows: any[]) => rows.map((r) => ({ ...r, input: json.parse(r.input, null), output: json.parse(r.output, null) }));

export function createServer(app: AppContainer) {
  const { orchestrator: orch, services: s, audit, faults, db, cfg, users, leads, jobs, integrations, privacy, settings } = app;
  const server = express();
  server.disable("x-powered-by");
  if (cfg.TRUST_PROXY) server.set("trust proxy", 1);
  server.use(securityHeaders(cfg.isProduction));
  const keepRaw = (req: Request, _res: Response, buf: Buffer) => { req.rawBody = buf; };
  server.use(express.json({ limit: "200kb", verify: keepRaw }));
  server.use(express.urlencoded({ extended: false, limit: "100kb", verify: keepRaw }));
  server.use(authenticate(users));

  /* ============================== Health ============================== */
  server.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  server.get("/readyz", (_req, res) => {
    try {
      db.prepare("SELECT 1").get();
      const v = (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v;
      res.json({ ok: true, schemaVersion: v, aiMode: app.runner.mode });
    } catch (e) { res.status(503).json({ ok: false, error: (e as Error).message }); }
  });

  /* ======================= Public (no sign-in) ======================= */
  const pub = express.Router();
  pub.use(rateLimit({ name: "public", windowMs: 60_000, max: 30 }));
  const PrivacyAck = z.literal(true, { message: "Please confirm you have read the privacy notice" });
  pub.get("/config", (_req, res) => {
    res.json({ agencyName: settings.get("agency.name"), privacyNoticeVersion: settings.get("privacy.noticeVersion"), market: settings.get("market.active"),
      // Demo mode only: lets the sign-in page show the documented demo accounts. Always false in production.
      demoLogin: cfg.demoAccounts ? { accounts: ["admin@roehampton-homes.test", "manager@roehampton-homes.test", "negotiator@roehampton-homes.test"], passwordHint: cfg.DEMO_PASSWORD === "RoehamptonDemo2026" ? "RoehamptonDemo2026 (documented demo password)" : "set by DEMO_PASSWORD on this server" } : null });
  });
  pub.post("/enquiry", async (req, res) => {
    const b = body(z.object({
      name: z.string().trim().min(1).max(120), email: z.string().email().max(254), phone: z.string().max(40).optional(),
      message: z.string().trim().min(5).max(5000), preferredContactMethod: z.enum(["email", "phone", "sms"]).default("email"),
      marketingConsent: z.boolean().default(false), privacyAck: PrivacyAck, website: z.string().max(0).optional(), // honeypot
    }), req);
    const key = (req.get("idempotency-key") ?? crypto.randomUUID()).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 80);
    const r = await orch.handleInbound({ messageId: `<form-${key}@website>`, from: b.email, fromName: b.name, fromPhone: b.phone, subject: "Website enquiry", body: b.message,
      channel: "website_form", preferredContactMethod: b.preferredContactMethod, marketingConsent: b.marketingConsent });
    res.status(r.status === "duplicate" ? 200 : 202).json({ ok: true, status: r.status, message: "Thank you - we have received your enquiry and will reply shortly." });
  });
  pub.post("/chat/start", async (req, res) => {
    const b = body(z.object({ name: z.string().trim().min(1).max(120), email: z.string().email().max(254), message: z.string().trim().min(2).max(3000), privacyAck: PrivacyAck }), req);
    const r = await orch.handleInbound({ messageId: `<chat-${crypto.randomUUID()}@web>`, from: b.email, fromName: b.name, subject: "Web chat", body: b.message, channel: "web_chat", preferredContactMethod: "web_chat" });
    if (!r.chatToken) {
      // Returning customer with an open conversation: continue it in chat by issuing a fresh token.
      if (!r.workflowId) throw new AppError("INVALID_STATE", "Could not start the conversation");
      const token = crypto.randomBytes(24).toString("base64url");
      db.prepare("UPDATE workflows SET chat_token_hash = ?, channel = 'web_chat' WHERE id = ?").run(crypto.createHash("sha256").update(token).digest("hex"), r.workflowId);
      res.status(202).json({ token }); return;
    }
    res.status(202).json({ token: r.chatToken });
  });
  const chatMessages = (wfId: string) => (s.email.list({ workflowId: wfId }) as any[]).filter((m) => m.status !== "failed")
    .map((m) => ({ id: m.id, from: m.direction === "inbound" ? "you" : "agency", text: m.body, subject: m.subject, at: m.created_at, humanWritten: String(m.generated_by ?? "").startsWith("staff:") }));
  pub.get("/chat/:token/messages", (req, res) => {
    const wf = orch.workflowForChatToken(p(req, "token"));
    res.json({ state: wf.state, humanInControl: Boolean(wf.human_control), messages: chatMessages(wf.id) });
  });
  pub.post("/chat/:token/messages", async (req, res) => {
    const wf = orch.workflowForChatToken(p(req, "token"));
    const b = body(z.object({ message: z.string().trim().min(1).max(3000) }), req);
    const c = s.crm.getContact(wf.contact_id);
    await orch.handleInbound({ messageId: `<chat-${crypto.randomUUID()}@web>`, from: c.email, fromName: c.name ?? undefined, subject: "Web chat", body: b.message, channel: "web_chat" });
    res.status(202).json({ messages: chatMessages(wf.id) });
  });
  pub.get("/unsubscribe", (req, res) => {
    const t = q(req, "t") ?? "";
    const ok = verifyUnsubscribeToken(app.unsubscribeSecret, t);
    res.type("html").send(`<!doctype html><meta charset="utf-8"><title>Unsubscribe</title><body style="font-family:system-ui;max-width:520px;margin:40px auto">
      ${ok ? `<h1>Stop messages about your property search?</h1><form method="post" action="/public/unsubscribe"><input type="hidden" name="t" value="${t.replace(/[^a-zA-Z0-9._-]/g, "")}"><button type="submit">Yes, unsubscribe me</button></form>` : "<h1>This link is not valid</h1><p>Reply STOP to any of our messages instead.</p>"}</body>`);
  });
  pub.post("/unsubscribe", async (req, res) => {
    const contactId = verifyUnsubscribeToken(app.unsubscribeSecret, String(req.body?.t ?? ""));
    if (!contactId) throw new AppError("VALIDATION_ERROR", "Invalid unsubscribe link");
    const wf = db.prepare("SELECT id FROM workflows WHERE contact_id = ? AND state <> 'CLOSED' ORDER BY created_at DESC LIMIT 1").get(contactId) as { id: string } | undefined;
    if (wf) await orch.optOut(wf.id, "customer");
    else s.crm.setOptOut(contactId, true);
    res.type("html").send(`<!doctype html><meta charset="utf-8"><title>Unsubscribed</title><body style="font-family:system-ui;max-width:520px;margin:40px auto"><h1>You have been unsubscribed</h1><p>We will not send you further messages about your property search.</p></body>`);
  });
  server.use("/public", pub);

  /* ============================== Webhooks ============================== */
  const hooks = express.Router();
  hooks.use(rateLimit({ name: "webhooks", windowMs: 60_000, max: 300 }));
  // Generic signed inbound-email webhook (for providers or middleware that forward parsed email as JSON).
  hooks.post("/email/inbound", async (req, res) => {
    verifySignedWebhook(cfg.WEBHOOK_SIGNING_SECRET, req, app.clock.now().getTime());
    const r = await orch.handleInbound(req.body);
    res.status(r.status === "duplicate" ? 200 : 202).json(r);
  });
  // Microsoft Graph change notifications for the shared mailbox.
  hooks.post("/microsoft-graph", async (req, res) => {
    const validation = q(req, "validationToken");
    if (validation) { res.type("text/plain").send(validation); return; }
    const items: any[] = Array.isArray(req.body?.value) ? req.body.value : [];
    if (!cfg.MS_WEBHOOK_CLIENT_STATE || items.some((n) => n.clientState !== cfg.MS_WEBHOOK_CLIENT_STATE)) throw new AppError("UNAUTHORIZED", "Invalid clientState");
    res.status(202).end(); // acknowledge fast; Graph retries slow endpoints
    const graph = integrations.email as any;
    for (const n of items) {
      try {
        const m = await graph.fetchMessage(n.resource);
        if (m.from?.toLowerCase() === (cfg.MS_MAILBOX ?? "").toLowerCase()) continue; // ignore our own sent items
        await orch.handleInbound({ messageId: m.messageId, from: m.from, fromName: m.fromName, subject: m.subject, body: m.body || "(empty message)", channel: "email" });
      } catch (e) { app.log.warn("graph_notification_failed", { error: (e as Error).message }); }
    }
  });
  const twilioGuard = (req: Request) => {
    const url = `${cfg.PUBLIC_BASE_URL}${req.originalUrl}`;
    if (!integrations.sms.validateSignature(url, Object.fromEntries(Object.entries(req.body ?? {}).map(([k, v]) => [k, String(v)])), req.get("x-twilio-signature"))) {
      throw new AppError("UNAUTHORIZED", "Invalid Twilio signature");
    }
  };
  const phoneEmail = (from: string) => `phone-${normalisePhone(from) ?? from.replace(/\D/g, "")}@sms.invalid`;
  const contactEmailForPhone = (from: string) => s.crm.findContactsByPhone(from)[0]?.email ?? phoneEmail(from);
  hooks.post("/twilio/sms", async (req, res) => {
    twilioGuard(req);
    const from = String(req.body.From ?? ""), text = String(req.body.Body ?? "").trim();
    if (from && text) {
      await orch.handleInbound({ messageId: `<twilio-${String(req.body.MessageSid ?? crypto.randomUUID())}>`, from: contactEmailForPhone(from), fromPhone: from, subject: "SMS", body: /^\s*stop\s*$/i.test(text) ? "unsubscribe" : text, channel: "sms", preferredContactMethod: "sms" });
    }
    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
  });
  hooks.post("/twilio/voice", (req, res) => {
    twilioGuard(req);
    res.type("text/xml").send(twimlVoiceWelcome(settings.get("agency.name"), `${cfg.PUBLIC_BASE_URL}/webhooks/twilio/voice/gather`));
  });
  hooks.post("/twilio/voice/gather", async (req, res) => {
    twilioGuard(req);
    const from = String(req.body.From ?? ""), speech = String(req.body.SpeechResult ?? "").trim();
    if (from && speech) {
      await orch.handleInbound({ messageId: `<twilio-call-${String(req.body.CallSid ?? crypto.randomUUID())}>`, from: contactEmailForPhone(from), fromPhone: from, subject: "Phone call (transcribed)", body: speech, channel: "voice", preferredContactMethod: "sms" });
      s.notifications.notify({ recipient: settings.get("agency.managerName"), channel: "dashboard", title: "Phone enquiry received", body: `Caller ${from}: "${speech.slice(0, 300)}"` });
    }
    res.type("text/xml").send(twimlSay("Thank you. We have your details and will follow up by text message. Goodbye."));
  });
  server.use("/webhooks", hooks);

  /* ======================= Authenticated API ======================= */
  const api = express.Router();
  api.post("/auth/login", rateLimit({ name: "login", windowMs: 15 * 60_000, max: 20 }), (req, res) => {
    const b = body(z.object({ email: z.string().email(), password: z.string().min(1).max(200) }), req);
    const r = users.login(b.email, b.password, { ip: req.ip, userAgent: req.get("user-agent") });
    res.setHeader("Set-Cookie", sessionCookie(r.token, cfg.SESSION_TTL_HOURS * 3600, cfg.isProduction));
    audit.record({ actor: `human:${r.user.name}`, action: "signed_in", status: "ok" });
    res.json({ user: r.user, expiresAt: r.expiresAt });
  });
  api.use(requireCsrfHeader);
  api.post("/auth/logout", (req, res) => {
    users.logout(readCookie(req, SESSION_COOKIE));
    res.setHeader("Set-Cookie", sessionCookie("", 0, cfg.isProduction));
    res.json({ ok: true });
  });
  api.get("/auth/me", (req, res) => {
    if (!req.auth) throw new AppError("UNAUTHORIZED", "Please sign in");
    res.json({ user: req.auth.user, aiMode: app.runner.mode, aiStatus: app.aiStatus, devTools: cfg.devTools, environment: cfg.NODE_ENV });
  });
  api.use(requireRole("viewer"));
  const negotiator = requireRole("negotiator"), manager = requireRole("manager"), admin = requireRole("admin");

  api.get("/overview", (_req, res) => {
    const count = (sql: string, ...a: (string | number)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    res.json({
      aiMode: app.runner.mode, aiStatus: app.aiStatus,
      workflows: count("SELECT COUNT(*) AS n FROM workflows"),
      byState: db.prepare("SELECT state, COUNT(*) AS n FROM workflows GROUP BY state").all(),
      leadsByStatus: db.prepare("SELECT status, COUNT(*) AS n FROM leads GROUP BY status").all(),
      highPriority: count("SELECT COUNT(*) AS n FROM leads WHERE status = 'HIGH_PRIORITY'"),
      pendingApprovals: count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'"),
      viewingsBooked: count("SELECT COUNT(*) AS n FROM calendar_events WHERE kind = 'viewing' AND workflow_id IS NOT NULL AND status = 'confirmed'"),
      messagesSent: count("SELECT COUNT(*) AS n FROM emails WHERE direction = 'outbound' AND status = 'sent'"),
      messagesSimulated: count("SELECT COUNT(*) AS n FROM emails WHERE direction = 'outbound' AND status IN ('simulated','dry_run')"),
      messagesQueued: count("SELECT COUNT(*) AS n FROM emails WHERE direction = 'outbound' AND status = 'queued'"),
      messagesFailed: count("SELECT COUNT(*) AS n FROM emails WHERE direction = 'outbound' AND status = 'failed'"),
      messagesReceived: count("SELECT COUNT(*) AS n FROM emails WHERE direction = 'inbound'"),
      escalated: count("SELECT COUNT(*) AS n FROM workflows WHERE state = 'ESCALATED'"),
      failed: count("SELECT COUNT(*) AS n FROM workflows WHERE state = 'FAILED'"),
      jobsPending: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'"),
      jobsFailed: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed'"),
      toolCalls: count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'tool_call'"),
      faults: faults.status(),
    });
  });

  // ---- Journeys / conversations
  api.get("/workflows", (_req, res) => { res.json(orch.list()); });
  api.get("/workflows/:id", (req, res) => {
    const wf = orch.get(p(req, "id"));
    res.json({
      workflow: wf, contact: s.crm.getContact(wf.contact_id), lead: s.crm.getLead(wf.lead_id), notes: s.crm.listNotes(wf.contact_id),
      emails: s.email.list({ workflowId: wf.id }), events: s.calendar.listEvents({ workflowId: wf.id }), documents: s.documents.list({ workflowId: wf.id }),
      approvals: orch.listApprovals().filter((a) => a.workflow_id === wf.id),
      properties: wf.shortlist.map((x) => { try { return s.properties.get(x.propertyId); } catch { return null; } }).filter(Boolean),
      jobs: jobs.list({ workflowId: wf.id }), audit: auditRows(audit.list(wf.id) as any[]),
    });
  });
  api.post("/workflows/:id/takeover", negotiator, async (req, res) => { res.json(await orch.takeOver(p(req, "id"), who(req))); });
  api.post("/workflows/:id/release", negotiator, async (req, res) => { res.json(await orch.release(p(req, "id"), who(req))); });
  api.post("/workflows/:id/retry", negotiator, async (req, res) => { res.json(await orch.retry(p(req, "id"))); });
  api.post("/workflows/:id/select-slot", negotiator, async (req, res) => { res.json(await orch.selectSlot(p(req, "id"), body(z.object({ slotId: z.string().regex(/^S\d$/) }), req).slotId)); });
  api.post("/workflows/:id/follow-up", negotiator, async (req, res) => { res.json(await orch.runFollowUp(p(req, "id"))); });
  api.post("/workflows/:id/message", negotiator, async (req, res) => {
    const b = body(z.object({ subject: z.string().min(1).max(300), body: z.string().min(1).max(20000) }), req);
    res.json(await orch.staffMessage(p(req, "id"), who(req), b.subject, b.body));
  });
  api.post("/workflows/:id/close", manager, async (req, res) => { res.json(await orch.close(p(req, "id"), who(req), body(z.object({ reason: z.string().min(3).max(500) }), req).reason)); });
  api.post("/workflows/:id/opt-out", negotiator, async (req, res) => { await orch.optOut(p(req, "id"), who(req)); res.json(orch.get(p(req, "id"))); });

  // ---- Leads (CRM)
  api.get("/leads", (req, res) => { res.json(s.crm.listLeads({ status: q(req, "status"), minScore: q(req, "minScore") ? Number(q(req, "minScore")) : undefined, q: q(req, "q") })); });
  api.get("/leads.csv", manager, (req, res) => {
    audit.record({ actor: `human:${who(req)}`, action: "leads_exported_csv", input: { status: q(req, "status") }, status: "ok" });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="leads-${app.clock.now().toISOString().slice(0, 10)}.csv"`);
    res.send("﻿" + leads.csv({ status: q(req, "status"), minScore: q(req, "minScore") ? Number(q(req, "minScore")) : undefined }));
  });
  api.get("/leads/:id", (req, res) => { res.json(leads.profile(p(req, "id"))); });
  api.get("/leads/:id/report", (req, res) => { res.type("html").send(leads.reportHtml(p(req, "id"), settings.get("agency.name"))); });
  api.patch("/leads/:id", manager, (req, res) => {
    const b = body(z.object({
      assignedManager: z.string().max(120).nullable().optional(), assignedNegotiatorId: z.string().max(40).nullable().optional(),
      status: z.enum(LEAD_STATUSES).optional(), followUpAt: z.string().max(40).nullable().optional(), nextAction: z.string().max(300).nullable().optional(),
    }), req);
    const l = leads.assign(p(req, "id"), b);
    audit.record({ actor: `human:${who(req)}`, action: "lead_updated", input: { leadId: l.id, ...b }, status: "ok" });
    res.json(l);
  });
  api.post("/leads/:id/notes", negotiator, (req, res) => {
    const l = s.crm.getLead(p(req, "id"));
    res.status(201).json(s.crm.addNote(l.contact_id, who(req), body(z.object({ body: z.string().min(1).max(4000) }), req).body));
  });

  // ---- Approvals
  api.get("/approvals", (req, res) => { res.json(orch.listApprovals(q(req, "status"))); });
  api.post("/approvals/:id/decision", negotiator, async (req, res) => {
    const b = body(z.object({ decision: z.enum(["approved", "rejected"]), note: z.string().max(1000).optional() }), req);
    res.json(await orch.decideApproval(p(req, "id"), b.decision, who(req), b.note));
  });

  // ---- Properties & matching
  api.get("/properties", (_req, res) => { res.json(s.properties.list()); });
  api.patch("/properties/:id/status", manager, (req, res) => {
    res.json(s.properties.updateStatus(p(req, "id"), body(z.object({ status: z.enum(["available", "under_offer", "sold_stc", "withdrawn"]) }), req).status));
  });
  api.post("/properties/sync", manager, (_req, res) => { res.status(202).json(jobs.enqueue("property_sync", { dedupeKey: `propsync:manual:${Date.now()}` })); });
  api.post("/matching/preview", negotiator, (req, res) => {
    const r = BuyerRequirements.parse({ ...EMPTY_REQUIREMENTS, ...body(z.object({ maxBudget: z.number().int().positive().max(20_000_000), propertyType: z.enum(["flat", "house", "either"]).default("either"),
      minBedrooms: z.number().int().min(0).max(10).default(0), preferredAreas: z.array(z.string()).default([]), mustHaves: z.array(z.string()).default([]) }), req) });
    const postcodeDistricts = getMarket(settings.get("market.active")).postcodeDistricts;
    const strict = s.properties.search({ maxPrice: r.maxBudget!, minBedrooms: r.minBedrooms ?? undefined, types: typesFor(r.propertyType), postcodeDistricts });
    const stretchPct = settings.get("matching.stretchPercent");
    const stretch = s.properties.search({ minPrice: r.maxBudget! + 1, maxPrice: Math.round(r.maxBudget! * (1 + stretchPct / 100)), minBedrooms: r.minBedrooms ?? undefined, types: typesFor(r.propertyType), postcodeDistricts });
    res.json({ withinBudget: rankProperties(strict, r), stretchOptions: rankProperties(stretch, r), stretchPercent: stretchPct });
  });

  // ---- Calendar
  api.get("/calendar/negotiators", (_req, res) => { res.json(s.calendar.listNegotiators()); });
  api.get("/calendar/events", (req, res) => { res.json(s.calendar.listEvents({ from: q(req, "from"), to: q(req, "to"), negotiatorId: q(req, "negotiatorId") })); });
  api.get("/calendar/negotiators/all", admin, (_req, res) => { res.json(db.prepare("SELECT * FROM negotiators ORDER BY id").all()); });
  const NegotiatorBody = z.object({ name: z.string().trim().min(1).max(120), email: z.string().email().max(254), phone: z.string().trim().min(3).max(40), calendarId: z.string().max(254).nullable().optional(), active: z.boolean().optional() });
  api.post("/calendar/negotiators", admin, (req, res) => {
    const b = body(NegotiatorBody, req);
    const id = `NEG-${String((db.prepare("SELECT COUNT(*) AS n FROM negotiators").get() as { n: number }).n + 1).padStart(2, "0")}-${crypto.randomBytes(2).toString("hex")}`;
    db.prepare("INSERT INTO negotiators (id,name,email,phone,calendar_id,active) VALUES (?,?,?,?,?,1)").run(id, b.name, b.email.toLowerCase(), b.phone, b.calendarId ?? null);
    audit.record({ actor: `human:${who(req)}`, action: "negotiator_created", input: { id, name: b.name }, status: "ok" });
    res.status(201).json(s.calendar.getNegotiator(id));
  });
  api.patch("/calendar/negotiators/:id", admin, (req, res) => {
    const n = s.calendar.getNegotiator(p(req, "id"));
    const b = body(NegotiatorBody.partial(), req);
    db.prepare("UPDATE negotiators SET name=?, email=?, phone=?, calendar_id=?, active=? WHERE id=?").run(b.name ?? n.name, (b.email ?? n.email).toLowerCase(), b.phone ?? n.phone,
      b.calendarId === undefined ? n.calendar_id : b.calendarId, b.active === undefined ? n.active : b.active ? 1 : 0, n.id);
    audit.record({ actor: `human:${who(req)}`, action: "negotiator_updated", input: { id: n.id, ...b }, status: "ok" });
    res.json(s.calendar.getNegotiator(n.id));
  });

  // ---- Follow-up tasks (jobs)
  api.get("/jobs", (req, res) => { res.json({ stats: jobs.stats(), jobs: jobs.list({ status: q(req, "status"), kind: q(req, "kind") }) }); });
  api.post("/jobs/:id/cancel", manager, (req, res) => { res.json({ cancelled: jobs.cancel({ id: p(req, "id") }, `cancelled by ${who(req)}`) }); });
  api.post("/jobs/:id/run-now", manager, async (req, res) => { jobs.runNow(p(req, "id")); res.json(await jobs.runDue()); });

  // ---- Activity, agents, AI usage
  api.get("/audit", (req, res) => { res.json(auditRows(audit.list(q(req, "workflowId"), 300) as any[])); });
  api.get("/agents", (_req, res) => {
    const names = ["receptionist", "qualification", "matching", "scheduling", "followup"] as const;
    res.json(names.map((n) => ({ name: n, tools: app.gateway.toolsFor(n).map((t) => t.name) })));
  });
  api.get("/ai/usage", (_req, res) => {
    res.json({
      mode: app.runner.mode, status: app.aiStatus,
      totals: db.prepare("SELECT model, agent, COUNT(*) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) AS errors FROM llm_usage GROUP BY model, agent").all(),
      recent: db.prepare("SELECT * FROM llm_usage ORDER BY id DESC LIMIT 50").all(),
    });
  });

  // ---- Integrations & system health
  api.get("/integrations", (_req, res) => { res.json({ providers: integrations.statuses(), config: describeConfig(cfg) }); });
  api.post("/integrations/health", manager, async (_req, res) => { res.json(await integrations.healthAll()); });
  api.get("/integrations/events", manager, (_req, res) => { res.json(db.prepare("SELECT * FROM integration_events ORDER BY id DESC LIMIT 200").all()); });
  api.post("/integrations/test-alert", admin, async (req, res) => {
    const results = [];
    for (const a of integrations.alerts) {
      try { await a.send("Test alert", `Sent by ${who(req)} from the platform settings.`, cfg.PUBLIC_BASE_URL); results.push({ id: a.status().id, ok: true }); }
      catch (e) { results.push({ id: a.status().id, ok: false, error: (e as Error).message }); }
    }
    res.json(results);
  });
  api.get("/system/health", manager, (_req, res) => {
    res.json({
      schema: db.prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all(),
      jobs: jobs.stats(), config: describeConfig(cfg), aiMode: app.runner.mode,
      counts: db.prepare("SELECT (SELECT COUNT(*) FROM contacts) AS contacts, (SELECT COUNT(*) FROM leads) AS leads, (SELECT COUNT(*) FROM emails) AS messages, (SELECT COUNT(*) FROM audit_log) AS audit_entries").get(),
      backups: listBackups(cfg.BACKUP_DIR),
    });
  });
  api.post("/system/backup", admin, (req, res) => {
    const file = backupDatabase(app, cfg.BACKUP_DIR);
    audit.record({ actor: `human:${who(req)}`, action: "backup_created", output: { file: path.basename(file) }, status: "ok" });
    res.json({ file: path.basename(file) });
  });

  // ---- Settings
  api.get("/settings", (_req, res) => { res.json(settings.all()); });
  api.put("/settings/:key", admin, (req, res) => {
    const v = settings.set(p(req, "key"), req.body?.value, who(req));
    audit.record({ actor: `human:${who(req)}`, action: "setting_changed", input: { key: p(req, "key"), value: v }, status: "ok" });
    res.json({ key: p(req, "key"), value: v });
  });

  // ---- Users
  api.get("/users", admin, (_req, res) => { res.json(users.list()); });
  api.post("/users", admin, (req, res) => {
    const u = users.create(req.body);
    audit.record({ actor: `human:${who(req)}`, action: "user_created", input: { email: u.email, role: u.role }, status: "ok" });
    res.status(201).json(u);
  });
  api.patch("/users/:id", admin, (req, res) => {
    const b = body(z.object({ name: z.string().min(1).max(120).optional(), role: z.enum(ROLES).optional(), active: z.boolean().optional(), negotiatorId: z.string().nullable().optional() }), req);
    const u = users.update(p(req, "id"), b, req.auth!.user.id);
    audit.record({ actor: `human:${who(req)}`, action: "user_updated", input: { userId: u.id, ...b }, status: "ok" });
    res.json(u);
  });
  api.post("/users/:id/password", admin, (req, res) => {
    users.setPassword(p(req, "id"), body(z.object({ password: z.string() }), req).password);
    audit.record({ actor: `human:${who(req)}`, action: "user_password_reset", input: { userId: p(req, "id") }, status: "ok" });
    res.json({ ok: true });
  });

  // ---- Contacts & privacy
  api.get("/contacts", (req, res) => { res.json(s.crm.searchContacts(q(req, "q") ?? "")); });
  api.get("/contacts/:id/export", manager, (req, res) => {
    audit.record({ actor: `human:${who(req)}`, action: "subject_access_export", input: { contactId: p(req, "id") }, status: "ok" });
    res.setHeader("Content-Disposition", `attachment; filename="contact-${p(req, "id")}.json"`);
    res.json(privacy.exportContact(p(req, "id")));
  });
  api.post("/contacts/:id/erase", manager, (req, res) => {
    const b = body(z.object({ reason: z.string().min(3).max(500), confirm: z.literal("ERASE") }), req);
    res.json(privacy.eraseContact(p(req, "id"), who(req), b.reason));
  });

  /* ---------- Development tools: disabled when ENABLE_DEV_TOOLS is false (always in production) ---------- */
  if (cfg.devTools) {
    const dev = express.Router();
    dev.use(negotiator);
    dev.post("/simulate-inbound", async (req, res) => {
      const r = await orch.handleInbound(req.body);
      res.status(r.status === "duplicate" ? 200 : 202).json(r);
    });
    dev.get("/messages", (req, res) => { res.json(s.email.list({ address: q(req, "address") })); });
    dev.post("/run-jobs", async (_req, res) => { res.json(await jobs.runDue()); });
    dev.get("/faults", (_req, res) => { res.json(faults.status()); });
    dev.post("/faults", admin, (req, res) => {
      const b = body(z.object({ service: z.enum(["crm", "email", "calendar", "properties", "documents", "llm"]), count: z.number().int().min(0).max(20) }), req);
      faults.set(b.service, b.count);
      audit.record({ actor: `human:${who(req)}`, action: "fault_injected", input: b, status: "info" });
      res.json(faults.status());
    });
    dev.post("/reset", admin, (req, res) => { app.reset(); audit.record({ actor: `human:${who(req)}`, action: "demo_reset", status: "info" }); res.json({ ok: true }); });
    api.use("/dev", dev);
  }
  server.use("/api", api);

  server.use(express.static(path.resolve(here, "../../public"), { index: "index.html" }));

  server.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) { res.status(err.httpStatus).json({ error: { code: err.code, message: err.message, details: err.code === "VALIDATION_ERROR" ? err.details : undefined } }); return; }
    if (err instanceof z.ZodError) { res.status(400).json({ error: { code: "VALIDATION_ERROR", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } }); return; }
    if ((err as any)?.type === "entity.parse.failed") { res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Malformed JSON body" } }); return; }
    if ((err as any)?.type === "entity.too.large") { res.status(413).json({ error: { code: "VALIDATION_ERROR", message: "Request too large" } }); return; }
    app.log.error("unhandled_error", { path: req.path, error: (err as Error)?.message, stack: (err as Error)?.stack?.split("\n").slice(0, 4).join(" | ") });
    res.status(500).json({ error: { code: "INTERNAL", message: "Unexpected server error" } });
  });
  return server;
}

/** Online backup using SQLite's VACUUM INTO (consistent snapshot while the app runs). */
export function backupDatabase(app: AppContainer, dir: string): string {
  if (app.cfg.DB_FILE === ":memory:") throw new AppError("INVALID_STATE", "In-memory database cannot be backed up");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.resolve(dir, `roehampton-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  app.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function listBackups(dir: string) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort().reverse().slice(0, 20); } catch { return []; }
}
