import { z } from "zod";
import { type DB, newId, json, tx } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import { overlaps, type Clock } from "../shared/clock.js";
import type { FaultInjector } from "../mocks/faults.js";

/* =====================================================================
 * Property inventory (local store). Listings arrive from an authorised
 * provider (agency feed / CRM) via the property_sync job, or are DEMO DATA.
 * Every row records where it came from and whether it is verified.
 * ===================================================================== */
export interface ViewingWindow { days: number[]; from: string; to: string }
export interface Property {
  id: string; type: "flat" | "maisonette" | "house"; title: string; address: string; area: string;
  postcode_district: string; price: number; bedrooms: number; bathrooms: number; description: string;
  features: string[]; tenure: string; epc: string; council_tax_band: string;
  status: "available" | "under_offer" | "sold_stc" | "withdrawn"; viewing_windows: ViewingWindow[]; is_demo: number;
  source: string; source_ref: string | null; verification_status: "demo_unverified" | "verified" | "unverified" | "stale"; last_synced_at: string | null; market: string;
}

export const PropertySearch = z.object({
  maxPrice: z.number().int().positive().optional(),
  minPrice: z.number().int().nonnegative().optional(),
  minBedrooms: z.number().int().min(0).optional(),
  types: z.array(z.enum(["flat", "maisonette", "house"])).optional(),
  areas: z.array(z.string()).optional(),
  postcodeDistricts: z.array(z.string().regex(/^[A-Z]{1,2}\d{1,2}[A-Z]?$/)).optional(),
  includeUnavailable: z.boolean().optional(),
});
export type PropertySearch = z.infer<typeof PropertySearch>;

export const PropertyInput = z.object({
  id: z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,39}$/),
  type: z.enum(["flat", "maisonette", "house"]),
  title: z.string().min(1).max(200), address: z.string().min(1).max(300), area: z.string().min(1).max(120),
  postcode_district: z.string().regex(/^[A-Z]{1,2}\d{1,2}[A-Z]?$/), price: z.number().int().positive(),
  bedrooms: z.number().int().min(0).max(20), bathrooms: z.number().int().min(0).max(20),
  description: z.string().max(5000).default(""), features: z.array(z.string().max(120)).max(40).default([]),
  tenure: z.string().max(300).default("Not stated"), epc: z.string().max(10).default("Not stated"), council_tax_band: z.string().max(10).default("Not stated"),
  status: z.enum(["available", "under_offer", "sold_stc", "withdrawn"]),
  viewing_windows: z.array(z.object({ days: z.array(z.number().int().min(0).max(6)), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) })).default([]),
  source_ref: z.string().max(120).optional(),
});
export type PropertyInput = z.infer<typeof PropertyInput>;

export interface PropertyPort {
  search(criteria: PropertySearch): Property[];
  get(id: string): Property;
  list(): Property[];
  updateStatus(id: string, status: Property["status"]): Property;
  upsertFromSource(items: PropertyInput[], source: string, verified: boolean, market: string): { upserted: number; withdrawn: number };
}

function rowToProperty(r: any): Property {
  return { ...r, features: json.parse(r.features, []), viewing_windows: json.parse(r.viewing_windows, []) };
}

