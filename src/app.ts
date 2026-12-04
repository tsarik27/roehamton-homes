import crypto from "node:crypto";
import { openDatabase, resetDatabase, type DB } from "./db/database.js";
import { seed } from "./db/seed.js";
import { systemClock, type Clock } from "./shared/clock.js";
import { FaultInjector } from "./mocks/faults.js";
import { LocalCrm } from "./core/crm.js";
import { DocumentStore, LocalCalendar, LocalPropertyStore, MessageStore, Notifications } from "./core/systems.js";
import { AuditLog, ToolGateway, type Services } from "./agents/gateway.js";
import { buildTools } from "./agents/tools.js";
import { AgentRunner } from "./agents/runner.js";
import { validateComposedQuestions, type QuestionComposer } from "./agents/agents.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import { createLlm, type LlmClient } from "./llm/claude.js";
import { loadConfig, type AppConfig } from "./config/env.js";
import { Settings } from "./config/settings.js";
import { getMarket } from "./config/markets.js";
import { Logger, silentLogger } from "./shared/logger.js";
import { JobQueue } from "./jobs/queue.js";
import { LeadService } from "./leads/service.js";
import { buildIntegrations, type Integrations } from "./integrations/registry.js";
import type { HttpContext } from "./integrations/http.js";
import { PrivacyService } from "./privacy/privacy.js";
import { UserService, unsubscribeToken } from "./security/auth.js";
import { AppError } from "./shared/errors.js";
import type { ProviderStatus } from "./integrations/types.js";

/** Composition root: wires storage, integrations, agents, orchestrator, jobs, security. */
export interface AppContainer {
  cfg: AppConfig; db: DB; clock: Clock; log: Logger; faults: FaultInjector; services: Services; audit: AuditLog;
  gateway: ToolGateway; runner: AgentRunner; orchestrator: Orchestrator; settings: Settings; leads: LeadService;
  jobs: JobQueue; integrations: Integrations; privacy: PrivacyService; users: UserService; aiStatus: ProviderStatus;
  unsubscribeSecret: string;
  reset(): void;
  start(): void;
  stop(): void;
}

export interface ContainerOptions {
  dbFile?: string; clock?: Clock; llm?: LlmClient | null; retryDelayMs?: number; config?: Partial<AppConfig>; env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch; logger?: Logger; seedDemo?: boolean;
}

