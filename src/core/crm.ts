import { z } from "zod";
import { type DB, newId, json } from "../db/database.js";
import { LEAD_STATUSES } from "../db/migrations.js";
import { AppError } from "../shared/errors.js";
import type { FaultInjector } from "../mocks/faults.js";
import type { Clock } from "../shared/clock.js";

/**
 * Built-in CRM: the product's own system of record for buyers and leads.
 * It is NOT a mock - it is what the dashboard, scoring and reports read.
 * External CRMs (Reapit, Alto, generic webhook) are kept in sync from it by
 * the `crm_sync` background job (see src/integrations).
 */
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export { LEAD_STATUSES };
export const ContactMethod = z.enum(["email", "phone", "sms", "web_chat"]);

export interface Contact {
  id: string; email: string; name: string | null; phone: string | null; phone_normalised: string | null; source: string;
  marketing_consent: number; preferred_contact_method: z.infer<typeof ContactMethod>; opted_out_at: string | null; erased_at: string | null;
  created_at: string; updated_at: string;
}
export interface Lead {
  id: string; contact_id: string; status: LeadStatus; requirements: Record<string, unknown>; assigned_negotiator_id: string | null;
  assigned_manager: string | null; score: number; score_explanation: string[]; next_action: string | null; follow_up_at: string | null;
  market: string; source: string | null; created_at: string; updated_at: string; closed_at: string | null;
}
export type LeadPatch = Partial<Pick<Lead, "status" | "requirements" | "assigned_negotiator_id" | "assigned_manager" | "score" | "score_explanation" | "next_action" | "follow_up_at">>;

export interface CrmPort {
  findContactByEmail(email: string): Contact | null;
  findContactsByPhone(phone: string): Contact[];
  createContact(input: { email: string; name?: string | null; phone?: string | null; source: string; preferredContactMethod?: string }): Contact;
  updateContact(id: string, patch: { name?: string; phone?: string; preferredContactMethod?: string; marketingConsent?: boolean }): Contact;
  getContact(id: string): Contact;
  searchContacts(q: string): Contact[];
  findOpenLead(contactId: string): Lead | null;
  createLead(contactId: string, source?: string): Lead;
  updateLead(id: string, patch: LeadPatch): Lead;
  getLead(id: string): Lead;
  listLeads(filter?: { status?: string; minScore?: number; q?: string }): (Lead & { contact_email: string; contact_name: string | null; contact_phone: string | null })[];
  addNote(contactId: string, author: string, body: string): { id: string };
  listNotes(contactId: string): { id: string; author: string; body: string; created_at: string }[];
  setOptOut(contactId: string, optedOut: boolean): Contact;
}

/** UK-centric phone normalisation for duplicate detection: "+44 7700 900123" -> "07700900123". */
export function normalisePhone(p: string | null | undefined): string | null {
  if (!p) return null;
  let d = p.replace(/[^\d+]/g, "");
  if (d.startsWith("+44")) d = "0" + d.slice(3);
  else if (d.startsWith("0044")) d = "0" + d.slice(4);
  d = d.replace(/\D/g, "");
  return d.length >= 10 && d.length <= 13 ? d : null;
}

const CreateContact = z.object({
  email: z.string().email().max(254).transform((e) => e.toLowerCase()),
  name: z.string().trim().max(120).nullish(),
  phone: z.string().max(40).nullish(),
  source: z.string().min(1).max(40),
  preferredContactMethod: ContactMethod.optional(),
});