export class LocalPropertyStore implements PropertyPort {
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock) {}

  search(criteria: PropertySearch): Property[] {
    this.faults.check("properties");
    const c = PropertySearch.safeParse(criteria);
    if (!c.success) throw new AppError("VALIDATION_ERROR", "Invalid property search", c.error.issues);
    const where: string[] = [];
    const args: (string | number)[] = [];
    const districts = c.data.postcodeDistricts?.length ? c.data.postcodeDistricts : ["SW15"];
    where.push(`postcode_district IN (${districts.map(() => "?").join(",")})`); args.push(...districts);
    if (!c.data.includeUnavailable) where.push("status = 'available'");
    if (c.data.maxPrice != null) { where.push("price <= ?"); args.push(c.data.maxPrice); }
    if (c.data.minPrice != null) { where.push("price >= ?"); args.push(c.data.minPrice); }
    if (c.data.minBedrooms != null) { where.push("bedrooms >= ?"); args.push(c.data.minBedrooms); }
    if (c.data.types?.length) { where.push(`type IN (${c.data.types.map(() => "?").join(",")})`); args.push(...c.data.types); }
    const rows = this.db.prepare(`SELECT * FROM properties WHERE ${where.join(" AND ")} ORDER BY price`).all(...args) as any[];
    let res = rows.map(rowToProperty);
    if (c.data.areas?.length) {
      const wanted = c.data.areas.map((a) => a.toLowerCase());
      res = res.filter((p) => wanted.some((w) => p.area.toLowerCase().includes(w) || w.includes(p.area.toLowerCase())));
    }
    return res;
  }

  get(id: string): Property {
    this.faults.check("properties");
    const r = this.db.prepare("SELECT * FROM properties WHERE id = ?").get(id);
    if (!r) throw new AppError("NOT_FOUND", `Property ${id} not found`);
    return rowToProperty(r);
  }

  list(): Property[] {
    return (this.db.prepare("SELECT * FROM properties ORDER BY id").all() as any[]).map(rowToProperty);
  }

  updateStatus(id: string, status: Property["status"]): Property {
    this.faults.check("properties");
    if (!["available", "under_offer", "sold_stc", "withdrawn"].includes(status)) throw new AppError("VALIDATION_ERROR", "Invalid status");
    this.get(id);
    this.db.prepare("UPDATE properties SET status = ? WHERE id = ?").run(status, id);
    return this.get(id);
  }

  /** Import from an authorised provider. Listings that disappear from the source are withdrawn, never silently kept. */
  upsertFromSource(items: PropertyInput[], source: string, verified: boolean, market: string) {
    const now = this.clock.now().toISOString();
    const valid = items.map((i) => PropertyInput.parse(i));
    return tx(this.db, () => {
      const ins = this.db.prepare(`INSERT INTO properties (id,type,title,address,area,postcode_district,price,bedrooms,bathrooms,description,features,tenure,epc,
        council_tax_band,status,viewing_windows,is_demo,source,source_ref,verification_status,last_synced_at,market)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type,title=excluded.title,address=excluded.address,area=excluded.area,postcode_district=excluded.postcode_district,
        price=excluded.price,bedrooms=excluded.bedrooms,bathrooms=excluded.bathrooms,description=excluded.description,features=excluded.features,tenure=excluded.tenure,
        epc=excluded.epc,council_tax_band=excluded.council_tax_band,status=excluded.status,viewing_windows=excluded.viewing_windows,is_demo=0,source=excluded.source,
        source_ref=excluded.source_ref,verification_status=excluded.verification_status,last_synced_at=excluded.last_synced_at,market=excluded.market`);
      for (const p of valid) {
        ins.run(p.id, p.type, p.title, p.address, p.area, p.postcode_district, p.price, p.bedrooms, p.bathrooms, p.description, JSON.stringify(p.features),
          p.tenure, p.epc, p.council_tax_band, p.status, JSON.stringify(p.viewing_windows), source, p.source_ref ?? null, verified ? "verified" : "unverified", now, market);
      }
      const ids = valid.map((p) => p.id);
      const placeholders = ids.length ? ids.map(() => "?").join(",") : "''";
      const r = this.db.prepare(`UPDATE properties SET status='withdrawn', verification_status='stale', last_synced_at=? WHERE source = ? AND id NOT IN (${placeholders}) AND status <> 'withdrawn'`)
        .run(now, source, ...ids);
      return { upserted: valid.length, withdrawn: Number(r.changes) };
    });
  }
}

/* =====================================================================
 * Diary (local, authoritative for double-booking). External calendars
 * (Google / Outlook) are consulted for free/busy before booking and are
 * updated afterwards by the calendar_sync job.
 * ===================================================================== */
export interface CalendarEvent {
  id: string; negotiator_id: string; start: string; end: string; title: string; kind: string;
  property_id: string | null; contact_id: string | null; workflow_id: string | null; status: string; created_at: string;
  external_provider: string | null; external_event_id: string | null; sync_status: string;
}
export interface Negotiator { id: string; name: string; email: string; phone: string; calendar_id: string | null; active: number }

export interface CalendarPort {
  listNegotiators(): Negotiator[];
  getNegotiator(id: string): Negotiator;
  listEvents(filter: { negotiatorId?: string; from?: string; to?: string; workflowId?: string }): CalendarEvent[];
  isFree(negotiatorId: string, start: string, end: string): boolean;
  createEvent(input: { negotiatorId: string; start: string; end: string; title: string; kind: "viewing" | "internal" | "valuation"; propertyId?: string; contactId?: string; workflowId?: string }): CalendarEvent;
  cancelEvent(id: string): CalendarEvent;
  getEvent(id: string): CalendarEvent;
  markSynced(id: string, provider: string, externalId: string | null, status: string): void;
}