export function createContainer(opts: ContainerOptions = {}): AppContainer {
  const cfg = loadConfig(opts.env ?? process.env, { DB_FILE: opts.dbFile ?? ":memory:", ...opts.config });
  const log = opts.logger ?? (cfg.NODE_ENV === "test" ? silentLogger : new Logger(cfg.LOG_LEVEL));
  const db = openDatabase(cfg.DB_FILE);
  const clock = opts.clock ?? systemClock;
  const faults = new FaultInjector();
  const settings = new Settings(db, clock);
  const market = () => getMarket(settings.get("market.active"));
  const unsubscribeSecret = cfg.UNSUBSCRIBE_SECRET ?? crypto.randomBytes(24).toString("hex");

  // ---- AI
  const llmSetup = createLlm(cfg);
  const llm = opts.llm === undefined ? llmSetup.client : opts.llm;
  const aiStatus: ProviderStatus = opts.llm === undefined ? llmSetup.status
    : opts.llm ? { ...llmSetup.status, mode: opts.llm.live ? "live" : "local", notes: opts.llm.live ? llmSetup.status.notes : "TEST DOUBLE: scripted LLM used by automated tests (not Claude).", missing: [] }
    : { ...llmSetup.status, mode: "disabled", notes: "OFFLINE DETERMINISTIC MODE (no LLM injected).", missing: [] };

  // ---- System of record + integrations
  const httpCtx: HttpContext = { db, clock, dryRun: cfg.INTEGRATIONS_DRY_RUN, fetchImpl: opts.fetchImpl, sleep: opts.retryDelayMs === 1 ? async () => {} : undefined };
  const integrations = buildIntegrations(cfg, httpCtx, () => aiStatus);
  const agencyAddress = cfg.EMAIL_PROVIDER === "microsoft_graph" && cfg.MS_MAILBOX ? cfg.MS_MAILBOX : cfg.EMAIL_PROVIDER === "gmail" && cfg.GOOGLE_SENDER_EMAIL ? cfg.GOOGLE_SENDER_EMAIL : "hello@roehampton-homes.demo";
  const services: Services = {
    crm: new LocalCrm(db, faults, clock),
    properties: new LocalPropertyStore(db, faults, clock),
    calendar: new LocalCalendar(db, faults, clock),
    email: new MessageStore(db, faults, clock, agencyAddress),
    notifications: new Notifications(db, faults, clock),
    documents: new DocumentStore(db, faults, clock),
    integrations,
  };
  const audit = new AuditLog(db, clock);
  const gateway = new ToolGateway(services, audit, { attempts: 3, baseDelayMs: opts.retryDelayMs ?? 200 });
  gateway.register(...buildTools(clock, market));
  const runner = new AgentRunner(gateway, audit, llm, 8, (u) => {
    db.prepare("INSERT INTO llm_usage (ts,workflow_id,agent,model,input_tokens,output_tokens,duration_ms,status,error) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(clock.now().toISOString(), u.workflowId, u.agent, u.model, u.inputTokens, u.outputTokens, u.durationMs, u.status, u.error?.slice(0, 300) ?? null);
  });
  const jobs = new JobQueue(db, clock, log.child({ component: "jobs" }));
  const leads = new LeadService(db, services.crm, services.properties, settings);

  // Claude may phrase question emails (natural tone); output is validated and otherwise the template is used.
  const composer: QuestionComposer | undefined = llm ? async ({ workflowId, name, questions, notes }) => {
    const res = await runner.callLlm("followup", workflowId, {
      system: "You write short, warm, professional emails for a UK estate agency. You ONLY rephrase the questions you are given. Never add facts, prices, property details, links, promises or any financial, mortgage or legal advice. Plain text, British English, no signature.",
      messages: [{ role: "user", content: `Write the body of an email to ${name ?? "the buyer"} (start with "Dear ${name ?? "there"},") asking these questions as a numbered list:\n${questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}${notes.length ? `\nAlso mention: ${notes.join(" ")}` : ""}` }],
      maxTokens: 600,
    });
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
    const ok = validateComposedQuestions(text, questions);
    audit.record({ workflowId, actor: "followup", action: ok ? "llm_message_composed" : "llm_message_rejected_template_used", status: ok ? "ok" : "info" });
    return ok;
  } : undefined;

  const crmSyncEnabled = () => integrations.crm.status().mode !== "local";
  const orchestrator = new Orchestrator({ db, services, gateway, runner, audit, clock, settings, leads, jobs, market, composer, crmSyncEnabled });
  const privacy = new PrivacyService(db, clock, jobs, settings);
  const users = new UserService(db, clock, cfg.SESSION_TTL_HOURS);

  // ---- Outbox: queued messages are delivered by a job (provider outages never lose a message)
  (services.email as MessageStore).onQueued = (m) => {
    jobs.enqueue("deliver_message", { workflowId: m.workflow_id, payload: { messageId: m.id }, dedupeKey: `deliver:${m.id}`, maxAttempts: 6 });
  };
  (services.notifications as Notifications).onCreated = (n) => {
    if (integrations.alerts.length) jobs.enqueue("staff_alert", { workflowId: n.workflowId ?? null, payload: { notificationId: n.id, title: n.title, body: n.body }, dedupeKey: `alert:${n.id}` });
  };

  jobs.register("deliver_message", async (job) => {
    const m = services.email.get(job.payload.messageId);
    if (["sent", "suppressed", "dry_run", "simulated"].includes(m.status)) return { skipped: `already ${m.status}` };
    const contact = m.contact_id ? services.crm.getContact(m.contact_id) : null;
    if (contact?.erased_at) { services.email.markDelivery(m.id, { status: "suppressed", error: "contact erased" }); return { skipped: "contact erased" }; }
    try {
      if (m.channel === "web_chat") {
        services.email.markDelivery(m.id, { status: "sent", provider: "web_chat" }); // read by the customer's chat window
      } else if (m.channel === "sms" || m.channel === "voice" || (contact && contact.email.endsWith(".invalid"))) {
        if (!contact?.phone) throw new AppError("VALIDATION_ERROR", "No phone number for SMS delivery");
        const r = await integrations.sms.send(contact.phone, `${m.subject}\n\n${m.body}`.slice(0, 1500));
        services.email.markDelivery(m.id, { status: integrations.sms.status().mode === "dry_run" ? "dry_run" : "sent", provider: "twilio", providerMessageId: r.sid });
      } else {
        const unsubscribe = contact && !/unsubscribed/i.test(m.subject) ? `\n\nTo stop receiving messages about your search: ${cfg.PUBLIC_BASE_URL}/public/unsubscribe?t=${unsubscribeToken(unsubscribeSecret, contact.id)}` : "";
        const r = await integrations.email.send({ to: m.to_addr, subject: m.subject, body: m.body + unsubscribe, messageId: m.message_id, inReplyTo: m.in_reply_to });
        // Never report something as "sent" unless a real provider accepted it:
        //  - local (demo) provider: "simulated" - kept in the database, nothing leaves the machine
        //  - dry-run mode: "dry_run" - the request was recorded, not sent
        const mode = integrations.email.status().mode;
        const status = mode === "local" ? "simulated" : mode === "dry_run" ? "dry_run" : "sent";
        services.email.markDelivery(m.id, { status, provider: integrations.email.status().id, providerMessageId: r.providerMessageId });
      }
    } catch (e) {
      const err = e as AppError;
      const final = !(err.transient || err.code === "PROVIDER_ERROR" || err.code === "NOT_CONFIGURED") || job.attempts >= job.max_attempts;
      services.email.markDelivery(m.id, { status: final ? "failed" : "queued", error: `${err.code ?? "ERROR"}: ${err.message}` });
      if (final && m.workflow_id) {
        try { services.notifications.notify({ recipient: settings.get("agency.managerName"), channel: "dashboard", title: "Message delivery failed", body: `"${m.subject}" to ${m.to_addr}: ${err.message}`, workflowId: m.workflow_id }); } catch { /* ignore */ }
      }
      throw err.code === "NOT_CONFIGURED" ? new AppError("PROVIDER_ERROR", err.message) : e;
    }
  });
  jobs.register("crm_sync", async (job) => {
    if (!crmSyncEnabled()) return { skipped: "no external CRM configured" };
    const profile = leads.profile(job.payload.leadId);
    const r = await integrations.crm.pushLead({ ...profile, conversation: undefined });
    audit.record({ workflowId: job.workflow_id, actor: "integration", action: "crm_synced", output: { provider: integrations.crm.status().id, externalRef: r.externalRef }, status: "ok" });
  });
  jobs.register("calendar_sync", async (job) => {
    const ev = services.calendar.getEvent(job.payload.eventId);
    if (integrations.calendar.status().mode === "local") { services.calendar.markSynced(ev.id, "local", null, "local_only"); return { skipped: "built-in diary only" }; }
    if (ev.status !== "confirmed") return { skipped: "event cancelled" };
    const neg = services.calendar.getNegotiator(ev.negotiator_id);
    const p = ev.property_id ? services.properties.get(ev.property_id) : null;
    try {
      const r = await integrations.calendar.createEvent(neg.calendar_id ?? neg.email, { startLocal: ev.start, endLocal: ev.end, title: ev.title,
        description: `Accompanied viewing booked by the buyer-enquiry platform. Journey ${ev.workflow_id ?? "-"}.`, location: p?.address ?? "" });
      services.calendar.markSynced(ev.id, integrations.calendar.status().id, r.externalId, "synced");
    } catch (e) { services.calendar.markSynced(ev.id, integrations.calendar.status().id, null, "sync_failed"); throw e; }
  });
  jobs.register("staff_alert", async (job) => {
    const link = `${cfg.PUBLIC_BASE_URL}/#/journeys/${job.workflow_id ?? ""}`;
    const errors: string[] = [];
    for (const a of integrations.alerts) {
      try { await a.send(job.payload.title, job.payload.body, link); } catch (e) { errors.push(`${a.status().id}: ${(e as Error).message}`); }
    }
    if (errors.length === integrations.alerts.length && errors.length) throw new AppError("PROVIDER_ERROR", errors.join("; "));
  });
  jobs.register("followup_unanswered", (job) => orchestrator.jobUnanswered(job.workflow_id!, job.payload.round));
  jobs.register("followup_post_viewing", (job) => orchestrator.jobPostViewing(job.workflow_id!));
  jobs.register("viewing_reminder", (job) => orchestrator.jobViewingReminder(job.workflow_id!, job.payload.eventId));
  jobs.register("property_sync", async () => {
    const p = integrations.properties;
    if (p.status().mode === "local") return { skipped: "demo inventory" };
    const { items, rejected } = await p.fetchAll();
    const r = services.properties.upsertFromSource(items, p.source, p.verified, market().id);
    audit.record({ actor: "integration", action: "property_sync", output: { ...r, rejected: rejected.length, rejectedSample: rejected.slice(0, 5) }, status: rejected.length ? "info" : "ok" });
    jobs.enqueue("property_sync", { runAt: new Date(clock.now().getTime() + cfg.PROPERTY_SYNC_MINUTES * 60_000), dedupeKey: `propsync:${Math.floor(clock.now().getTime() / (cfg.PROPERTY_SYNC_MINUTES * 60_000)) + 1}` });
  });
  jobs.register("retention_purge", async () => {
    const r = privacy.purgeExpired();
    audit.record({ actor: "system", action: "retention_purge", output: r, status: "ok" });
    jobs.enqueue("retention_purge", { runAt: new Date(clock.now().getTime() + 24 * 3600_000), dedupeKey: `retention:${clock.now().toISOString().slice(0, 10)}` });
  });
  jobs.register("inbound_poll", async () => {
    const email = integrations.email as any;
    if (typeof email.pollInbound !== "function" || email.status().mode !== "live") return { skipped: "no polling provider" };
    for (const m of await email.pollInbound()) {
      try {
        await orchestrator.handleInbound({ messageId: m.messageId, from: m.from, fromName: m.fromName, subject: m.subject, body: m.body || "(empty message)", channel: "email" });
        await email.markRead(m.gmailId);
      } catch (e) { log.warn("inbound_poll_message_failed", { error: (e as Error).message }); }
    }
    jobs.enqueue("inbound_poll", { runAt: new Date(clock.now().getTime() + 2 * 60_000), dedupeKey: `poll:${Math.floor(clock.now().getTime() / 120_000) + 1}` });
  });
  jobs.register("integration_maintenance", async () => {
    if (integrations.email.status().mode === "live" && integrations.email.status().id === "microsoft_graph_mail" && cfg.MS_WEBHOOK_CLIENT_STATE) {
      await (integrations.email as any).subscribe(`${cfg.PUBLIC_BASE_URL}/webhooks/microsoft-graph`, cfg.MS_WEBHOOK_CLIENT_STATE);
    }
    jobs.enqueue("integration_maintenance", { runAt: new Date(clock.now().getTime() + 24 * 3600_000), dedupeKey: `maint:${clock.now().toISOString().slice(0, 10)}` });
  });

  if (opts.seedDemo !== false) {
    const hasData = (db.prepare("SELECT COUNT(*) AS n FROM properties").get() as { n: number }).n > 0;
    if (!hasData) seed(db, clock);
  }

  return {
    cfg, db, clock, log, faults, services, audit, gateway, runner, orchestrator, settings, leads, jobs, integrations, privacy, users, aiStatus, unsubscribeSecret,
    reset() { resetDatabase(db); faults.clear(); seed(db, clock); },
    start() {
      if (!cfg.JOBS_ENABLED) return;
      const day = clock.now().toISOString().slice(0, 10);
      jobs.enqueue("retention_purge", { dedupeKey: `retention:${day}` });
      jobs.enqueue("integration_maintenance", { dedupeKey: `maint:${day}` });
      if (integrations.properties.status().mode !== "local") jobs.enqueue("property_sync", { dedupeKey: `propsync:start:${Date.now()}` });
      if ((integrations.email as any).pollInbound) jobs.enqueue("inbound_poll", { dedupeKey: `poll:start:${Date.now()}` });
      jobs.start(cfg.JOBS_POLL_MS);
    },
    stop() { jobs.stop(); },
  };
}
