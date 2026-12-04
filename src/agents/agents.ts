import { z } from "zod";
import { BuyerRequirements, EMPTY_REQUIREMENTS, IntentClassification, InboundEmail, REQUIRED_FIELDS, type ViewingSlot, type WorkflowState } from "../shared/types.js";
import { classifyIntent, extractRequirements } from "./nlu.js";
import type { AgentHarness, AgentSpec } from "./runner.js";
import type { Property, Channel } from "../core/systems.js";
import type { Contact, Lead } from "../core/crm.js";
import { humanDateTime } from "../shared/clock.js";
import type { Market } from "../config/markets.js";

/* ====================================================================
 * Shared helpers / guardrails (used by agents AND re-checked by the
 * orchestrator so the LLM can never bypass them)
 * ==================================================================== */
export function computeMissing(r: BuyerRequirements): string[] {
  return REQUIRED_FIELDS.filter((f) => (f === "mortgageStatus" ? r.mortgageStatus === "unknown" : r[f] == null));
}

/** Latest stated value wins, so corrections ("actually 3 bedrooms") replace earlier answers. */
export function mergeRequirements(base: BuyerRequirements, patch: Partial<BuyerRequirements>): BuyerRequirements {
  const out: BuyerRequirements = { ...EMPTY_REQUIREMENTS, ...base };
  for (const [k, v] of Object.entries(patch) as [keyof BuyerRequirements, any][]) {
    if (v == null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (k === "mortgageStatus" && v === "unknown") continue;
    if (k === "stretchConsent" && v === false) continue; // consent is only ever granted explicitly
    (out as any)[k] = v;
  }
  return BuyerRequirements.parse(out);
}

export const FIELD_QUESTIONS: Record<string, string> = {
  maxBudget: "What is your maximum purchase budget?",
  propertyType: "Are you looking for a flat/apartment, a house, or would you consider either?",
  minBedrooms: "How many bedrooms do you need as a minimum?",
  timeframe: "When are you hoping to buy (for example, within 3 months)?",
  mortgageStatus: "How will you fund the purchase - are you a cash buyer, do you already have a mortgage agreement in principle, or will you need to arrange a mortgage? (We only need to know your position - we don't give mortgage advice.)",
  preferredAreas: "Is there a particular part of Roehampton you prefer (e.g. Roehampton Village, Roehampton Lane, Dover House Estate, Alton Estate) or is anywhere in Roehampton fine?",
  viewingPreferences: "When suits you for viewings - weekday daytime, weekday evenings, Saturdays or Sundays?",
};

/* ====================================================================
 * 1. Receptionist - intake, identity, de-duplication, intent triage
 * ==================================================================== */
export const ReceptionistOutput = z.object({
  intent: IntentClassification,
  contactId: z.string(),
  leadId: z.string().nullable(),
  isNewContact: z.boolean(),
  customerName: z.string().nullable(),
});
export type ReceptionistOutput = z.infer<typeof ReceptionistOutput>;
export interface ReceptionistInput { email: InboundEmail; existing: { contactId: string; state: WorkflowState } | null }

export const receptionist: AgentSpec<ReceptionistInput, ReceptionistOutput> = {
  name: "receptionist",
  purpose: "Receive every enquiry, recognise returning customers, create or update the CRM contact without duplicates, open (or reuse) the lead, and classify the intent so the orchestrator can route it.",
  usesLlm: true,
  systemPrompt: `You are the AI Receptionist for a residential sales estate agency covering Roehampton, London SW15.
For each inbound message:
1. crm_find_contact with the sender email. If none exists, crm_create_contact (source = the channel). Never create a duplicate.
2. If the customer gives a name, phone or preferred contact method not on the contact, crm_update_contact.
3. If there is NO existing workflow: crm_find_open_lead; reuse it if present, otherwise crm_create_lead. If there is an existing workflow, do not open a lead (leadId = null).
4. Add a short factual crm_add_note summarising the message.
5. Classify the intent: offer_or_negotiation (offers / price negotiation), mortgage_advice (asks for advice on mortgages or borrowing), complaint, human_requested (asks for a person or a call), unsubscribe (stop contacting), slot_selection (picks a proposed viewing option), stretch_consent (agrees to see homes slightly above budget), info_reply (answers our questions), buyer_enquiry, other.
Never give financial, legal or mortgage advice. Never invent facts. Finish by calling submit_result.`,
  output: ReceptionistOutput,
  userPrompt: ({ email, existing }) =>
    `Inbound ${email.channel} from ${email.fromName ?? "(no name)"} <${email.from}>${email.fromPhone ? ` phone ${email.fromPhone}` : ""}\nSubject: ${email.subject}\n\n${email.body}\n\nExisting workflow: ${existing ? JSON.stringify(existing) : "none"}`,
  async policy({ email, existing }, h) {
    const intent = classifyIntent(`${email.subject}\n${email.body}`, existing?.state ?? null);
    const ex = extractRequirements(email.body, email.fromName);
    const phone = email.fromPhone ?? ex.phone ?? null;
    let contact = await h.call<Contact | null>("crm_find_contact", { email: email.from });
    const isNewContact = !contact;
    if (!contact) {
      contact = await h.call<Contact>("crm_create_contact", { email: email.from, name: ex.name ?? null, phone, source: email.channel, preferredContactMethod: email.preferredContactMethod });
    } else if ((ex.name && !contact.name) || (phone && !contact.phone) || (email.preferredContactMethod && email.preferredContactMethod !== contact.preferred_contact_method)) {
      contact = await h.call<Contact>("crm_update_contact", { contactId: contact.id, name: ex.name && !contact.name ? ex.name : undefined, phone: phone && !contact.phone ? phone : undefined, preferredContactMethod: email.preferredContactMethod });
    }
    let leadId: string | null = null;
    if (!existing) {
      const open = await h.call<Lead | null>("crm_find_open_lead", { contactId: contact.id });
      leadId = open ? open.id : (await h.call<{ id: string }>("crm_create_lead", { contactId: contact.id, source: email.channel })).id;
    }
    await h.call("crm_add_note", { contactId: contact.id, body: `Inbound ${email.channel}: "${email.subject || "(no subject)"}". Intent: ${intent.intent} (${Math.round(intent.confidence * 100)}%).` });
    return { intent, contactId: contact.id, leadId, isNewContact, customerName: contact.name ?? ex.name ?? null };
  },
};

/* ====================================================================
 * 2. Qualification - requirement extraction, corrections, gap analysis
 * ==================================================================== */
export const QualificationOutput = z.object({
  requirements: BuyerRequirements,
  missingFields: z.array(z.string()),
  invalidNotes: z.array(z.string()),
  outOfAreaMentions: z.array(z.string()),
  summary: z.string(),
});
export type QualificationOutput = z.infer<typeof QualificationOutput>;
export interface QualificationInput { leadId: string; contactId: string; current: BuyerRequirements; message: string; fromName?: string; history?: string[]; market?: Market }

export const qualification: AgentSpec<QualificationInput, QualificationOutput> = {
  name: "qualification",
  purpose: "Turn the buyer's messages into a validated buyer profile, apply corrections, merge with what is known and list what is still missing before a search can run.",
  usesLlm: true,
  systemPrompt: `You are the AI Qualification Agent for a residential sales estate agency in Roehampton, London SW15.
Merge the buyer's latest message into the current requirements. The latest statement wins: if the buyer corrects something ("actually 3 bedrooms", "budget is now £450k"), replace the old value.
Only record facts the buyer actually stated. Leave a field null (mortgageStatus "unknown") if not stated. Never infer a budget from a mortgage, deposit or salary amount.
propertyType: "flat" (includes apartments/maisonettes), "house" or "either". viewingPreferences: weekday_daytime, weekday_evening, saturday, sunday, any.
depositInfo: record ONLY if the buyer volunteers it; never ask for it. stretchConsent: true ONLY if the buyer explicitly agrees to see homes above their budget.
Required before searching: maxBudget, propertyType, minBedrooms, timeframe, mortgageStatus. List missing ones in missingFields.
Note implausible values in invalidNotes and places outside Roehampton in outOfAreaMentions.
Save the merged requirements with crm_update_lead and add a crm_add_note summary. You collect facts only - never give mortgage or financial advice. Finish with submit_result.`,
  output: QualificationOutput,
  userPrompt: (i) => `Lead ${i.leadId}, contact ${i.contactId}.\nCurrent requirements: ${JSON.stringify(i.current)}\n\nRecent conversation (oldest first):\n${(i.history ?? []).join("\n---\n") || "(none)"}\n\nLatest buyer message:\n${i.message}`,
  async policy(i, h) {
    const ex = extractRequirements(i.message, i.fromName, i.market);
    const requirements = mergeRequirements(i.current ?? EMPTY_REQUIREMENTS, ex.requirements);
    const missingFields = computeMissing(requirements);
    await h.call("crm_update_lead", { leadId: i.leadId, requirements });
    const summary = describeRequirements(requirements) + (missingFields.length ? ` Missing: ${missingFields.join(", ")}.` : " Fully qualified.");
    await h.call("crm_add_note", { contactId: i.contactId, body: `Requirements updated. ${summary}` });
    return { requirements, missingFields, invalidNotes: ex.invalid, outOfAreaMentions: ex.outOfAreaMentions, summary };
  },
};

export function describeRequirements(r: BuyerRequirements): string {
  const parts = [
    r.minBedrooms != null ? `${r.minBedrooms}+ bed` : null,
    r.propertyType ? (r.propertyType === "either" ? "flat or house" : r.propertyType) : null,
    r.maxBudget ? `up to £${r.maxBudget.toLocaleString("en-GB")}` : null,
    r.preferredAreas.length ? `areas: ${r.preferredAreas.join(", ")}` : null,
    r.timeframe ? `timeframe: ${r.timeframe}` : null,
    r.mortgageStatus !== "unknown" ? `funding: ${r.mortgageStatus.replace(/_/g, " ")}` : null,
    r.viewingPreferences.length ? `viewings: ${r.viewingPreferences.join("/").replace(/_/g, " ")}` : null,
    r.mustHaves.length ? `wants: ${r.mustHaves.join(", ")}` : null,
  ].filter(Boolean);
  return parts.length ? `Buyer wants ${parts.join(", ")}.` : "No requirements captured yet.";
}

/* ====================================================================
 * 3. Property Matching - strict budget, explainable ranking
 * ==================================================================== */
export const ShortlistItem = z.object({
  propertyId: z.string(),
  score: z.number().min(0).max(100),
  reasons: z.array(z.string()),
  withinBudget: z.boolean(),
});
export type ShortlistItem = z.infer<typeof ShortlistItem>;
export const MatchingOutput = z.object({
  shortlist: z.array(ShortlistItem).max(8),
  /** Above-budget homes (up to the configured stretch %). Only sent with the buyer's explicit permission. */
  stretchOptions: z.array(ShortlistItem).max(5).default([]),
  alternatives: z.array(z.object({ propertyId: z.string(), note: z.string() })).max(5),
  searchSummary: z.string(),
});
export type MatchingOutput = z.infer<typeof MatchingOutput>;
export interface MatchingInput { leadId: string; contactId: string; requirements: BuyerRequirements; maxResults: number; stretchPercent: number }

export function typesFor(pref: BuyerRequirements["propertyType"]): ("flat" | "maisonette" | "house")[] | undefined {
  if (pref === "flat") return ["flat", "maisonette"];
  if (pref === "house") return ["house"];
  return undefined;
}

export function rankProperties(props: Property[], r: BuyerRequirements): ShortlistItem[] {
  const budget = r.maxBudget ?? Infinity;
  return props
    .map((p) => {
      const reasons: string[] = [];
      let score = 70;
      const withinBudget = p.price <= budget;
      if (withinBudget) {
        const headroom = budget === Infinity ? 0 : Math.round((1 - p.price / budget) * 100);
        reasons.push(`£${p.price.toLocaleString("en-GB")} - within budget${headroom >= 5 ? ` (${headroom}% below your maximum)` : ""}`);
        score += 10;
      } else {
        const pct = ((p.price / budget - 1) * 100).toFixed(1);
        reasons.push(`£${p.price.toLocaleString("en-GB")} - ${pct}% above budget (stretch option)`);
        score -= 15;
      }
      if (r.minBedrooms != null && p.bedrooms === r.minBedrooms) { score += 5; reasons.push(`${p.bedrooms} bedrooms as requested`); }
      else if (r.minBedrooms != null) reasons.push(`${p.bedrooms} bedrooms (more than the minimum of ${r.minBedrooms})`);
      if (r.propertyType && r.propertyType !== "either") reasons.push(`${p.type} - matches the property type you asked for`);
      const areaHit = r.preferredAreas.some((a) => p.area.toLowerCase().includes(a.toLowerCase().replace(" estate", "")) || a.toLowerCase().includes(p.area.toLowerCase()));
      if (areaHit) { score += 10; reasons.push(`In your preferred area (${p.area})`); }
      for (const m of r.mustHaves) {
        if (p.features.some((f) => f.toLowerCase().includes(m)) || (m === "two bathrooms" && p.bathrooms >= 2)) { score += 4; reasons.push(`Has ${m}`); }
      }
      return { propertyId: p.id, score: Math.max(0, Math.min(100, score)), reasons, withinBudget };
    })
    .sort((a, b) => b.score - a.score || a.propertyId.localeCompare(b.propertyId));
}

export const matching: AgentSpec<MatchingInput, MatchingOutput> = {
  name: "matching",
  purpose: "Search the authorised inventory for the active market, keep strictly to the confirmed budget, rank with explainable reasons, and list above-budget stretch options separately.",
  usesLlm: true,
  systemPrompt: `You are the AI Property Matching Agent for a residential sales estate agency in Roehampton, London SW15.
Use property_search with maxPrice = the buyer's budget, minBedrooms, and types (flat -> ["flat","maisonette"], house -> ["house"], either -> omit). The shortlist must contain ONLY properties at or below the budget.
Separately, search up to budget x (1 + stretch%) and put homes above budget in stretchOptions - they are only shown if the buyer agrees.
Rank with short factual reasons taken ONLY from the property data. Never invent features, prices, addresses or availability.
If nothing matches, return an empty shortlist and suggest near-miss alternatives (for the negotiator only).
Store a document_create (kind property_shortlist). Finish with submit_result.`,
  output: MatchingOutput,
  userPrompt: (i) => `Lead ${i.leadId}. Requirements: ${JSON.stringify(i.requirements)}. Max results ${i.maxResults}. Stretch ${i.stretchPercent}%.`,
  async policy(i, h) {
    const r = i.requirements;
    const types = typesFor(r.propertyType);
    const strict = await h.call<Property[]>("property_search", { maxPrice: r.maxBudget ?? undefined, minBedrooms: r.minBedrooms ?? undefined, types });
    const shortlist = rankProperties(strict, r).slice(0, i.maxResults);
    let stretchOptions: ShortlistItem[] = [];
    if (r.maxBudget && i.stretchPercent > 0) {
      const wider = await h.call<Property[]>("property_search", { minPrice: r.maxBudget + 1, maxPrice: Math.round(r.maxBudget * (1 + i.stretchPercent / 100)), minBedrooms: r.minBedrooms ?? undefined, types });
      stretchOptions = rankProperties(wider, r).slice(0, 3);
    }
    let alternatives: { propertyId: string; note: string }[] = [];
    if (!shortlist.length) {
      const relaxed = await h.call<Property[]>("property_search", { maxPrice: r.maxBudget ? Math.round(r.maxBudget * 1.2) : undefined, minBedrooms: r.minBedrooms != null ? Math.max(0, r.minBedrooms - 1) : undefined });
      alternatives = relaxed.slice(0, 3).map((p) => ({ propertyId: p.id, note: `${p.bedrooms} bed ${p.type}, £${p.price.toLocaleString("en-GB")} (${p.area}) - outside stated criteria` }));
    }
    const searchSummary = shortlist.length
      ? `${strict.length} available listing(s) within budget; top ${shortlist.length} shortlisted. ${stretchOptions.length} stretch option(s) held back pending buyer permission.`
      : `No available listings meet the criteria within budget. ${alternatives.length} near-miss alternative(s) identified for the negotiator.`;
    await h.call("document_create", {
      kind: "property_shortlist",
      title: `Shortlist for lead ${i.leadId}`,
      content: JSON.stringify({ requirements: r, shortlist, stretchOptions, alternatives }, null, 2),
    });
    return { shortlist, stretchOptions, alternatives, searchSummary };
  },
};

/* ====================================================================
 * 4. Scheduling (deterministic: calendar maths must be exact)
 * ==================================================================== */
export class SchedulingAgent {
  constructor(private h: (workflowId: string) => AgentHarness) {}

  propose(workflowId: string, propertyIds: string[], prefs: BuyerRequirements["viewingPreferences"], excludeKeys: string[] = []): Promise<ViewingSlot[]> {
    return this.h(workflowId).call<ViewingSlot[]>("calendar_find_slots", { propertyIds, viewingPreferences: prefs, maxSlots: 6, excludeKeys });
  }

  async book(workflowId: string, slot: ViewingSlot, contactId: string, customerName: string, leadId: string) {
    const h = this.h(workflowId);
    const event = await h.call("calendar_book_viewing", { slot, contactId, customerName });
    await h.call("crm_update_lead", { leadId, assignedNegotiatorId: slot.negotiatorId });
    await h.call("crm_add_note", { contactId, body: `Viewing booked: ${slot.propertyId} on ${humanDateTime(slot.start)} with ${slot.negotiatorId}.` });
    return event as { id: string };
  }
}

/* ====================================================================
 * 5. Communications / Follow-up (the only agent allowed to message
 *    customers; templates are filled from database facts so prices,
 *    addresses and times are never generated by a model)
 * ==================================================================== */
export interface CommsConfig { agencyName: () => string; footer: () => string; manager: () => string }

/** Optional Claude phrasing for question emails. Returns null to use the template. */
export type QuestionComposer = (args: { workflowId: string; name: string | null; questions: string[]; notes: string[] }) => Promise<string | null>;

export function slotLine(s: ViewingSlot, props: Map<string, Property>): string {
  const p = props.get(s.propertyId);
  return `Option ${s.slotId.slice(1)}: ${humanDateTime(s.start)} - ${p ? `${p.title}, ${p.address}` : s.propertyId}`;
}

function propertyBlock(p: Property, idx: number, note: string) {
  const demo = p.is_demo ? " (DEMO DATA - fictional listing)" : "";
  return `${idx}. ${p.title} [${p.id}]${demo}\n   ${p.address}\n   Asking price: £${p.price.toLocaleString("en-GB")}${note}\n   ${p.bedrooms} bed / ${p.bathrooms} bath ${p.type} - ${p.area}\n   Tenure: ${p.tenure}. EPC ${p.epc}. Council tax band ${p.council_tax_band}.\n   Features: ${p.features.join(", ") || "-"}`;
}

export function shortlistEmail(cfg: CommsConfig, name: string | null, items: ShortlistItem[], props: Map<string, Property>, slots: ViewingSlot[], stretchCount: number, note?: string) {
  const lines = items.map((it, idx) => propertyBlock(props.get(it.propertyId)!, idx + 1, it.withinBudget ? "" : " (above your budget - shown because you said that was OK)"));
  const slotText = slots.length
    ? `Available accompanied viewings:\n${slots.map((s) => "  " + slotLine(s, props)).join("\n")}\n\nTo book, simply reply with the option number (e.g. "Option 1").`
    : "Our negotiator will contact you to arrange viewing times.";
  const stretch = stretchCount > 0 && !items.some((i) => !i.withinBudget)
    ? `\n\nWe also have ${stretchCount} home(s) slightly above your budget. We have not included them - reply "show stretch options" if you would like to see them.`
    : "";
  return {
    subject: "Properties matching your search",
    body: `Dear ${name ?? "there"},\n\nThank you for your enquiry. Based on your requirements, here are the properties we currently have available:\n\n${lines.join("\n\n")}\n\n${slotText}${stretch}${note ? `\n\nA note from our negotiator: ${note}` : ""}\n\nKind regards,\n${cfg.agencyName()}\n\n--\n${cfg.footer()}`,
  };
}

export class CommunicationsAgent {
  constructor(private h: (workflowId: string) => AgentHarness, private cfg: CommsConfig, private composer?: QuestionComposer) {}
  private sign() { return `Kind regards,\n${this.cfg.agencyName()}\n\n--\n${this.cfg.footer()}`; }

  async askForInfo(wf: string, to: string, name: string | null, missing: string[], extra: string[], channel: Channel = "email") {
    const qs = missing.map((f) => FIELD_QUESTIONS[f]).filter(Boolean);
    let body: string | null = null;
    let generatedBy: "claude" | "template" = "template";
    if (this.composer) {
      body = await this.composer({ workflowId: wf, name, questions: qs, notes: extra }).catch(() => null);
      if (body) { generatedBy = "claude"; body = `${body.trim()}\n\n${this.sign()}`; }
    }
    if (!body) body = `Dear ${name ?? "there"},\n\nThank you for getting in touch about buying in Roehampton. So that we can send you suitable properties and viewing times, could you tell us:\n\n${qs.map((q, i) => `${i + 1}. ${q}`).join("\n")}${extra.length ? `\n\nPlease also note: ${extra.join(" ")}` : ""}\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: "A few quick questions about your property search", body, channel, generatedBy });
  }

  async reminder(wf: string, to: string, name: string | null, missing: string[], channel: Channel = "email") {
    const qs = missing.map((f) => FIELD_QUESTIONS[f]).filter(Boolean);
    const body = `Dear ${name ?? "there"},\n\nJust a gentle reminder - when you have a moment, could you let us know:\n\n${qs.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nIf you're no longer looking, simply reply "stop" and we won't contact you again.\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: "Your Roehampton property search", body, channel });
  }

  sendDraft(wf: string, to: string, draft: { subject: string; body: string }, channel: Channel = "email") {
    return this.h(wf).call("email_send", { to, ...draft, channel });
  }

  async noMatch(wf: string, to: string, name: string | null, summary: string, channel: Channel = "email") {
    const body = `Dear ${name ?? "there"},\n\nThank you for your enquiry. We don't currently have an available property that matches all of your requirements (${summary.replace(/^Buyer wants /, "").replace(/\.$/, "")}).\n\nA negotiator will review some close alternatives with you, and we'll contact you as soon as a matching property comes to the market.\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: "Your Roehampton property search", body, channel });
  }

  async slotTaken(wf: string, to: string, name: string | null, slots: ViewingSlot[], props: Map<string, Property>, channel: Channel = "email") {
    const body = `Dear ${name ?? "there"},\n\nSorry - that viewing time is no longer available. Here are the next available times:\n\n${slots.map((s) => "  " + slotLine(s, props)).join("\n")}\n\nReply with the option number to book.\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: "Updated viewing times", body, channel });
  }

  async viewingConfirmed(wf: string, args: { to: string; name: string | null; slot: ViewingSlot; property: Property; negotiator: { name: string; email: string; phone: string }; contactId: string; channel?: Channel }) {
    const h = this.h(wf);
    const when = humanDateTime(args.slot.start);
    const demo = args.property.is_demo ? " (DEMO DATA - fictional listing)" : "";
    const body = `Dear ${args.name ?? "there"},\n\nYour viewing is confirmed:\n\n  Property: ${args.property.title} [${args.property.id}]${demo}\n  Address: ${args.property.address}\n  When: ${when} (30 minutes)\n  Asking price: £${args.property.price.toLocaleString("en-GB")}\n  Your negotiator: ${args.negotiator.name}, ${args.negotiator.phone}\n\nIf you need to change the time, just reply to this message.\n\n${this.sign()}`;
    await h.call("email_send", { to: args.to, subject: `Viewing confirmed: ${when}`, body, channel: args.channel ?? "email" });
    await h.call("notify_staff", {
      recipient: args.negotiator.name, channel: "dashboard", title: `New viewing booked: ${args.property.id} ${when}`,
      body: `${args.name ?? args.to} will view ${args.property.title} (${args.property.address}) on ${when}. Booked by the AI Scheduling Agent; the lead profile is ready in the dashboard.`,
    });
    await h.call("document_create", { kind: "viewing_confirmation", title: `Viewing confirmation ${args.property.id} ${args.slot.start}`, content: body, propertyId: args.property.id });
  }

  async viewingReminder(wf: string, to: string, name: string | null, slot: ViewingSlot, property: Property, channel: Channel = "email") {
    const body = `Dear ${name ?? "there"},\n\nA reminder of your viewing of ${property.title} (${property.address}) on ${humanDateTime(slot.start)}.\n\nIf you can no longer make it, please reply so we can offer the time to someone else.\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: `Reminder: viewing ${humanDateTime(slot.start)}`, body, channel });
  }

  async escalated(wf: string, to: string, name: string | null, reason: string, channel: Channel = "email") {
    const h = this.h(wf);
    await h.call("notify_staff", { recipient: this.cfg.manager(), channel: "dashboard", title: "Human attention needed", body: reason });
    const body = `Dear ${name ?? "there"},\n\nThank you for your message. A member of our sales team will personally get back to you shortly.\n\n${this.sign()}`;
    await h.call("email_send", { to, subject: "We'll be in touch shortly", body, channel });
  }

  async optOutConfirmed(wf: string, to: string, name: string | null, channel: Channel = "email") {
    const body = `Dear ${name ?? "there"},\n\nWe have stopped all messages about your property search, as you asked. You will not hear from us again unless you contact us.\n\n${this.sign()}`;
    return this.h(wf).call("email_send", { to, subject: "You have been unsubscribed", body, channel, transactional: true });
  }

  async approvalNeeded(wf: string, summary: string) {
    await this.h(wf).call("notify_staff", { recipient: this.cfg.manager(), channel: "dashboard", title: "Approval needed: property shortlist", body: summary });
  }

  async postViewing(wf: string, args: { to: string; name: string | null; property: Property; contactId: string; leadId: string; channel?: Channel }) {
    const h = this.h(wf);
    const body = `Dear ${args.name ?? "there"},\n\nThank you for viewing ${args.property.title} (${args.property.address}). We'd love to hear what you thought.\n\n- Would you like a second viewing?\n- Would you like to see similar properties?\n- If you'd like to discuss making an offer, just reply and your negotiator will call you personally.\n\n${this.sign()}`;
    await h.call("email_send", { to: args.to, subject: `How was your viewing of ${args.property.title}?`, body, channel: args.channel ?? "email" });
    await h.call("crm_add_note", { contactId: args.contactId, body: "Post-viewing feedback request sent." });
  }
}

/**
 * Validation for Claude-written question emails: the model may only phrase the
 * questions. Any price, property reference, link or advice wording is rejected
 * and the fixed template is used instead.
 */
export function validateComposedQuestions(text: string, questions: string[]): string | null {
  const t = text.trim();
  if (t.length < 40 || t.length > 2500) return null;
  if (/£\s?\d|\b[A-Z]{2}-\d{2,}\b|https?:\/\/|www\.|\brecommend(ed)? (a |the )?mortgage|\bwe advise\b|\bguarantee/i.test(t)) return null;
  const qMarks = (t.match(/\?/g) ?? []).length;
  if (qMarks < Math.min(questions.length, 2)) return null;
  return t;
}