const LOCAL_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export class LocalCalendar implements CalendarPort {
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock) {}

  listNegotiators(): Negotiator[] {
    this.faults.check("calendar");
    return this.db.prepare("SELECT * FROM negotiators WHERE active = 1 ORDER BY id").all() as unknown as Negotiator[];
  }

  getNegotiator(id: string): Negotiator {
    const n = this.db.prepare("SELECT * FROM negotiators WHERE id = ?").get(id) as unknown as Negotiator | undefined;
    if (!n) throw new AppError("NOT_FOUND", `Negotiator ${id} not found`);
    return n;
  }

  listEvents(filter: { negotiatorId?: string; from?: string; to?: string; workflowId?: string }): CalendarEvent[] {
    this.faults.check("calendar");
    const where = ["status = 'confirmed'"];
    const args: string[] = [];
    if (filter.negotiatorId) { where.push("negotiator_id = ?"); args.push(filter.negotiatorId); }
    if (filter.from) { where.push("end > ?"); args.push(filter.from); }
    if (filter.to) { where.push("start < ?"); args.push(filter.to); }
    if (filter.workflowId) { where.push("workflow_id = ?"); args.push(filter.workflowId); }
    return this.db.prepare(`SELECT * FROM calendar_events WHERE ${where.join(" AND ")} ORDER BY start`).all(...args) as unknown as CalendarEvent[];
  }

  isFree(negotiatorId: string, start: string, end: string): boolean {
    const evs = this.db.prepare("SELECT start, end FROM calendar_events WHERE negotiator_id = ? AND status = 'confirmed' AND start < ? AND end > ?")
      .all(negotiatorId, end, start) as { start: string; end: string }[];
    return !evs.some((e) => overlaps(start, end, e.start, e.end));
  }

  createEvent(input: { negotiatorId: string; start: string; end: string; title: string; kind: "viewing" | "internal" | "valuation"; propertyId?: string; contactId?: string; workflowId?: string }): CalendarEvent {
    this.faults.check("calendar");
    if (!LOCAL_TS.test(input.start) || !LOCAL_TS.test(input.end)) throw new AppError("VALIDATION_ERROR", "start/end must be YYYY-MM-DDTHH:mm");
    if (input.end <= input.start) throw new AppError("VALIDATION_ERROR", "end must be after start");
    this.getNegotiator(input.negotiatorId);
    const id = newId("EV");
    // Check + insert inside one transaction so two bookings cannot both win.
    tx(this.db, () => {
      if (!this.isFree(input.negotiatorId, input.start, input.end)) {
        throw new AppError("CONFLICT", `Negotiator ${input.negotiatorId} is already booked between ${input.start} and ${input.end}`);
      }
      this.db.prepare(`INSERT INTO calendar_events (id,negotiator_id,start,end,title,kind,property_id,contact_id,workflow_id,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,'confirmed',?)`).run(id, input.negotiatorId, input.start, input.end, input.title, input.kind,
        input.propertyId ?? null, input.contactId ?? null, input.workflowId ?? null, this.clock.now().toISOString());
    });
    return this.getEvent(id);
  }

  getEvent(id: string): CalendarEvent {
    const r = this.db.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id) as unknown as CalendarEvent | undefined;
    if (!r) throw new AppError("NOT_FOUND", `Event ${id} not found`);
    return r;
  }

  cancelEvent(id: string): CalendarEvent {
    this.faults.check("calendar");
    this.getEvent(id);
    this.db.prepare("UPDATE calendar_events SET status = 'cancelled' WHERE id = ?").run(id);
    return this.getEvent(id);
  }

  markSynced(id: string, provider: string, externalId: string | null, status: string) {
    this.db.prepare("UPDATE calendar_events SET external_provider=?, external_event_id=coalesce(?, external_event_id), sync_status=? WHERE id=?").run(provider, externalId, status, id);
  }
}

/* =====================================================================
 * Message store (all channels). Inbound messages are de-duplicated by
 * provider Message-ID. Outbound messages are written to an OUTBOX with
 * status 'queued'; the deliver_message job hands them to the configured
 * provider (or the local mock) and records 'sent' / 'failed'.
 * ===================================================================== */
