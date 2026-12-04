import type { DB } from "../db/database.js";
import { json } from "../db/database.js";
import type { CrmPort, Lead, LeadStatus } from "../core/crm.js";
import type { PropertyPort } from "../core/systems.js";
import type { Settings } from "../config/settings.js";
import { getMarket } from "../config/markets.js";
import { BuyerRequirements, EMPTY_REQUIREMENTS, REQUIRED_FIELDS, type WorkflowState } from "../shared/types.js";
import { AppError } from "../shared/errors.js";
import { humanDateTime } from "../shared/clock.js";

/**
 * Lead qualification service: turns workflow state + buyer requirements into
 * a scored, explainable, actionable lead for the agency's managers.
 * Scoring is deterministic (no LLM) so it is auditable and repeatable.
 */
export interface ScoreResult { score: number; explanation: string[] }

export function timeframeMonths(tf: string | null): number | null {
  if (!tf) return null;
  const l = tf.toLowerCase();
  if (/asap|as soon as possible|immediately|urgently|this month/.test(l)) return 1;
  if (/no rush|just browsing|next year/.test(l)) return 12;
  if (/this year/.test(l)) return 9;
  const n = l.match(/(\d+|one|two|three|four|six|few|couple of)\s+(weeks?|months?)/);
  if (!n) return null;
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, six: 6, few: 3, "couple of": 2 };
  const v = words[n[1]] ?? parseInt(n[1], 10);
  return n[2].startsWith("week") ? Math.max(1, Math.round(v / 4)) : v;
}

export function scoreLead(input: {
  requirements: BuyerRequirements; hasPhone: boolean; inboundMessages: number; viewingBooked: boolean; matchingStock: number;
}): ScoreResult {
  const r = input.requirements;
  const ex: string[] = [];
  let s = 0;
  const add = (pts: number, why: string) => { s += pts; ex.push(`${pts >= 0 ? "+" : ""}${pts} ${why}`); };

  add(5, "email address on file");
  if (input.hasPhone) add(5, "phone number provided");
  const known = REQUIRED_FIELDS.filter((f) => (f === "mortgageStatus" ? r.mortgageStatus !== "unknown" : r[f] != null)).length;
  if (known) add(known * 5, `${known} of ${REQUIRED_FIELDS.length} required details captured`);

  const funding: Record<string, [number, string]> = {
    cash_buyer: [20, "cash buyer (stated by buyer)"],
    mortgage_in_principle: [15, "mortgage agreement in principle (stated by buyer)"],
    needs_mortgage: [5, "will need a mortgage (not yet arranged)"],
  };
  if (funding[r.mortgageStatus]) add(...funding[r.mortgageStatus]);
  else ex.push("+0 funding position not yet known");

  const months = timeframeMonths(r.timeframe);
  if (months == null) ex.push("+0 purchase timeline not yet known");
  else if (months <= 3) add(15, `buying within ${months} month(s)`);
  else if (months <= 6) add(10, `buying within ${months} months`);
  else add(3, "longer or open-ended timeline");

  if (input.matchingStock > 0) add(10, `${input.matchingStock} available home(s) match within budget`);
  else if (r.maxBudget) ex.push("+0 no available home currently matches within budget");
  if (input.inboundMessages >= 2) add(5, "buyer is responding to messages");
  if (input.viewingBooked) add(10, "viewing booked");
  return { score: Math.max(0, Math.min(100, s)), explanation: ex };
}

export function leadStatusFor(state: WorkflowState, ctx: { inbound: number; score: number; threshold: number; previous: LeadStatus }): LeadStatus {
  switch (state) {
    case "NEW": return "NEW";
    case "AWAITING_CUSTOMER_INFO": return ctx.inbound <= 1 ? "CONTACTED" : "QUALIFYING";
    case "QUALIFIED":
    case "AWAITING_APPROVAL": return ctx.score >= ctx.threshold ? "HIGH_PRIORITY" : "QUALIFIED";
    case "SHORTLIST_SENT": return "VIEWING_INTEREST";
    case "VIEWING_BOOKED": return "VIEWING_BOOKED";
    case "FOLLOW_UP_SENT": return "FOLLOW_UP";
    case "NO_MATCH": return "NURTURE";
    case "ESCALATED": return "ESCALATED";
    case "CLOSED": return "CLOSED";
    case "FAILED": return ctx.previous;
  }
}

