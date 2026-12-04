import crypto from "node:crypto";
import type { DB } from "../db/database.js";
import { tx } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";
import type { JobQueue } from "../jobs/queue.js";
import type { Settings } from "../config/settings.js";

/**
 * Technical support for data-subject rights (UK GDPR / DPA 2018).
 * These are capabilities, not a compliance guarantee: the agency (as
 * controller) must decide lawful bases, retention periods and when an
 * erasure request may be refused (e.g. AML record-keeping duties).
 */
export class PrivacyService {
  constructor(private db: DB, private clock: Clock, private jobs: JobQueue, private settings: Settings) {}

  /** Subject access: everything held about a contact, as JSON. */
  exportContact(contactId: string) {
    const contact = this.db.prepare("SELECT * FROM contacts WHERE id = ?").get(contactId) as any;
    if (!contact) throw new AppError("NOT_FOUND", `Contact ${contactId} not found`);
    const workflows = this.db.prepare("SELECT * FROM workflows WHERE contact_id = ?").all(contactId) as any[];
    const wfIds = workflows.map((w) => w.id);
    const inList = (col: string) => (wfIds.length ? `${col} IN (${wfIds.map(() => "?").join(",")})` : "0");
    return {
      exportedAt: this.clock.now().toISOString(),
      note: "Data held by the agency's buyer-enquiry platform about this person. Funding information is as stated by the person and has not been verified.",
      contact,
      leads: this.db.prepare("SELECT * FROM leads WHERE contact_id = ?").all(contactId),
      consents: this.db.prepare("SELECT * FROM consents WHERE contact_id = ? ORDER BY created_at").all(contactId),
      notes: this.db.prepare("SELECT author, body, created_at FROM crm_notes WHERE contact_id = ?").all(contactId),
      messages: this.db.prepare(`SELECT direction, channel, from_addr, to_addr, subject, body, status, created_at FROM emails WHERE contact_id = ? OR ${inList("workflow_id")} ORDER BY created_at`).all(contactId, ...wfIds),
      viewings: this.db.prepare(`SELECT start, end, title, status, property_id FROM calendar_events WHERE contact_id = ? OR ${inList("workflow_id")}`).all(contactId, ...wfIds),
      workflows: workflows.map((w) => ({ id: w.id, state: w.state, channel: w.channel, requirements: JSON.parse(w.requirements), created_at: w.created_at, updated_at: w.updated_at })),
      documents: this.db.prepare(`SELECT kind, title, content, created_at FROM documents WHERE ${inList("workflow_id")}`).all(...wfIds),
    };
  }

  /**
   * Erasure: personal data is removed or anonymised; a one-way hash of the
   * email is kept so the person stays suppressed from automated messages.
   * Non-personal facts (that a viewing slot was used) remain for diary integrity.
   */
  eraseContact(contactId: string, by: string, reason: string) {
    const contact = this.db.prepare("SELECT * FROM contacts WHERE id = ?").get(contactId) as any;
    if (!contact) throw new AppError("NOT_FOUND", `Contact ${contactId} not found`);
    if (contact.erased_at) throw new AppError("INVALID_STATE", "Contact already erased");
    const workflows = (this.db.prepare("SELECT id FROM workflows WHERE contact_id = ?").all(contactId) as { id: string }[]).map((w) => w.id);
    const now = this.clock.now().toISOString();
    const suppressHash = crypto.createHash("sha256").update(String(contact.email).toLowerCase()).digest("hex").slice(0, 32);
    let cancelled = 0;
    for (const id of workflows) cancelled += this.jobs.cancel({ workflowId: id }, "contact erased");
    tx(this.db, () => {
      this.db.prepare(`UPDATE contacts SET email=?, name=NULL, phone=NULL, phone_normalised=NULL, marketing_consent=0, opted_out_at=coalesce(opted_out_at,?), erased_at=?, updated_at=? WHERE id=?`)
        .run(`erased-${suppressHash}@erased.invalid`, now, now, now, contactId);
      this.db.prepare("DELETE FROM crm_notes WHERE contact_id = ?").run(contactId);
      this.db.prepare("UPDATE leads SET status='CLOSED', requirements='{}', score_explanation='[]', next_action=NULL, follow_up_at=NULL, closed_at=coalesce(closed_at,?), updated_at=? WHERE contact_id=?").run(now, now, contactId);
      for (const id of workflows) {
        this.db.prepare("UPDATE workflows SET state='CLOSED', requirements='{}', shortlist='[]', stretch_options='[]', proposed_slots='[]', human_control=1, chat_token_hash=NULL, updated_at=? WHERE id=?").run(now, id);
        this.db.prepare("UPDATE emails SET from_addr=CASE WHEN direction='inbound' THEN 'erased' ELSE from_addr END, to_addr=CASE WHEN direction='outbound' THEN 'erased' ELSE to_addr END, subject='[erased]', body='[erased]' WHERE workflow_id=?").run(id);
        this.db.prepare("DELETE FROM documents WHERE workflow_id = ?").run(id);
        this.db.prepare("UPDATE approvals SET payload='{}', summary='[erased]' WHERE workflow_id = ?").run(id);
        this.db.prepare("UPDATE audit_log SET input=NULL, output=NULL WHERE workflow_id = ?").run(id);
        this.db.prepare("UPDATE notifications SET body='[erased]' WHERE workflow_id = ?").run(id);
      }
      this.db.prepare("UPDATE emails SET from_addr='erased', subject='[erased]', body='[erased]' WHERE contact_id=?").run(contactId);
      this.db.prepare("UPDATE calendar_events SET title='Viewing (customer data erased)', contact_id=NULL WHERE contact_id=?").run(contactId);
      this.db.prepare("UPDATE consents SET source='erased' WHERE contact_id=?").run(contactId);
      this.db.prepare("INSERT INTO audit_log (ts,workflow_id,actor,action,input,status) VALUES (?,?,?,?,?,?)").run(now, null, `human:${by}`, "contact_erased", JSON.stringify({ contactId, reason }), "ok");
    });
    return { contactId, workflowsAnonymised: workflows.length, jobsCancelled: cancelled };
  }

  /** Is this address suppressed because its owner was erased? */
  isSuppressed(email: string): boolean {
    const h = crypto.createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 32);
    return Boolean(this.db.prepare("SELECT 1 FROM contacts WHERE email = ?").get(`erased-${h}@erased.invalid`));
  }

  /** Retention: anonymise contacts whose only leads closed long ago; trim old audit entries. */
  purgeExpired(by = "retention-policy") {
    const closedDays = this.settings.get("retention.closedLeadDays");
    const auditDays = this.settings.get("retention.auditDays");
    const cutoff = new Date(this.clock.now().getTime() - closedDays * 86_400_000).toISOString();
    const due = this.db.prepare(`SELECT c.id FROM contacts c WHERE c.erased_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = c.id AND (l.status <> 'CLOSED' OR coalesce(l.closed_at, l.updated_at) > ?))
      AND EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = c.id)`).all(cutoff) as { id: string }[];
    for (const { id } of due) this.eraseContact(id, by, `retention: closed for more than ${closedDays} days`);
    const auditCutoff = new Date(this.clock.now().getTime() - auditDays * 86_400_000).toISOString();
    const r = this.db.prepare("DELETE FROM audit_log WHERE ts < ?").run(auditCutoff);
    const s = this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(this.clock.now().toISOString());
    return { contactsAnonymised: due.length, auditEntriesDeleted: Number(r.changes), expiredSessionsDeleted: Number(s.changes) };
  }
}