export type Channel = "email" | "website_form" | "web_chat" | "sms" | "voice";
export interface EmailRecord {
  id: string; message_id: string; direction: "inbound" | "outbound"; from_addr: string; to_addr: string;
  subject: string; body: string; workflow_id: string | null; in_reply_to: string | null; status: string; created_at: string;
  channel: Channel; generated_by: string | null; provider: string | null; provider_message_id: string | null; attempts: number; last_error: string | null; contact_id: string | null;
}

export interface EmailPort {
  recordInbound(input: { messageId: string; from: string; subject: string; body: string; inReplyTo?: string; channel?: Channel }): EmailRecord;
  send(input: { to: string; subject: string; body: string; workflowId?: string; inReplyTo?: string; channel?: Channel; generatedBy?: string; transactional?: boolean }): EmailRecord;
  attachToWorkflow(emailId: string, workflowId: string): void;
  list(filter: { workflowId?: string; address?: string; status?: string; direction?: string }): EmailRecord[];
  get(id: string): EmailRecord;
  markDelivery(id: string, r: { status: "sent" | "failed" | "queued" | "suppressed" | "dry_run" | "simulated"; provider?: string; providerMessageId?: string | null; error?: string | null }): void;
  /** Called after an outbound message is queued (wires the outbox job). */
  onQueued?: (m: EmailRecord) => void;
}

const SendEmail = z.object({ to: z.string().email(), subject: z.string().min(1).max(300), body: z.string().min(1).max(50_000) });

export class MessageStore implements EmailPort {
  onQueued?: (m: EmailRecord) => void;
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock, private agencyAddress: string) {}

  recordInbound(input: { messageId: string; from: string; subject: string; body: string; inReplyTo?: string; channel?: Channel }): EmailRecord {
    if (this.db.prepare("SELECT id FROM emails WHERE message_id = ?").get(input.messageId)) {
      throw new AppError("DUPLICATE", `Message ${input.messageId} already processed`);
    }
    const id = newId("EM");
    const contact = this.db.prepare("SELECT id FROM contacts WHERE email = ?").get(input.from.toLowerCase()) as { id: string } | undefined;
    this.db.prepare(`INSERT INTO emails (id,message_id,direction,from_addr,to_addr,subject,body,in_reply_to,status,created_at,channel,generated_by,contact_id)
      VALUES (?,?,'inbound',?,?,?,?,?,'received',?,?,'customer',?)`).run(id, input.messageId, input.from.toLowerCase(), this.agencyAddress,
      input.subject, input.body, input.inReplyTo ?? null, this.clock.now().toISOString(), input.channel ?? "email", contact?.id ?? null);
    return this.get(id);
  }

  send(input: { to: string; subject: string; body: string; workflowId?: string; inReplyTo?: string; channel?: Channel; generatedBy?: string; transactional?: boolean }): EmailRecord {
    this.faults.check("email");
    const v = SendEmail.safeParse(input);
    if (!v.success) throw new AppError("VALIDATION_ERROR", "Invalid outbound message", v.error.issues);
    const contact = this.db.prepare("SELECT id, opted_out_at, erased_at FROM contacts WHERE email = ?").get(input.to.toLowerCase()) as { id: string; opted_out_at: string | null; erased_at: string | null } | undefined;
    if (contact?.erased_at) throw new AppError("OPTED_OUT", "Contact data was erased; messaging is blocked");
    if (contact?.opted_out_at && !input.transactional) throw new AppError("OPTED_OUT", `${input.to} has opted out of communications`);
    const id = newId("EM");
    const messageId = `<${id}@${this.agencyAddress.split("@")[1] ?? "localhost"}>`;
    this.db.prepare(`INSERT INTO emails (id,message_id,direction,from_addr,to_addr,subject,body,workflow_id,in_reply_to,status,created_at,channel,generated_by,contact_id)
      VALUES (?,?,'outbound',?,?,?,?,?,?,'queued',?,?,?,?)`).run(id, messageId, this.agencyAddress, input.to.toLowerCase(), input.subject,
      input.body, input.workflowId ?? null, input.inReplyTo ?? null, this.clock.now().toISOString(), input.channel ?? "email", input.generatedBy ?? "template", contact?.id ?? null);
    const rec = this.get(id);
    this.onQueued?.(rec);
    return rec;
  }

  markDelivery(id: string, r: { status: "sent" | "failed" | "queued" | "suppressed" | "dry_run" | "simulated"; provider?: string; providerMessageId?: string | null; error?: string | null }) {
    this.db.prepare("UPDATE emails SET status=?, provider=coalesce(?,provider), provider_message_id=coalesce(?,provider_message_id), attempts=attempts+1, last_error=? WHERE id=?")
      .run(r.status, r.provider ?? null, r.providerMessageId ?? null, r.error ?? null, id);
  }

  attachToWorkflow(emailId: string, workflowId: string) {
    this.db.prepare("UPDATE emails SET workflow_id = ? WHERE id = ?").run(workflowId, emailId);
  }

  get(id: string): EmailRecord {
    const e = this.db.prepare("SELECT * FROM emails WHERE id = ?").get(id) as unknown as EmailRecord | undefined;
    if (!e) throw new AppError("NOT_FOUND", `Message ${id} not found`);
    return e;
  }

  list(filter: { workflowId?: string; address?: string; status?: string; direction?: string }): EmailRecord[] {
    const where: string[] = ["1=1"];
    const args: string[] = [];
    if (filter.workflowId) { where.push("workflow_id = ?"); args.push(filter.workflowId); }
    if (filter.address) { where.push("(from_addr = ? OR to_addr = ?)"); args.push(filter.address.toLowerCase(), filter.address.toLowerCase()); }
    if (filter.status) { where.push("status = ?"); args.push(filter.status); }
    if (filter.direction) { where.push("direction = ?"); args.push(filter.direction); }
    return this.db.prepare(`SELECT * FROM emails WHERE ${where.join(" AND ")} ORDER BY created_at, rowid`).all(...args) as unknown as EmailRecord[];
  }
}

