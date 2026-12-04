import crypto from "node:crypto";
import { type DB, json, newId } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import { BuyerRequirements, EMPTY_REQUIREMENTS, InboundEmail, type ViewingSlot, type WorkflowState } from "../shared/types.js";
import type { AuditLog, Services, ToolGateway } from "../agents/gateway.js";
import type { AgentRunner } from "../agents/runner.js";
import {
  CommunicationsAgent, SchedulingAgent, computeMissing, describeRequirements, matching, qualification, receptionist,
  shortlistEmail, type CommsConfig, type QuestionComposer, type ShortlistItem,
} from "../agents/agents.js";
import { parseSlotChoice } from "../agents/nlu.js";
import type { Property, Channel } from "../core/systems.js";
import type { Settings } from "../config/settings.js";
import type { Market } from "../config/markets.js";
import type { LeadService } from "../leads/service.js";
import type { JobQueue } from "../jobs/queue.js";
import { addMinutes, localToUtcIso, toLocal, type Clock } from "../shared/clock.js";

/**
 * Orchestrator: a deterministic state machine that decides which agent runs
 * next, owns workflow state, enforces guardrails and human-in-the-loop gates,
 * schedules follow-ups, and makes every step recoverable. Agents (and the LLM
 * inside them) never decide the next state - this class does.
 */
export interface WorkflowRow {
  id: string; contact_id: string; lead_id: string; state: WorkflowState; requirements: BuyerRequirements;
  missing: string[]; shortlist: ShortlistItem[]; stretch_options: ShortlistItem[]; proposed_slots: ViewingSlot[]; booking: { eventId: string; slot: ViewingSlot } | null;
  flags: string[]; human_control: number; pending_step: { step: string; payload: any } | null; last_error: string | null;
  info_requests: number; channel: Channel; market: string; chat_token_hash: string | null; created_at: string; updated_at: string;
}

const ESCALATE_INTENTS: Record<string, string> = {
  offer_or_negotiation: "Customer wants to make an offer / negotiate. Offers are financial decisions and must be handled by a human negotiator.",
  mortgage_advice: "Customer asked for mortgage advice. Regulated advice must come from a qualified mortgage adviser, not the AI.",
  complaint: "Customer complaint - requires a human response under the agency's complaints procedure.",
  human_requested: "Customer asked to speak to a person.",
};
const MAX_INFO_REQUESTS = 2;

export interface InboundResult { status: "processed" | "duplicate" | "human_control"; workflowId: string | null; state: WorkflowState | null; message: string; chatToken?: string }
export interface OrchestratorDeps {
  db: DB; services: Services; gateway: ToolGateway; runner: AgentRunner; audit: AuditLog; clock: Clock;
  settings: Settings; leads: LeadService; jobs: JobQueue; market: () => Market; composer?: QuestionComposer; crmSyncEnabled: () => boolean;
}

export const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

export class Orchestrator {
  private locks = new Map<string, Promise<unknown>>();
  private scheduling: SchedulingAgent;
  private comms: CommunicationsAgent;
  private db: DB; private services: Services; private runner: AgentRunner; private audit: AuditLog; private clock: Clock;
  private settings: Settings; private leads: LeadService; private jobs: JobQueue;

  constructor(private d: OrchestratorDeps) {
    ({ db: this.db, services: this.services, runner: this.runner, audit: this.audit, clock: this.clock, settings: this.settings, leads: this.leads, jobs: this.jobs } = d);
    const harness = (agent: "scheduling" | "followup") => (wf: string) => ({ call: (tool: string, input: unknown) => d.gateway.call(agent, wf, tool, input) });
    const cfg: CommsConfig = { agencyName: () => d.settings.get("agency.name"), footer: () => d.settings.get("agency.replyFooter"), manager: () => d.settings.get("agency.managerName") };
    this.scheduling = new SchedulingAgent(harness("scheduling"));
    this.comms = new CommunicationsAgent(harness("followup"), cfg, d.composer);
  }

  /* --------------------------- persistence --------------------------- */
  get(id: string): WorkflowRow {
    const r = this.db.prepare("SELECT * FROM workflows WHERE id = ?").get(id) as any;
    if (!r) throw new AppError("NOT_FOUND", `Workflow ${id} not found`);
    return {
      ...r,
      requirements: BuyerRequirements.parse({ ...EMPTY_REQUIREMENTS, ...json.parse(r.requirements, {}) }),
      missing: json.parse(r.missing, []),
      shortlist: json.parse(r.shortlist, []),
      stretch_options: json.parse(r.stretch_options, []),
      proposed_slots: json.parse(r.proposed_slots, []),
      booking: json.parse(r.booking, null),
      flags: json.parse(r.flags, []),
      pending_step: json.parse(r.pending_step, null),
    };
  }

  list(): (WorkflowRow & { contact_email: string; contact_name: string | null; lead_status: string; lead_score: number })[] {
    const rows = this.db.prepare(`SELECT w.id, c.email AS contact_email, c.name AS contact_name, l.status AS lead_status, l.score AS lead_score
      FROM workflows w JOIN contacts c ON c.id = w.contact_id LEFT JOIN leads l ON l.id = w.lead_id WHERE c.erased_at IS NULL ORDER BY w.updated_at DESC`).all() as any[];
    return rows.map((r) => ({ ...this.get(r.id), contact_email: r.contact_email, contact_name: r.contact_name, lead_status: r.lead_status, lead_score: r.lead_score }));
  }

