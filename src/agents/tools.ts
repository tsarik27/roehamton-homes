import { z } from "zod";
import { defineTool, type ToolDef } from "./gateway.js";
import { PropertySearch, type Property } from "../core/systems.js";
import type { Market } from "../config/markets.js";
import { addDays, addMinutes, dayOfWeek, toLocal, type Clock } from "../shared/clock.js";
import { ViewingSlot } from "../shared/types.js";
import { AppError } from "../shared/errors.js";

/**
 * Tool catalogue. Each tool declares which agents may use it (least privilege).
 * Customer-facing email is only available to the Communications (follow-up)
 * agent, so LLM-driven agents can never message a customer directly.
 */

const ViewingPref = z.enum(["weekday_daytime", "weekday_evening", "saturday", "sunday", "any"]);
const VIEWING_MINUTES = 30;

function prefAllows(prefs: z.infer<typeof ViewingPref>[], day: number, start: string): boolean {
  if (!prefs.length || prefs.includes("any")) return true;
  const evening = start >= "17:00";
  return prefs.some((p) =>
    (p === "weekday_evening" && day >= 1 && day <= 5 && evening) ||
    (p === "weekday_daytime" && day >= 1 && day <= 5 && !evening) ||
    (p === "saturday" && day === 6) ||
    (p === "sunday" && day === 0));
}

/** Pure slot finder: property viewing windows ∩ customer preferences ∩ negotiator free time. */
export function findSlots(args: {
  properties: Property[]; prefs: z.infer<typeof ViewingPref>[]; nowLocal: string; days: number; maxSlots: number; perProperty: number;
  negotiators: string[]; isFree: (neg: string, s: string, e: string) => boolean; exclude?: Set<string>;
}): ViewingSlot[] {
  const out: ViewingSlot[] = [];
  const usedStarts = new Set<string>(); // offer distinct times so options are genuinely different
  const today = args.nowLocal.slice(0, 10);
  for (const p of args.properties) {
    let count = 0;
    const usedDays = new Set<string>();
    for (let i = 1; i <= args.days && count < args.perProperty; i++) {
      const d = addDays(today, i);
      if (usedDays.has(d)) continue;
      const dow = dayOfWeek(d);
      for (const w of p.viewing_windows) {
        if (!w.days.includes(dow) || count >= args.perProperty || usedDays.has(d)) continue;
        for (let s = `${d}T${w.from}`; addMinutes(s, VIEWING_MINUTES) <= `${d}T${w.to}`; s = addMinutes(s, 30)) {
          const e = addMinutes(s, VIEWING_MINUTES);
          if (!prefAllows(args.prefs, dow, s.slice(11))) continue;
          const key = `${p.id}|${s}`;
          if (args.exclude?.has(key) || usedStarts.has(s)) continue;
          // Prefer the property's "home" negotiator, fall back to the other one.
          const order = parseInt(p.id.slice(-1), 10) % 2 === 0 ? [...args.negotiators].reverse() : args.negotiators;
          const neg = order.find((n) => args.isFree(n, s, e));
          if (!neg) continue;
          out.push({ slotId: "", propertyId: p.id, negotiatorId: neg, start: s, end: e });
          count++;
          usedDays.add(d);
          usedStarts.add(s);
          break;
        }
      }
    }
  }
  return out
    .sort((a, b) => (a.start < b.start ? -1 : 1))
    .slice(0, args.maxSlots)
    .map((s, i) => ({ ...s, slotId: `S${i + 1}` }));
}