export const LEAD_CSV_COLUMNS = [
  "lead_id", "status", "score", "full_name", "email", "phone", "preferred_contact_method", "location", "property_type", "min_bedrooms",
  "max_budget_gbp", "preferred_features", "preferred_areas", "purchase_timeline", "funding_position", "mortgage_aip", "deposit_info",
  "property_matches", "viewing_preferences", "viewing_booked", "assigned_negotiator", "assigned_manager", "next_action", "follow_up_at",
  "score_explanation", "opted_out", "created_at", "updated_at",
] as const;

/** RFC 4180 quoting plus protection against spreadsheet formula injection. */
export function csvCell(v: unknown): string {
  let s = v == null ? "" : Array.isArray(v) ? v.join("; ") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export class LeadService {
  constructor(private db: DB, private crm: CrmPort, private properties: PropertyPort, private settings: Settings) {}

  private workflowFor(leadId: string) {
    return this.db.prepare("SELECT * FROM workflows WHERE lead_id = ? ORDER BY created_at DESC LIMIT 1").get(leadId) as any;
  }

  /** Recompute score, status, next action and follow-up date after any workflow change. */
  refresh(leadId: string, extra: { escalationReason?: string } = {}): Lead {
    const lead = this.crm.getLead(leadId);
    const wf = this.workflowFor(leadId);
    const contact = this.crm.getContact(lead.contact_id);
    const req = BuyerRequirements.parse({ ...EMPTY_REQUIREMENTS, ...(wf ? json.parse(wf.requirements, {}) : lead.requirements) });
    const inbound = wf ? (this.db.prepare("SELECT COUNT(*) AS n FROM emails WHERE workflow_id = ? AND direction = 'inbound'").get(wf.id) as { n: number }).n : 0;
    const booking = wf ? json.parse<any>(wf.booking, null) : null;
    let matchingStock = 0;
    if (req.maxBudget) {
      try {
        const market = getMarket(wf?.market ?? "roehampton");
        matchingStock = this.properties.search({
          maxPrice: req.maxBudget, minBedrooms: req.minBedrooms ?? undefined, postcodeDistricts: market.postcodeDistricts,
          types: req.propertyType === "flat" ? ["flat", "maisonette"] : req.propertyType === "house" ? ["house"] : undefined,
        }).length;
      } catch { /* property store unavailable: score without it */ }
    }
    const { score, explanation } = scoreLead({ requirements: req, hasPhone: Boolean(contact.phone), inboundMessages: inbound, viewingBooked: Boolean(booking), matchingStock });
    const threshold = this.settings.get("scoring.highPriorityThreshold");
    // While a person is in control the status is theirs to set, except that closing always closes the lead.
    const status: LeadStatus = contact.opted_out_at || wf?.state === "CLOSED" ? "CLOSED"
      : wf ? (wf.human_control && wf.state !== "ESCALATED" ? lead.status : leadStatusFor(wf.state, { inbound, score, threshold, previous: lead.status }))
      : lead.status;
    // Only customer-facing follow-ups count (internal delivery/sync tasks are not "follow-ups").
    const nextJob = wf ? this.db.prepare("SELECT run_at, kind FROM jobs WHERE workflow_id = ? AND status = 'pending' AND kind IN ('followup_unanswered','followup_post_viewing','viewing_reminder') ORDER BY run_at LIMIT 1").get(wf.id) as { run_at: string; kind: string } | undefined : undefined;
    const pendingApproval = wf ? this.db.prepare("SELECT id FROM approvals WHERE workflow_id = ? AND status = 'pending'").get(wf.id) : undefined;
    const missing = wf ? json.parse<string[]>(wf.missing, []) : [];
    const lastEscalation = wf && status === "ESCALATED"
      ? (this.db.prepare("SELECT output FROM audit_log WHERE workflow_id = ? AND action = 'escalated_to_human' ORDER BY id DESC LIMIT 1").get(wf.id) as { output: string } | undefined)
      : undefined;
    const reason = extra.escalationReason ?? json.parse<any>(lastEscalation?.output, {})?.reason;
    const nextAction = ({
      NEW: "AI is processing the enquiry",
      CONTACTED: "Waiting for the buyer to answer our questions (automatic reminder scheduled)",
      QUALIFYING: `Waiting for remaining details: ${missing.join(", ") || "none"}`,
      QUALIFIED: pendingApproval ? "Review and approve the property shortlist" : "Qualified - matching in progress",
      HIGH_PRIORITY: pendingApproval ? "Approve the shortlist, then call this buyer today - strong, ready buyer" : "Call this buyer today - strong, ready buyer",
      VIEWING_INTEREST: "Waiting for the buyer to choose a viewing time",
      VIEWING_BOOKED: booking ? `Attend viewing ${humanDateTime(booking.slot.start)} (${booking.slot.propertyId}, ${booking.slot.negotiatorId})` : "Viewing booked",
      FOLLOW_UP: "Call the buyer about their viewing feedback and next steps",
      NURTURE: "Review near-miss alternatives with the buyer; alert them when matching stock arrives",
      ESCALATED: `A person must respond${reason ? `: ${reason}` : ""}`,
      CLOSED: null,
    } as Record<LeadStatus, string | null>)[status];
    // A date a manager typed (YYYY-MM-DD) is kept; automatic dates follow the schedule.
    const manual = lead.follow_up_at && /^\d{4}-\d{2}-\d{2}$/.test(lead.follow_up_at) ? lead.follow_up_at : null;
    const followUpAt = status === "CLOSED" ? null : status === "VIEWING_BOOKED" && booking ? booking.slot.start : nextJob?.run_at ?? manual;
    return this.crm.updateLead(leadId, {
      status, score, score_explanation: explanation, next_action: nextAction, follow_up_at: followUpAt,
      requirements: req as unknown as Record<string, unknown>, assigned_negotiator_id: booking?.slot.negotiatorId ?? lead.assigned_negotiator_id ?? undefined,
    });
  }

  /** The complete buyer profile a manager needs, without reading individual messages. */
  profile(leadId: string) {
    const lead = this.crm.getLead(leadId);
    const contact = this.crm.getContact(lead.contact_id);
    const wf = this.workflowFor(leadId);
    const req = BuyerRequirements.parse({ ...EMPTY_REQUIREMENTS, ...(wf ? json.parse(wf.requirements, {}) : lead.requirements) });
    const shortlist = wf ? json.parse<any[]>(wf.shortlist, []) : [];
    const matches = shortlist.map((s) => {
      try {
        const p = this.properties.get(s.propertyId);
        return { propertyId: p.id, title: p.title, address: p.address, price: p.price, bedrooms: p.bedrooms, type: p.type, status: p.status, isDemo: Boolean(p.is_demo), source: p.source, verification: p.verification_status, score: s.score, reasons: s.reasons };
      } catch { return { propertyId: s.propertyId, missing: true }; }
    });
    const conversation = wf ? this.db.prepare("SELECT id, direction, channel, subject, body, status, generated_by, created_at FROM emails WHERE workflow_id = ? ORDER BY created_at, rowid").all(wf.id) : [];
    const viewings = wf ? this.db.prepare("SELECT * FROM calendar_events WHERE workflow_id = ? ORDER BY start").all(wf.id) : [];
    const consents = this.db.prepare("SELECT purpose, granted, source, wording_version, created_at FROM consents WHERE contact_id = ? ORDER BY created_at").all(contact.id);
    return {
      lead, contact, workflow: wf ? { id: wf.id, state: wf.state, channel: wf.channel, humanControl: Boolean(wf.human_control), missing: json.parse(wf.missing, []) } : null,
      requirements: req,
      profile: {
        fullName: contact.name, email: contact.email, phone: contact.phone, preferredContactMethod: contact.preferred_contact_method,
        location: getMarket(wf?.market ?? lead.market).name, preferredAreas: req.preferredAreas, propertyType: req.propertyType, minBedrooms: req.minBedrooms,
        maxBudget: req.maxBudget, preferredFeatures: req.mustHaves, purchaseTimeline: req.timeframe, fundingPosition: req.mortgageStatus,
        mortgageAip: req.mortgageStatus === "mortgage_in_principle" ? "Yes (stated by buyer)" : req.mortgageStatus === "cash_buyer" ? "Not needed (cash)" : "Not stated",
        depositInfo: req.depositInfo, viewingPreferences: req.viewingPreferences, stretchConsent: req.stretchConsent,
        optedOut: Boolean(contact.opted_out_at), marketingConsent: Boolean(contact.marketing_consent),
      },
      matches, conversation, viewings, consents, notes: this.crm.listNotes(contact.id),
    };
  }

  csv(filter: { status?: string; minScore?: number } = {}): string {
    const rows = this.crm.listLeads(filter);
    const lines = [LEAD_CSV_COLUMNS.join(",")];
    for (const l of rows) {
      const p = this.profile(l.id);
      const booked = (p.viewings as any[]).filter((v) => v.status === "confirmed").map((v) => `${v.start} ${v.property_id}`);
      const vals: Record<(typeof LEAD_CSV_COLUMNS)[number], unknown> = {
        lead_id: l.id, status: l.status, score: l.score, full_name: p.profile.fullName, email: p.profile.email, phone: p.profile.phone,
        preferred_contact_method: p.profile.preferredContactMethod, location: p.profile.location, property_type: p.profile.propertyType,
        min_bedrooms: p.profile.minBedrooms, max_budget_gbp: p.profile.maxBudget, preferred_features: p.profile.preferredFeatures,
        preferred_areas: p.profile.preferredAreas, purchase_timeline: p.profile.purchaseTimeline, funding_position: p.profile.fundingPosition,
        mortgage_aip: p.profile.mortgageAip, deposit_info: p.profile.depositInfo, property_matches: p.matches.map((m: any) => m.propertyId),
        viewing_preferences: p.profile.viewingPreferences, viewing_booked: booked, assigned_negotiator: l.assigned_negotiator_id,
        assigned_manager: l.assigned_manager, next_action: l.next_action, follow_up_at: l.follow_up_at, score_explanation: l.score_explanation,
        opted_out: p.profile.optedOut ? "yes" : "no", created_at: l.created_at, updated_at: l.updated_at,
      };
      lines.push(LEAD_CSV_COLUMNS.map((c) => csvCell(vals[c])).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  /** Structured, printable lead report (HTML). All dynamic values are escaped. */
  reportHtml(leadId: string, agencyName: string): string {
    const p = this.profile(leadId);
    const e = (v: unknown) => String(v ?? "-").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
    const money = (n: number | null) => (n == null ? "-" : "£" + n.toLocaleString("en-GB"));
    const row = (k: string, v: unknown) => `<tr><th>${e(k)}</th><td>${e(v)}</td></tr>`;
    const pr = p.profile;
    return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><title>Lead report ${e(p.lead.id)}</title>
<style>body{font-family:system-ui,Segoe UI,sans-serif;max-width:820px;margin:24px auto;color:#1d2420;font-size:14px}h1{color:#1f4d3a}table{border-collapse:collapse;width:100%;margin:8px 0 18px}th,td{text-align:left;border-bottom:1px solid #d7ddd8;padding:6px;vertical-align:top}th{width:34%;color:#5b665f;font-weight:600}.demo{background:#fbf5e8;padding:8px;border-left:4px solid #c98a0c}</style></head><body>
<h1>Qualified buyer lead: ${e(pr.fullName ?? pr.email)}</h1>
<p>${e(agencyName)} &middot; Lead ${e(p.lead.id)} &middot; Status <b>${e(p.lead.status)}</b> &middot; Score <b>${e(p.lead.score)}/100</b></p>
<p><b>Next action:</b> ${e(p.lead.next_action)} ${p.lead.follow_up_at ? `(due ${e(p.lead.follow_up_at)})` : ""}</p>
<h2>Buyer profile</h2><table>${row("Name", pr.fullName)}${row("Email", pr.email)}${row("Phone", pr.phone)}${row("Preferred contact", pr.preferredContactMethod)}
${row("Location", pr.location)}${row("Preferred areas", pr.preferredAreas.join(", ") || "Anywhere in the market")}${row("Property type", pr.propertyType)}
${row("Minimum bedrooms", pr.minBedrooms)}${row("Maximum budget", money(pr.maxBudget))}${row("Preferred features", pr.preferredFeatures.join(", "))}
${row("Purchase timeline", pr.purchaseTimeline)}${row("Funding position (stated)", pr.fundingPosition.replace(/_/g, " "))}${row("Mortgage AIP", pr.mortgageAip)}
${row("Deposit (only if volunteered)", pr.depositInfo)}${row("Viewing preferences", pr.viewingPreferences.join(", ").replace(/_/g, " "))}
${row("Opted out", pr.optedOut ? "Yes - do not contact" : "No")}${row("Assigned negotiator", p.lead.assigned_negotiator_id)}${row("Assigned manager", p.lead.assigned_manager)}</table>
<h2>Why this score</h2><ul>${p.lead.score_explanation.map((x) => `<li>${e(x)}</li>`).join("")}</ul>
<h2>Property matches</h2>${p.matches.length ? `<table><tr><th>Property</th><td><b>Price, status, source</b></td></tr>${p.matches.map((m: any) => `<tr><th>${e(m.propertyId)} ${e(m.title)}${m.isDemo ? " (DEMO DATA)" : ""}</th><td>${money(m.price)}, ${e(m.status)}, source ${e(m.source)} (${e(m.verification)})<br>${e((m.reasons ?? []).join("; "))}</td></tr>`).join("")}</table>` : "<p>None yet.</p>"}
${p.matches.some((m: any) => m.isDemo) ? `<p class="demo">Listings marked DEMO DATA are fictional and are not live properties.</p>` : ""}
<h2>Viewings</h2>${(p.viewings as any[]).length ? `<ul>${(p.viewings as any[]).map((v) => `<li>${e(v.start)} - ${e(v.title)} (${e(v.status)}, calendar sync: ${e(v.sync_status)})</li>`).join("")}</ul>` : "<p>None.</p>"}
<h2>Conversation (${(p.conversation as any[]).length} messages)</h2>${(p.conversation as any[]).map((m) => `<p><b>${m.direction === "inbound" ? "Buyer" : "Agency"}</b> via ${e(m.channel)}, ${e(m.created_at)}${m.generated_by ? ` (${e(m.generated_by)})` : ""}<br><i>${e(m.subject)}</i><br>${e(String(m.body).slice(0, 600))}</p>`).join("")}
<p style="color:#5b665f;font-size:12px">Generated from the platform database. Funding information is as stated by the buyer and has not been verified. The agency gives no mortgage or financial advice.</p>
</body></html>`;
  }

  assign(leadId: string, patch: { assignedManager?: string | null; assignedNegotiatorId?: string | null; status?: LeadStatus; followUpAt?: string | null; nextAction?: string | null }) {
    if (patch.status === "CLOSED") throw new AppError("VALIDATION_ERROR", "Close a lead with the close action so follow-ups are cancelled");
    return this.crm.updateLead(leadId, {
      assigned_manager: patch.assignedManager ?? undefined, assigned_negotiator_id: patch.assignedNegotiatorId ?? undefined,
      status: patch.status, follow_up_at: patch.followUpAt ?? undefined, next_action: patch.nextAction ?? undefined,
    });
  }
}