  private save(id: string, patch: Partial<Omit<WorkflowRow, "id">>) {
    const cur = this.get(id);
    const next = { ...cur, ...patch };
    if (patch.state && patch.state !== cur.state) {
      this.audit.record({ workflowId: id, actor: "orchestrator", action: "state_change", input: { from: cur.state }, output: { to: patch.state }, status: "info" });
    }
    this.db.prepare(`UPDATE workflows SET state=?, requirements=?, missing=?, shortlist=?, stretch_options=?, proposed_slots=?, booking=?, flags=?, human_control=?,
      pending_step=?, last_error=?, info_requests=?, channel=?, updated_at=? WHERE id=?`).run(
      next.state, JSON.stringify(next.requirements), JSON.stringify(next.missing), JSON.stringify(next.shortlist), JSON.stringify(next.stretch_options),
      JSON.stringify(next.proposed_slots), next.booking ? JSON.stringify(next.booking) : null, JSON.stringify(next.flags), next.human_control,
      next.pending_step ? JSON.stringify(next.pending_step) : null, next.last_error, next.info_requests, next.channel, this.clock.now().toISOString(), id);
    if (patch.state || patch.requirements || patch.booking !== undefined || patch.human_control !== undefined) this.refreshLead(id);
  }

  /** Deterministic lead scoring/status + outbound CRM sync (never blocks the workflow). */
  private refreshLead(wfId: string) {
    const wf = this.get(wfId);
    try {
      const before = this.services.crm.getLead(wf.lead_id).status;
      const lead = this.leads.refresh(wf.lead_id);
      if (lead.status !== before) {
        this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "lead_status_change", input: { from: before }, output: { to: lead.status, score: lead.score }, status: "info" });
        if (this.d.crmSyncEnabled() && ["QUALIFIED", "HIGH_PRIORITY", "VIEWING_BOOKED", "FOLLOW_UP", "ESCALATED", "NURTURE", "CLOSED"].includes(lead.status)) {
          this.jobs.enqueue("crm_sync", { workflowId: wfId, payload: { leadId: lead.id, status: lead.status }, dedupeKey: `crm:${lead.id}:${lead.status}:${lead.updated_at}` });
        }
      }
    } catch (e) {
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "lead_refresh_failed", output: { message: (e as Error).message }, status: "error" });
    }
  }

  private contactOf(wf: WorkflowRow): { email: string; name: string | null } {
    const c = this.services.crm.getContact(wf.contact_id);
    return { email: c.email, name: c.name };
  }

  /** Serialise work per workflow so concurrent messages cannot interleave. */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }

  /** Runs a step; on failure the workflow goes to FAILED with enough context to retry that exact step. */
  private async step(wfId: string, step: string, payload: any, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      const wf = this.get(wfId);
      if (wf.pending_step?.step === step) this.save(wfId, { pending_step: null, last_error: null });
    } catch (err) {
      const e = err instanceof AppError ? err : new AppError("AGENT_ERROR", (err as Error).message);
      if (e.code === "OPTED_OUT") {
        this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "message_blocked_opted_out", input: { step }, status: "skipped" });
        return;
      }
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "step_failed", input: { step, payload }, output: { code: e.code, message: e.message }, status: "error" });
      this.save(wfId, { state: "FAILED", pending_step: { step, payload }, last_error: `${e.code}: ${e.message}` });
      try {
        this.services.notifications.notify({ recipient: this.settings.get("agency.managerName"), channel: "dashboard", title: `Workflow ${wfId} failed at step "${step}"`, body: `${e.message}. Use Retry on the dashboard once the issue is resolved.`, workflowId: wfId });
      } catch { /* notification store may itself be down; the dashboard still shows FAILED */ }
    }
  }

  /* ------------------------- scheduling helpers ------------------------- */
  /** Moves a send time out of the agency's quiet hours (London time). */
  nextAllowedTime(d: Date): Date {
    const start = this.settings.get("followup.quietHoursStart");
    const end = this.settings.get("followup.quietHoursEnd");
    const local = toLocal(d);
    const hour = Number(local.slice(11, 13));
    const quiet = start > end ? hour >= start || hour < end : hour >= start && hour < end;
    if (!quiet) return d;
    const day = hour >= start && start > end ? addMinutes(`${local.slice(0, 10)}T00:00`, 1440).slice(0, 10) : local.slice(0, 10);
    return new Date(localToUtcIso(`${day}T${String(end).padStart(2, "0")}:00`));
  }

  private scheduleUnansweredReminder(wfId: string, round: number) {
    if (this.settings.get("followup.maxReminders") < 1) return;
    const hours = this.settings.get("followup.unansweredHours");
    const runAt = this.nextAllowedTime(new Date(this.clock.now().getTime() + hours * 3600_000));
    this.jobs.enqueue("followup_unanswered", { workflowId: wfId, runAt, payload: { round }, dedupeKey: `unanswered:${wfId}:${round}` });
  }

  private scheduleViewingJobs(wfId: string, booking: { eventId: string; slot: ViewingSlot }) {
    const startUtc = new Date(localToUtcIso(booking.slot.start));
    const endUtc = new Date(localToUtcIso(booking.slot.end));
    const remH = this.settings.get("followup.viewingReminderHours");
    if (remH > 0) {
      const at = new Date(startUtc.getTime() - remH * 3600_000);
      if (at > this.clock.now()) this.jobs.enqueue("viewing_reminder", { workflowId: wfId, runAt: this.nextAllowedTime(at), payload: { eventId: booking.eventId }, dedupeKey: `reminder:${booking.eventId}` });
    }
    const fuAt = this.nextAllowedTime(new Date(endUtc.getTime() + this.settings.get("followup.postViewingHours") * 3600_000));
    this.jobs.enqueue("followup_post_viewing", { workflowId: wfId, runAt: fuAt, payload: { eventId: booking.eventId }, dedupeKey: `postviewing:${booking.eventId}` });
  }

  private history(wfId: string, limit = 6): string[] {
    const rows = this.db.prepare("SELECT direction, body FROM emails WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(wfId, limit) as { direction: string; body: string }[];
    return rows.reverse().map((r) => `${r.direction === "inbound" ? "BUYER" : "AGENCY"}: ${r.body.slice(0, 800)}`);
  }

  /* ------------------------------ inbound ------------------------------ */
  async handleInbound(raw: unknown): Promise<InboundResult> {
    const parsed = InboundEmail.safeParse(raw);
    if (!parsed.success) {
      this.audit.record({ actor: "orchestrator", action: "inbound_rejected", input: { keys: Object.keys((raw as object) ?? {}) }, output: parsed.error.issues, status: "error" });
      throw new AppError("VALIDATION_ERROR", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), parsed.error.issues);
    }
    const email = parsed.data;
    let rec;
    try {
      rec = this.services.email.recordInbound({ messageId: email.messageId, from: email.from, subject: email.subject, body: email.body, inReplyTo: email.inReplyTo, channel: email.channel });
    } catch (e) {
      if (e instanceof AppError && e.code === "DUPLICATE") {
        this.audit.record({ actor: "orchestrator", action: "duplicate_ignored", input: { messageId: email.messageId }, status: "skipped" });
        return { status: "duplicate", workflowId: null, state: null, message: "Duplicate message ignored (already processed)" };
      }
      throw e;
    }
    return this.withLock(email.from.toLowerCase(), async () => {
      const existing = this.findActiveWorkflow(email.from);
      if (existing) {
        this.services.email.attachToWorkflow(rec.id, existing.id);
        // Any reply cancels the "you haven't answered" reminder for this round.
        this.jobs.cancel({ workflowId: existing.id, kinds: ["followup_unanswered"] }, "customer replied");
        if (existing.channel !== email.channel) this.save(existing.id, { channel: email.channel });
        return this.handleReply(this.get(existing.id), email);
      }
      return this.startWorkflow(email, rec.id);
    });
  }

  private findActiveWorkflow(email: string): WorkflowRow | null {
    const r = this.db.prepare(`SELECT w.id FROM workflows w JOIN contacts c ON c.id = w.contact_id
      WHERE c.email = ? AND w.state <> 'CLOSED' ORDER BY w.created_at DESC LIMIT 1`).get(email.toLowerCase()) as any;
    return r ? this.get(r.id) : null;
  }

  private async startWorkflow(email: InboundEmail, emailRecId: string): Promise<InboundResult> {
    const wfId = newId("WF");
    let rec;
    try {
      rec = (await this.runner.run(receptionist, wfId, { email, existing: null })).output;
    } catch (e) {
      // Nothing durable was created: release the Message-ID so the provider's redelivery is processed.
      this.db.prepare("DELETE FROM emails WHERE id = ?").run(emailRecId);
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "intake_failed_redelivery_allowed", output: { message: (e as Error).message }, status: "error" });
      throw e;
    }
    const contact = this.services.crm.getContact(rec.contactId);
    if (contact.opted_out_at) {
      // The person contacted us again themselves: lift the opt-out for this enquiry and record why.
      this.services.crm.setOptOut(contact.id, false);
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "opt_out_lifted_customer_initiated", status: "info" });
    }
    if (email.marketingConsent !== undefined) this.recordConsent(contact.id, "marketing_emails", email.marketingConsent, email.channel);
    const now = this.clock.now().toISOString();
    let chatToken: string | undefined;
    if (email.channel === "web_chat") chatToken = crypto.randomBytes(24).toString("base64url");
    this.db.prepare(`INSERT INTO workflows (id,contact_id,lead_id,state,requirements,channel,market,chat_token_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(wfId, rec.contactId, rec.leadId!, "NEW", JSON.stringify(EMPTY_REQUIREMENTS), email.channel, this.d.market().id, chatToken ? hashToken(chatToken) : null, now, now);
    this.services.email.attachToWorkflow(emailRecId, wfId);
    this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "workflow_created", output: { intent: rec.intent, contactId: rec.contactId, newContact: rec.isNewContact, channel: email.channel }, status: "info" });
    this.refreshLead(wfId);

    if (ESCALATE_INTENTS[rec.intent.intent]) await this.escalate(wfId, ESCALATE_INTENTS[rec.intent.intent]);
    else if (rec.intent.intent === "unsubscribe") await this.optOut(wfId, "customer");
    else if (rec.intent.intent === "other" && rec.intent.confidence < 0.6) await this.escalate(wfId, `Unclear enquiry (${rec.intent.reason}) - needs human triage.`);
    else await this.step(wfId, "qualify", { message: `${email.subject}\n${email.body}`, fromName: email.fromName }, () => this.qualify(wfId, `${email.subject}\n${email.body}`, email.fromName));
    const wf = this.get(wfId);
    return { status: "processed", workflowId: wfId, state: wf.state, message: `Workflow ${wfId} is now ${wf.state}`, chatToken };
  }

  private async handleReply(wf: WorkflowRow, email: InboundEmail): Promise<InboundResult> {
    const done = (msg: string): InboundResult => ({ status: "processed", workflowId: wf.id, state: this.get(wf.id).state, message: msg });
    if (wf.human_control) {
      this.audit.record({ workflowId: wf.id, actor: "orchestrator", action: "reply_routed_to_human", input: { messageId: email.messageId }, status: "skipped" });
      this.services.notifications.notify({ recipient: "Assigned negotiator", channel: "dashboard", title: "Customer replied (you are in control)", body: email.body.slice(0, 500), workflowId: wf.id });
      this.refreshLead(wf.id);
      return { status: "human_control", workflowId: wf.id, state: wf.state, message: "A person is handling this conversation; the message was passed to staff." };
    }
    const { output: rec } = await this.runner.run(receptionist, wf.id, { email, existing: { contactId: wf.contact_id, state: wf.state } });
    const intent = rec.intent.intent;
    if (intent === "unsubscribe") { await this.optOut(wf.id, "customer"); return done("Customer opted out; all automated messages stopped"); }
    if (ESCALATE_INTENTS[intent]) { await this.escalate(wf.id, ESCALATE_INTENTS[intent]); return done("Escalated to a human"); }
    const text = `${email.subject}\n${email.body}`;
    switch (wf.state) {
      case "AWAITING_CUSTOMER_INFO":
      case "NO_MATCH":
      case "NEW":
        await this.step(wf.id, "qualify", { message: text, fromName: email.fromName }, () => this.qualify(wf.id, text, email.fromName));
        return done("Requirements updated");
      case "SHORTLIST_SENT": {
        if (intent === "stretch_consent") {
          this.save(wf.id, { requirements: { ...wf.requirements, stretchConsent: true } });
          this.audit.record({ workflowId: wf.id, actor: "customer", action: "stretch_options_permitted", status: "info" });
          await this.step(wf.id, "match", {}, () => this.match(wf.id));
          return done("Buyer agreed to see stretch options; new shortlist prepared");
        }
        const choice = parseSlotChoice(email.body);
        if (choice == null) {
          // A reply with new requirements re-qualifies; anything else goes to a person.
          const before = JSON.stringify(wf.requirements);
          await this.step(wf.id, "qualify_update", { message: text }, () => this.updateRequirementsOnly(wf.id, text, email.fromName));
          if (JSON.stringify(this.get(wf.id).requirements) !== before) { await this.step(wf.id, "match", {}, () => this.match(wf.id)); return done("Requirements changed; new shortlist prepared"); }
          await this.escalate(wf.id, "Customer replied to the shortlist without choosing a viewing option - needs human review.");
          return done("Escalated");
        }
        await this.step(wf.id, "book", { choice }, () => this.book(wf.id, choice));
        return done("Viewing selection processed");
      }
      default:
        this.services.notifications.notify({ recipient: "Assigned negotiator", channel: "dashboard", title: `Customer replied (state ${wf.state})`, body: email.body.slice(0, 500), workflowId: wf.id });
        this.audit.record({ workflowId: wf.id, actor: "orchestrator", action: "reply_forwarded_to_staff", status: "info" });
        return done("Reply forwarded to staff");
    }
  }

  /* ------------------------------- steps ------------------------------- */
  private async runQualification(wfId: string, message: string, fromName?: string) {
    const wf = this.get(wfId);
    const { output } = await this.runner.run(qualification, wfId, {
      leadId: wf.lead_id, contactId: wf.contact_id, current: wf.requirements, message, fromName, history: this.history(wfId), market: this.d.market(),
    });
    // Guardrails: never trust the model's view of completeness or consent.
    const requirements = BuyerRequirements.parse({ ...output.requirements, stretchConsent: output.requirements.stretchConsent && /over|above|stretch|higher/i.test(message) ? true : wf.requirements.stretchConsent });
    return { output, requirements, missing: computeMissing(requirements) };
  }

  private async updateRequirementsOnly(wfId: string, message: string, fromName?: string) {
    const { requirements, missing } = await this.runQualification(wfId, message, fromName);
    if (!missing.length) this.save(wfId, { requirements, missing });
  }

  private async qualify(wfId: string, message: string, fromName?: string) {
    const wf = this.get(wfId);
    const { output, requirements, missing } = await this.runQualification(wfId, message, fromName);
    const flags = new Set(wf.flags);
    if (output.outOfAreaMentions.length) flags.add("out_of_area_mentioned");
    this.save(wfId, { requirements, missing, flags: [...flags] });
    const { email, name } = this.contactOf(wf);

    if (missing.length || output.invalidNotes.length) {
      if (wf.info_requests >= MAX_INFO_REQUESTS) {
        await this.escalate(wfId, `Required information still missing after ${MAX_INFO_REQUESTS} requests: ${missing.join(", ")}.`);
        return;
      }
      // Ask only what is still missing: never repeat a question the buyer already answered.
      const ask = [...new Set([...missing, ...(output.invalidNotes.length ? ["maxBudget"] : [])])];
      if (wf.info_requests === 0) {
        if (!requirements.preferredAreas.length) ask.push("preferredAreas");
        if (!requirements.viewingPreferences.length) ask.push("viewingPreferences");
      }
      const extra: string[] = [];
      if (output.invalidNotes.length) extra.push(`We couldn't use some details (${output.invalidNotes.join("; ")}).`);
      if (output.outOfAreaMentions.length) extra.push(`We specialise in ${this.d.market().name} only, so we'll search there.`);
      await this.comms.askForInfo(wfId, email, name, ask, extra, wf.channel);
      this.save(wfId, { state: "AWAITING_CUSTOMER_INFO", info_requests: wf.info_requests + 1 });
      this.scheduleUnansweredReminder(wfId, wf.info_requests + 1);
      return;
    }
    this.save(wfId, { state: "QUALIFIED" });
    await this.match(wfId);
  }

  private propertyOk(p: Property, r: BuyerRequirements, allowAboveBudgetPct: number): boolean {
    const types = r.propertyType === "flat" ? ["flat", "maisonette"] : r.propertyType === "house" ? ["house"] : null;
    return p.status === "available" && this.d.market().postcodeDistricts.includes(p.postcode_district)
      && (!r.maxBudget || p.price <= r.maxBudget * (1 + allowAboveBudgetPct / 100))
      && (r.minBedrooms == null || p.bedrooms >= r.minBedrooms) && (!types || types.includes(p.type));
  }

  private async match(wfId: string) {
    const wf = this.get(wfId);
    const r = wf.requirements;
    const stretchPct = this.settings.get("matching.stretchPercent");
    const { output } = await this.runner.run(matching, wfId, { leadId: wf.lead_id, contactId: wf.contact_id, requirements: r, maxResults: this.settings.get("matching.maxResults"), stretchPercent: stretchPct });
    // Guardrail: re-validate every property the agent returned against the hard rules.
    const props = new Map<string, Property>();
    const check = (items: ShortlistItem[], allowPct: number) => items.flatMap((item) => {
      let p: Property;
      try { p = this.services.properties.get(item.propertyId); } catch { return []; }
      if (!this.propertyOk(p, r, allowPct)) {
        this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "guardrail_removed_property", input: item, status: "info" });
        return [];
      }
      props.set(p.id, p);
      return [{ ...item, withinBudget: !r.maxBudget || p.price <= r.maxBudget }];
    });
    const strict = check(output.shortlist, 0);
    const stretch = check(output.stretchOptions ?? [], stretchPct).filter((s) => !s.withinBudget);
    const shortlist = r.stretchConsent ? [...strict, ...stretch] : strict;
    const { email, name } = this.contactOf(wf);
    if (!shortlist.length) {
      this.save(wfId, { shortlist: [], stretch_options: stretch, flags: [...new Set([...wf.flags, "no_match"])] });
      await this.comms.noMatch(wfId, email, name, describeRequirements(r), wf.channel);
      this.services.notifications.notify({
        recipient: "Assigned negotiator", channel: "dashboard", title: "No matching property",
        body: `${describeRequirements(r)} Alternatives for discussion: ${output.alternatives.map((a) => `${a.propertyId} (${a.note})`).join("; ") || "none"}.${stretch.length ? ` ${stretch.length} stretch option(s) above budget exist.` : ""}`, workflowId: wfId,
      });
      this.save(wfId, { state: "NO_MATCH" });
      return;
    }
    const slots = await this.scheduling.propose(wfId, shortlist.slice(0, 3).map((s) => s.propertyId), r.viewingPreferences);
    const cfg = { agencyName: () => this.settings.get("agency.name"), footer: () => this.settings.get("agency.replyFooter"), manager: () => this.settings.get("agency.managerName") };
    const draft = shortlistEmail(cfg, name, shortlist, props, slots, r.stretchConsent ? 0 : stretch.length);
    const approvalId = newId("APR");
    const summary = `${shortlist.length} propert${shortlist.length === 1 ? "y" : "ies"} and ${slots.length} viewing slot(s) for ${name ?? email}. ${describeRequirements(r)}${r.stretchConsent && stretch.length ? ` Includes ${stretch.length} above-budget option(s) the buyer agreed to see.` : ""}`;
    // A new shortlist supersedes any older pending one.
    this.db.prepare("UPDATE approvals SET status='rejected', decided_by='system', decision_note='Superseded by a newer shortlist', decided_at=? WHERE workflow_id=? AND status='pending'")
      .run(this.clock.now().toISOString(), wfId);
    this.db.prepare("INSERT INTO approvals (id,workflow_id,kind,summary,payload,status,created_at) VALUES (?,?,?,?,?,'pending',?)")
      .run(approvalId, wfId, "send_shortlist", summary, JSON.stringify({ draft, shortlist, slots, stretchHeldBack: r.stretchConsent ? 0 : stretch.length }), this.clock.now().toISOString());
    this.save(wfId, { shortlist, stretch_options: stretch, proposed_slots: slots, state: "AWAITING_APPROVAL" });
    this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "approval_requested", output: { approvalId, summary }, status: "info" });
    if (!this.settings.get("approvals.requireShortlistApproval")) {
      this.db.prepare("UPDATE approvals SET status='approved', decided_by='policy:auto-approve', decided_at=? WHERE id=?").run(this.clock.now().toISOString(), approvalId);
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "approval_auto_approved_by_setting", input: { approvalId }, status: "info" });
      await this.sendShortlist(wfId, approvalId);
      return;
    }
    await this.comms.approvalNeeded(wfId, summary);
  }

  private async sendShortlist(wfId: string, approvalId: string) {
    const a = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as any;
    const payload = json.parse<{ draft: { subject: string; body: string } }>(a.payload, null as any);
    const wf = this.get(wfId);
    const { email } = this.contactOf(wf);
    let body = payload.draft.body;
    if (a.decision_note) body = body.replace("\n\nKind regards,", `\n\nA note from our negotiator: ${a.decision_note}\n\nKind regards,`);
    await this.comms.sendDraft(wfId, email, { subject: payload.draft.subject, body }, wf.channel);
    this.save(wfId, { state: "SHORTLIST_SENT" });
  }

  private async book(wfId: string, choice: number | string) {
    const wf = this.get(wfId);
    const slot = wf.proposed_slots.find((s) => s.slotId === (typeof choice === "number" ? `S${choice}` : choice));
    const { email, name } = this.contactOf(wf);
    const props = new Map(wf.shortlist.map((s) => [s.propertyId, this.services.properties.get(s.propertyId)]));
    if (!slot) {
      await this.comms.slotTaken(wfId, email, name, wf.proposed_slots, props, wf.channel);
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "invalid_slot_choice", input: { choice }, status: "info" });
      return;
    }
    if (wf.booking) throw new AppError("INVALID_STATE", "A viewing is already booked for this journey");
    try {
      const ev = await this.scheduling.book(wfId, slot, wf.contact_id, name ?? email, wf.lead_id);
      this.save(wfId, { booking: { eventId: ev.id, slot }, state: "VIEWING_BOOKED" });
      this.jobs.enqueue("calendar_sync", { workflowId: wfId, payload: { eventId: ev.id }, dedupeKey: `calsync:${ev.id}` });
    } catch (e) {
      if (e instanceof AppError && e.code === "CONFLICT") {
        this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "slot_conflict_replanning", input: slot, output: e.message, status: "info" });
        const alternatives = await this.scheduling.propose(wfId, wf.shortlist.slice(0, 3).map((s) => s.propertyId), wf.requirements.viewingPreferences, [`${slot.propertyId}|${slot.start}`]);
        if (!alternatives.length) { await this.escalate(wfId, "Chosen viewing slot was taken and no alternative slots are available."); return; }
        this.save(wfId, { proposed_slots: alternatives });
        await this.comms.slotTaken(wfId, email, name, alternatives, props, wf.channel);
        return;
      }
      throw e;
    }
    await this.step(wfId, "confirm", {}, () => this.confirm(wfId));
  }

  private async confirm(wfId: string) {
    const wf = this.get(wfId);
    if (!wf.booking) throw new AppError("INVALID_STATE", "No booking to confirm");
    const { email, name } = this.contactOf(wf);
    const property = this.services.properties.get(wf.booking.slot.propertyId);
    const negotiator = this.services.calendar.getNegotiator(wf.booking.slot.negotiatorId);
    await this.comms.viewingConfirmed(wfId, { to: email, name, slot: wf.booking.slot, property, negotiator, contactId: wf.contact_id, channel: wf.channel });
    this.save(wfId, { state: "VIEWING_BOOKED" });
    this.scheduleViewingJobs(wfId, wf.booking);
  }

  private async escalate(wfId: string, reason: string) {
    const wf = this.get(wfId);
    this.save(wfId, { state: "ESCALATED", human_control: 1, flags: [...new Set([...wf.flags, "escalated"])] });
    this.jobs.cancel({ workflowId: wfId, kinds: ["followup_unanswered", "followup_post_viewing"] }, "escalated to a person");
    this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "escalated_to_human", output: { reason }, status: "info" });
    try { this.services.crm.addNote(wf.contact_id, "AI orchestrator", `Escalated to human: ${reason}`); } catch { /* best effort */ }
    this.leads.refresh(wf.lead_id, { escalationReason: reason });
    const { email, name } = this.contactOf(wf);
    await this.comms.escalated(wfId, email, name, `Workflow ${wfId}: ${reason}`, wf.channel);
  }

  /** Opt-out: stop everything, confirm once (transactional), record it. */
  async optOut(wfId: string, by: string) {
    const wf = this.get(wfId);
    const cancelled = this.jobs.cancel({ workflowId: wfId }, "customer opted out");
    const contact = this.services.crm.setOptOut(wf.contact_id, true);
    this.recordConsent(wf.contact_id, "service_messages", false, by === "customer" ? wf.channel : "staff");
    this.save(wfId, { state: "CLOSED" });
    this.audit.record({ workflowId: wfId, actor: by === "customer" ? "customer" : `human:${by}`, action: "opted_out", output: { jobsCancelled: cancelled }, status: "info" });
    try { await this.comms.optOutConfirmed(wfId, contact.email, contact.name, wf.channel); } catch { /* confirmation is best effort */ }
  }

  recordConsent(contactId: string, purpose: string, granted: boolean, source: string) {
    this.db.prepare("INSERT INTO consents (id,contact_id,purpose,granted,source,wording_version,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(newId("CNS"), contactId, purpose, granted ? 1 : 0, source, this.settings.get("privacy.noticeVersion"), this.clock.now().toISOString());
    if (purpose === "marketing_emails") this.services.crm.updateContact(contactId, { marketingConsent: granted });
  }

  /* ------------------------- human-in-the-loop ------------------------- */
  listApprovals(status?: string) {
    const rows = (status ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC").all()) as any[];
    return rows.map((r) => ({ ...r, payload: json.parse(r.payload, {}) }));
  }

  async decideApproval(approvalId: string, decision: "approved" | "rejected", by: string, note?: string) {
    const a = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as any;
    if (!a) throw new AppError("NOT_FOUND", `Approval ${approvalId} not found`);
    if (!by?.trim()) throw new AppError("VALIDATION_ERROR", "Approver name is required");
    return this.withLock(a.workflow_id, async () => {
      // Re-read inside the lock: two managers clicking at once cannot both decide.
      const cur = this.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approvalId) as { status: string };
      if (cur.status !== "pending") throw new AppError("INVALID_STATE", `Approval already ${cur.status}`);
      this.db.prepare("UPDATE approvals SET status=?, decided_by=?, decision_note=?, decided_at=? WHERE id=?")
        .run(decision, by, note ?? null, this.clock.now().toISOString(), approvalId);
      this.audit.record({ workflowId: a.workflow_id, actor: `human:${by}`, action: `approval_${decision}`, input: { approvalId, note }, status: "ok" });
      if (decision === "approved") {
        await this.step(a.workflow_id, "send_shortlist", { approvalId }, () => this.sendShortlist(a.workflow_id, approvalId));
      } else {
        this.save(a.workflow_id, { state: "ESCALATED", human_control: 1 });
      }
      return this.get(a.workflow_id);
    });
  }

  /** Booking-link path: customer picks a slot from the website instead of replying. */
  async selectSlot(wfId: string, slotId: string) {
    return this.withLock(wfId, async () => {
      const wf = this.get(wfId);
      if (wf.human_control) throw new AppError("INVALID_STATE", "A person is handling this customer");
      if (wf.state !== "SHORTLIST_SENT") throw new AppError("INVALID_STATE", `Cannot select a slot in state ${wf.state}`);
      this.audit.record({ workflowId: wfId, actor: "customer", action: "slot_selected_via_link", input: { slotId }, status: "info" });
      await this.step(wfId, "book", { choice: slotId }, () => this.book(wfId, slotId));
      return this.get(wfId);
    });
  }

  async takeOver(wfId: string, by: string) {
    this.get(wfId);
    this.save(wfId, { human_control: 1 });
    this.audit.record({ workflowId: wfId, actor: `human:${by}`, action: "human_took_control", status: "ok" });
    return this.get(wfId);
  }

  async release(wfId: string, by: string) {
    const wf = this.get(wfId);
    const state: WorkflowState = wf.state === "ESCALATED" ? (wf.booking ? "VIEWING_BOOKED" : wf.shortlist.length && wf.proposed_slots.length ? "SHORTLIST_SENT" : "AWAITING_CUSTOMER_INFO") : wf.state;
    this.save(wfId, { human_control: 0, state, info_requests: state === "AWAITING_CUSTOMER_INFO" ? 0 : wf.info_requests });
    this.audit.record({ workflowId: wfId, actor: `human:${by}`, action: "human_released_control", status: "ok" });
    return this.get(wfId);
  }

  async staffMessage(wfId: string, by: string, subject: string, body: string) {
    const wf = this.get(wfId);
    const { email } = this.contactOf(wf);
    const sent = this.services.email.send({ to: email, subject, body, workflowId: wfId, channel: wf.channel, generatedBy: `staff:${by}` });
    this.audit.record({ workflowId: wfId, actor: `human:${by}`, action: "staff_message_sent", output: { messageId: sent.id }, status: "ok" });
    return sent;
  }

  async close(wfId: string, by: string, reason: string) {
    const wf = this.get(wfId);
    if (wf.state === "CLOSED") throw new AppError("INVALID_STATE", "Already closed");
    const cancelled = this.jobs.cancel({ workflowId: wfId }, `closed by ${by}`);
    this.save(wfId, { state: "CLOSED", human_control: 1 });
    this.services.crm.addNote(wf.contact_id, by, `Lead closed: ${reason}`);
    this.audit.record({ workflowId: wfId, actor: `human:${by}`, action: "lead_closed", input: { reason }, output: { jobsCancelled: cancelled }, status: "ok" });
    return this.get(wfId);
  }

  /** Recovery: re-run the step that failed, with the original payload. */
  async retry(wfId: string) {
    return this.withLock(wfId, async () => {
      const wf = this.get(wfId);
      if (wf.state !== "FAILED" || !wf.pending_step) throw new AppError("INVALID_STATE", "Workflow is not in a failed state");
      const { step, payload } = wf.pending_step;
      this.audit.record({ workflowId: wfId, actor: "orchestrator", action: "retry_step", input: wf.pending_step, status: "info" });
      const restore: Record<string, WorkflowState> = { qualify: "NEW", qualify_update: "SHORTLIST_SENT", match: "QUALIFIED", send_shortlist: "AWAITING_APPROVAL", book: "SHORTLIST_SENT", confirm: "VIEWING_BOOKED", followup: "VIEWING_BOOKED" };
      this.save(wfId, { state: restore[step] ?? "NEW", last_error: null });
      const run: Record<string, () => Promise<void>> = {
        qualify: () => this.qualify(wfId, payload.message, payload.fromName),
        qualify_update: () => this.updateRequirementsOnly(wfId, payload.message),
        match: () => this.match(wfId),
        send_shortlist: () => this.sendShortlist(wfId, payload.approvalId),
        book: () => this.book(wfId, payload.choice),
        confirm: () => this.confirm(wfId),
        followup: () => this.followUp(wfId),
      };
      if (!run[step]) throw new AppError("INVALID_STATE", `Unknown step ${step}`);
      await this.step(wfId, step, payload, run[step]);
      return this.get(wfId);
    });
  }

  /* ----------------------------- follow-ups ----------------------------- */
  private async followUp(wfId: string) {
    const wf = this.get(wfId);
    if (!wf.booking) throw new AppError("INVALID_STATE", "No viewing booked for this workflow");
    if (wf.human_control) throw new AppError("INVALID_STATE", "A person is handling this workflow");
    const { email, name } = this.contactOf(wf);
    const property = this.services.properties.get(wf.booking.slot.propertyId);
    await this.comms.postViewing(wfId, { to: email, name, property, contactId: wf.contact_id, leadId: wf.lead_id, channel: wf.channel });
    this.save(wfId, { state: "FOLLOW_UP_SENT" });
    this.jobs.cancel({ workflowId: wfId, kinds: ["followup_post_viewing"] }, "follow-up already sent");
  }

  async runFollowUp(wfId: string) {
    return this.withLock(wfId, async () => {
      const wf = this.get(wfId);
      if (wf.state !== "VIEWING_BOOKED") throw new AppError("INVALID_STATE", `Follow-up only after a booked viewing (state ${wf.state})`);
      await this.step(wfId, "followup", {}, () => this.followUp(wfId));
      return this.get(wfId);
    });
  }

  /** Job handlers (called by the background job runner). Each re-checks state so stale jobs do nothing. */
  async jobPostViewing(wfId: string): Promise<void | { skipped: string }> {
    return this.withLock(wfId, async () => {
      const wf = this.get(wfId);
      if (wf.human_control) return { skipped: "person in control" };
      if (wf.state !== "VIEWING_BOOKED") return { skipped: `state is ${wf.state}` };
      await this.step(wfId, "followup", {}, () => this.followUp(wfId));
    });
  }

  async jobUnanswered(wfId: string, round: number): Promise<void | { skipped: string }> {
    return this.withLock(wfId, async () => {
      const wf = this.get(wfId);
      if (wf.human_control) return { skipped: "person in control" };
      if (wf.state !== "AWAITING_CUSTOMER_INFO" || wf.info_requests !== round) return { skipped: "buyer already replied" };
      const { email, name } = this.contactOf(wf);
      await this.comms.reminder(wfId, email, name, wf.missing.length ? wf.missing : ["timeframe"], wf.channel);
      this.audit.record({ workflowId: wfId, actor: "followup", action: "unanswered_reminder_sent", input: { round }, status: "info" });
      this.refreshLead(wfId);
    });
  }

  async jobViewingReminder(wfId: string, eventId: string): Promise<void | { skipped: string }> {
    const wf = this.get(wfId);
    if (wf.human_control) return { skipped: "person in control" };
    if (!wf.booking || wf.booking.eventId !== eventId || wf.state !== "VIEWING_BOOKED") return { skipped: "booking changed" };
    const { email, name } = this.contactOf(wf);
    await this.comms.viewingReminder(wfId, email, name, wf.booking.slot, this.services.properties.get(wf.booking.slot.propertyId), wf.channel);
  }

  /** Web chat: resolve a chat token to its workflow (constant-time hash lookup). */
  workflowForChatToken(token: string): WorkflowRow {
    const r = this.db.prepare("SELECT id FROM workflows WHERE chat_token_hash = ?").get(hashToken(token)) as { id: string } | undefined;
    if (!r) throw new AppError("NOT_FOUND", "Conversation not found");
    return this.get(r.id);
  }
}