export class LocalCrm implements CrmPort {
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock) {}
  private ts() { return this.clock.now().toISOString(); }

  findContactByEmail(email: string): Contact | null {
    this.faults.check("crm");
    return (this.db.prepare("SELECT * FROM contacts WHERE email = ? AND erased_at IS NULL").get(email.toLowerCase()) as unknown as Contact) ?? null;
  }

  findContactsByPhone(phone: string): Contact[] {
    const n = normalisePhone(phone);
    if (!n) return [];
    return this.db.prepare("SELECT * FROM contacts WHERE phone_normalised = ? AND erased_at IS NULL").all(n) as unknown as Contact[];
  }

  createContact(input: { email: string; name?: string | null; phone?: string | null; source: string; preferredContactMethod?: string }): Contact {
    this.faults.check("crm");
    const parsed = CreateContact.safeParse(input);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "Invalid contact", parsed.error.issues);
    const existing = this.db.prepare("SELECT id FROM contacts WHERE email = ?").get(parsed.data.email) as { id: string } | undefined;
    if (existing) throw new AppError("DUPLICATE", `Contact with email ${parsed.data.email} already exists`, { contactId: existing.id });
    const id = newId("CON");
    const now = this.ts();
    this.db.prepare(`INSERT INTO contacts (id,email,name,phone,phone_normalised,source,preferred_contact_method,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, parsed.data.email, parsed.data.name || null, parsed.data.phone ?? null, normalisePhone(parsed.data.phone),
      parsed.data.source, parsed.data.preferredContactMethod ?? "email", now, now);
    return this.getContact(id);
  }

  updateContact(id: string, patch: { name?: string; phone?: string; preferredContactMethod?: string; marketingConsent?: boolean }): Contact {
    this.faults.check("crm");
    const c = this.getContact(id);
    const method = patch.preferredContactMethod ? ContactMethod.parse(patch.preferredContactMethod) : c.preferred_contact_method;
    const phone = patch.phone ?? c.phone;
    this.db.prepare("UPDATE contacts SET name=?, phone=?, phone_normalised=?, preferred_contact_method=?, marketing_consent=?, updated_at=? WHERE id=?")
      .run(patch.name?.trim() || c.name, phone, normalisePhone(phone), method, patch.marketingConsent === undefined ? c.marketing_consent : patch.marketingConsent ? 1 : 0, this.ts(), id);
    return this.getContact(id);
  }

  getContact(id: string): Contact {
    const c = this.db.prepare("SELECT * FROM contacts WHERE id = ?").get(id) as unknown as Contact | undefined;
    if (!c) throw new AppError("NOT_FOUND", `Contact ${id} not found`);
    return c;
  }

  searchContacts(q: string): Contact[] {
    this.faults.check("crm");
    const like = `%${q.toLowerCase()}%`;
    return this.db.prepare("SELECT * FROM contacts WHERE erased_at IS NULL AND (lower(email) LIKE ? OR lower(coalesce(name,'')) LIKE ? OR coalesce(phone_normalised,'') LIKE ?) ORDER BY created_at DESC LIMIT 200")
      .all(like, like, like) as unknown as Contact[];
  }

  findOpenLead(contactId: string): Lead | null {
    const row = this.db.prepare("SELECT id FROM leads WHERE contact_id = ? AND status <> 'CLOSED' ORDER BY created_at DESC LIMIT 1").get(contactId) as { id: string } | undefined;
    return row ? this.getLead(row.id) : null;
  }

  createLead(contactId: string, source = "email"): Lead {
    this.faults.check("crm");
    this.getContact(contactId);
    const open = this.findOpenLead(contactId);
    if (open) throw new AppError("DUPLICATE", `Contact ${contactId} already has an open lead ${open.id}`, { leadId: open.id });
    const id = newId("LEAD");
    const now = this.ts();
    this.db.prepare("INSERT INTO leads (id,contact_id,status,requirements,source,created_at,updated_at) VALUES (?,?,'NEW','{}',?,?,?)")
      .run(id, contactId, source, now, now);
    return this.getLead(id);
  }

  updateLead(id: string, patch: LeadPatch): Lead {
    this.faults.check("crm");
    const l = this.getLead(id);
    if (patch.status && !(LEAD_STATUSES as readonly string[]).includes(patch.status)) throw new AppError("VALIDATION_ERROR", `Unknown lead status ${patch.status}`);
    const next = { ...l, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as Lead;
    const closedAt = next.status === "CLOSED" ? (l.closed_at ?? this.ts()) : null;
    this.db.prepare(`UPDATE leads SET status=?, requirements=?, assigned_negotiator_id=?, assigned_manager=?, score=?, score_explanation=?,
      next_action=?, follow_up_at=?, closed_at=?, updated_at=? WHERE id=?`).run(next.status, JSON.stringify(next.requirements ?? {}),
      next.assigned_negotiator_id, next.assigned_manager, next.score, JSON.stringify(next.score_explanation ?? []), next.next_action,
      next.follow_up_at, closedAt, this.ts(), id);
    return this.getLead(id);
  }

  getLead(id: string): Lead {
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as any;
    if (!row) throw new AppError("NOT_FOUND", `Lead ${id} not found`);
    return { ...row, requirements: json.parse(row.requirements, {}), score_explanation: json.parse(row.score_explanation, []) };
  }

  listLeads(filter: { status?: string; minScore?: number; q?: string } = {}) {
    const where = ["c.erased_at IS NULL"]; const args: (string | number)[] = [];
    if (filter.status) { where.push(`l.status IN (${filter.status.split(",").map(() => "?").join(",")})`); args.push(...filter.status.split(",")); }
    if (filter.minScore != null) { where.push("l.score >= ?"); args.push(filter.minScore); }
    if (filter.q) { where.push("(lower(c.email) LIKE ? OR lower(coalesce(c.name,'')) LIKE ?)"); args.push(`%${filter.q.toLowerCase()}%`, `%${filter.q.toLowerCase()}%`); }
    const rows = this.db.prepare(`SELECT l.*, c.email AS contact_email, c.name AS contact_name, c.phone AS contact_phone
      FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE ${where.join(" AND ")} ORDER BY l.score DESC, l.updated_at DESC`).all(...args) as any[];
    return rows.map((r) => ({ ...r, requirements: json.parse(r.requirements, {}), score_explanation: json.parse(r.score_explanation, []) }));
  }

  addNote(contactId: string, author: string, body: string) {
    this.faults.check("crm");
    this.getContact(contactId);
    if (!body.trim()) throw new AppError("VALIDATION_ERROR", "Note body is empty");
    const id = newId("NOTE");
    this.db.prepare("INSERT INTO crm_notes (id,contact_id,author,body,created_at) VALUES (?,?,?,?,?)").run(id, contactId, author, body.slice(0, 4000), this.ts());
    return { id };
  }

  listNotes(contactId: string) {
    return this.db.prepare("SELECT id,author,body,created_at FROM crm_notes WHERE contact_id = ? ORDER BY created_at, rowid").all(contactId) as any[];
  }

  setOptOut(contactId: string, optedOut: boolean): Contact {
    this.getContact(contactId);
    this.db.prepare("UPDATE contacts SET opted_out_at=?, marketing_consent=CASE WHEN ? THEN 0 ELSE marketing_consent END, updated_at=? WHERE id=?")
      .run(optedOut ? this.ts() : null, optedOut ? 1 : 0, this.ts(), contactId);
    return this.getContact(contactId);
  }
}