/* =====================================================================
 * Staff notifications. Always visible on the dashboard; additionally
 * fanned out to Slack / Teams / email by the staff_alert job.
 * ===================================================================== */
export interface NotificationPort {
  notify(input: { recipient: string; channel: "email" | "sms" | "dashboard"; title: string; body: string; workflowId?: string }): { id: string };
  list(): any[];
  onCreated?: (n: { id: string; title: string; body: string; workflowId?: string }) => void;
}
export class Notifications implements NotificationPort {
  onCreated?: (n: { id: string; title: string; body: string; workflowId?: string }) => void;
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock) {}
  notify(input: { recipient: string; channel: "email" | "sms" | "dashboard"; title: string; body: string; workflowId?: string }) {
    this.faults.check("email");
    const id = newId("NTF");
    this.db.prepare("INSERT INTO notifications (id,recipient,channel,title,body,workflow_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, input.recipient, input.channel, input.title, input.body, input.workflowId ?? null, this.clock.now().toISOString());
    this.onCreated?.({ id, title: input.title, body: input.body, workflowId: input.workflowId });
    return { id };
  }
  list() {
    return this.db.prepare("SELECT * FROM notifications ORDER BY created_at DESC, rowid DESC LIMIT 200").all();
  }
}

/* =====================================================================
 * Documents (generated confirmations, shortlists, lead reports).
 * ===================================================================== */
export type DocumentKind = "viewing_confirmation" | "property_shortlist" | "requirements_summary" | "lead_report";
export interface DocumentPort {
  create(input: { kind: DocumentKind; title: string; content: string; workflowId?: string; propertyId?: string }): { id: string };
  list(filter: { workflowId?: string }): any[];
  get(id: string): any;
}
export class DocumentStore implements DocumentPort {
  constructor(private db: DB, private faults: FaultInjector, private clock: Clock) {}
  create(input: { kind: DocumentKind; title: string; content: string; workflowId?: string; propertyId?: string }) {
    this.faults.check("documents");
    if (!input.content.trim()) throw new AppError("VALIDATION_ERROR", "Document content empty");
    const id = newId("DOC");
    this.db.prepare("INSERT INTO documents (id,kind,title,content,workflow_id,property_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, input.kind, input.title, input.content, input.workflowId ?? null, input.propertyId ?? null, this.clock.now().toISOString());
    return { id };
  }
  list(filter: { workflowId?: string }) {
    if (filter.workflowId) return this.db.prepare("SELECT * FROM documents WHERE workflow_id = ? ORDER BY created_at, rowid").all(filter.workflowId);
    return this.db.prepare("SELECT * FROM documents ORDER BY created_at DESC LIMIT 200").all();
  }
  get(id: string) {
    const d = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
    if (!d) throw new AppError("NOT_FOUND", `Document ${id} not found`);
    return d;
  }
}