export function buildTools(clock: Clock, market: () => Market): ToolDef[] {
  return [
    // ------------------------------ CRM ------------------------------
    defineTool({
      name: "crm_find_contact",
      description: "Look up an existing CRM contact by email address. Returns the contact or null.",
      agents: ["receptionist"],
      input: z.object({ email: z.string().email() }),
      run: ({ email }, { services }) => services.crm.findContactByEmail(email),
    }),
    defineTool({
      name: "crm_create_contact",
      description: "Create a new CRM contact for a prospective buyer. Fails with DUPLICATE if the email already exists.",
      agents: ["receptionist"],
      input: z.object({
        email: z.string().email(), name: z.string().max(120).nullable().optional(), phone: z.string().max(40).nullable().optional(),
        source: z.enum(["email", "website_form", "web_chat", "sms", "voice"]), preferredContactMethod: z.enum(["email", "phone", "sms", "web_chat"]).optional(),
      }),
      run: (i, { services }) => services.crm.createContact(i),
    }),
    defineTool({
      name: "crm_update_contact",
      description: "Update a contact's name or phone number when the customer provides them.",
      agents: ["receptionist"],
      input: z.object({ contactId: z.string(), name: z.string().max(120).optional(), phone: z.string().max(40).optional(), preferredContactMethod: z.enum(["email", "phone", "sms", "web_chat"]).optional() }),
      run: ({ contactId, ...patch }, { services }) => services.crm.updateContact(contactId, patch),
    }),
    defineTool({
      name: "crm_find_open_lead",
      description: "Return the contact's open (not CLOSED) lead, or null. Use before creating a lead so duplicates are never created.",
      agents: ["receptionist"],
      input: z.object({ contactId: z.string() }),
      run: ({ contactId }, { services }) => services.crm.findOpenLead(contactId),
    }),
    defineTool({
      name: "crm_create_lead",
      description: "Open a new buyer lead for a contact. Fails with DUPLICATE if the contact already has an open lead.",
      agents: ["receptionist"],
      input: z.object({ contactId: z.string(), source: z.enum(["email", "website_form", "web_chat", "sms", "voice"]).default("email") }),
      run: ({ contactId, source }, { services }) => services.crm.createLead(contactId, source),
    }),
    defineTool({
      // Lead STATUS is deliberately not settable by agents: it is derived by deterministic rules (LeadService).
      name: "crm_update_lead",
      description: "Store the buyer's confirmed requirements and/or the assigned negotiator on a lead.",
      agents: ["qualification", "matching", "scheduling", "followup"],
      input: z.object({
        leadId: z.string(),
        requirements: z.record(z.string(), z.unknown()).optional(),
        assignedNegotiatorId: z.string().optional(),
      }),
      run: ({ leadId, requirements, assignedNegotiatorId }, { services }) =>
        services.crm.updateLead(leadId, { requirements, assigned_negotiator_id: assignedNegotiatorId }),
    }),
    defineTool({
      name: "crm_add_note",
      description: "Add a timeline note to a CRM contact (visible to negotiators).",
      agents: ["receptionist", "qualification", "matching", "scheduling", "followup"],
      input: z.object({ contactId: z.string(), body: z.string().min(1).max(4000) }),
      run: ({ contactId, body }, { services, agent }) => services.crm.addNote(contactId, `AI ${agent} agent`, body),
    }),

    // --------------------------- Properties ---------------------------
    defineTool({
      name: "property_search",
      description: "Search the agency's authorised property inventory for the active market (Roehampton, SW15). Only available listings are returned unless includeUnavailable is true. Listings marked is_demo=1 are DEMO DATA.",
      agents: ["matching"],
      input: PropertySearch.omit({ postcodeDistricts: true }),
      // The market is enforced here, so a model can never search outside the agency's area.
      run: (criteria, { services }) => services.properties.search({ ...criteria, postcodeDistricts: market().postcodeDistricts }),
    }),
    defineTool({
      name: "property_get",
      description: "Get full details of one property by id (e.g. RH-001).",
      agents: ["matching", "scheduling", "followup"],
      input: z.object({ propertyId: z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,39}$/) }),
      run: ({ propertyId }, { services }) => services.properties.get(propertyId),
    }),

    // ---------------------------- Calendar ----------------------------
    defineTool({
      name: "calendar_find_slots",
      description: "Find free accompanied-viewing slots for the given properties, respecting each property's viewing windows, the customer's preferences and negotiator diaries.",
      agents: ["scheduling"],
      input: z.object({
        propertyIds: z.array(z.string()).min(1).max(5),
        viewingPreferences: z.array(ViewingPref).default([]),
        maxSlots: z.number().int().min(1).max(8).default(6),
        excludeKeys: z.array(z.string()).default([]),
      }),
      run: ({ propertyIds, viewingPreferences, maxSlots, excludeKeys }, { services }) => {
        const props = propertyIds.map((id) => services.properties.get(id)).filter((p) => p.status === "available");
        const negotiators = services.calendar.listNegotiators().map((n) => n.id);
        return findSlots({
          properties: props, prefs: viewingPreferences, nowLocal: toLocal(clock.now()), days: 14, maxSlots, perProperty: 2,
          negotiators, isFree: (n, s, e) => services.calendar.isFree(n, s, e), exclude: new Set(excludeKeys),
        });
      },
    }),
    defineTool({
      name: "calendar_book_viewing",
      description: "Book an accompanied viewing in the negotiator's diary. Fails with CONFLICT if the slot was taken meanwhile.",
      agents: ["scheduling"],
      input: z.object({ slot: ViewingSlot, contactId: z.string(), customerName: z.string() }),
      run: async ({ slot, contactId, customerName }, { services, workflowId }) => {
        const p = services.properties.get(slot.propertyId);
        if (p.status !== "available") throw new AppError("CONFLICT", `${p.id} is no longer available (${p.status})`);
        // External calendar (Google / Outlook) is checked first when configured; the local diary transaction is the final arbiter.
        const ext = services.integrations?.calendar;
        if (ext && ext.status().mode === "live") {
          const neg = services.calendar.getNegotiator(slot.negotiatorId);
          const free = await ext.isFree(neg.calendar_id ?? neg.email, slot.start, slot.end);
          if (!free) throw new AppError("CONFLICT", `${neg.name}'s external calendar is busy at ${slot.start}`);
        }
        return services.calendar.createEvent({
          negotiatorId: slot.negotiatorId, start: slot.start, end: slot.end, kind: "viewing",
          title: `Viewing: ${p.id} with ${customerName}`, propertyId: p.id, contactId, workflowId: workflowId ?? undefined,
        });
      },
    }),
    defineTool({
      name: "calendar_get_negotiator",
      description: "Get negotiator contact details.",
      agents: ["scheduling", "followup"],
      input: z.object({ negotiatorId: z.string() }),
      run: ({ negotiatorId }, { services }) => services.calendar.getNegotiator(negotiatorId),
    }),

    // ------------------------ Email & notifications ------------------------
    defineTool({
      name: "email_send",
      description: "Send an email to the customer. Only the Communications agent may send customer email.",
      agents: ["followup"],
      input: z.object({
        to: z.string().email(), subject: z.string().min(1).max(300), body: z.string().min(1).max(20000),
        channel: z.enum(["email", "website_form", "web_chat", "sms", "voice"]).optional(), generatedBy: z.enum(["template", "claude"]).optional(), transactional: z.boolean().optional(),
      }),
      run: (i, { services, workflowId }) => services.email.send({ ...i, workflowId: workflowId ?? undefined }),
    }),
    defineTool({
      name: "notify_staff",
      description: "Send an internal notification to a negotiator or manager.",
      agents: ["followup", "scheduling"],
      input: z.object({ recipient: z.string().min(1), channel: z.enum(["email", "sms", "dashboard"]).default("dashboard"), title: z.string().min(1).max(200), body: z.string().min(1).max(4000) }),
      run: (i, { services, workflowId }) => services.notifications.notify({ ...i, workflowId: workflowId ?? undefined }),
    }),

    // ---------------------------- Documents ----------------------------
    defineTool({
      name: "document_create",
      description: "Store a generated document (viewing confirmation, shortlist, requirements summary) in document management.",
      agents: ["matching", "followup", "qualification"],
      input: z.object({ kind: z.enum(["viewing_confirmation", "property_shortlist", "requirements_summary", "lead_report"]), title: z.string().min(1).max(200), content: z.string().min(1), propertyId: z.string().optional() }),
      run: (i, { services, workflowId }) => services.documents.create({ ...i, workflowId: workflowId ?? undefined }),
    }),
  ];
}
