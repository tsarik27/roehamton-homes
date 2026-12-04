import { z } from "zod";
import type { DB } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";

/**
 * Agency-editable business settings, stored in the database (no secrets here;
 * credentials live only in environment variables). Every key has a schema and
 * a default, so a missing or corrupt value can never break the workflow.
 */
export const SETTINGS = {
  "agency.name": { schema: z.string().min(1).max(120), default: "Roehampton Homes (demo agency)", label: "Agency name shown in customer emails" },
  "agency.replyFooter": { schema: z.string().max(1000), default: "This is a demonstration system. All property listings marked DEMO are fictional. We do not provide mortgage, legal or financial advice.", label: "Footer added to every customer message" },
  "agency.managerName": { schema: z.string().min(1).max(120), default: "Sales Manager", label: "Who receives escalations and approval requests" },
  "market.active": { schema: z.string().min(1), default: "roehampton", label: "Active market (see Markets)" },
  "approvals.requireShortlistApproval": { schema: z.boolean(), default: true, label: "A person must approve every shortlist before it is sent" },
  "matching.maxResults": { schema: z.number().int().min(1).max(8), default: 4, label: "Maximum properties in a shortlist" },
  "matching.stretchPercent": { schema: z.number().min(0).max(25), default: 10, label: "How far above budget a stretch option may be (only shown with buyer permission)" },
  "followup.unansweredHours": { schema: z.number().min(1).max(720), default: 48, label: "Hours before a reminder when the buyer has not answered" },
  "followup.maxReminders": { schema: z.number().int().min(0).max(3), default: 1, label: "Reminders per unanswered question round" },
  "followup.postViewingHours": { schema: z.number().min(0).max(168), default: 3, label: "Hours after a viewing ends before the feedback request is sent" },
  "followup.viewingReminderHours": { schema: z.number().min(0).max(72), default: 24, label: "Hours before a viewing to send a reminder (0 = off)" },
  "followup.quietHoursStart": { schema: z.number().int().min(0).max(23), default: 21, label: "No automated messages from this hour (London time)" },
  "followup.quietHoursEnd": { schema: z.number().int().min(0).max(23), default: 8, label: "Automated messages resume at this hour" },
  "scoring.highPriorityThreshold": { schema: z.number().int().min(50).max(100), default: 75, label: "Lead score at or above which a qualified lead is HIGH_PRIORITY" },
  "retention.closedLeadDays": { schema: z.number().int().min(30).max(3650), default: 365, label: "Anonymise closed leads after this many days" },
  "retention.auditDays": { schema: z.number().int().min(90).max(3650), default: 730, label: "Delete audit entries older than this" },
  "privacy.noticeVersion": { schema: z.string().min(1).max(40), default: "draft-2026-12", label: "Version of the privacy notice shown on forms" },
} as const;
export type SettingKey = keyof typeof SETTINGS;
type SettingValue<K extends SettingKey> = z.infer<(typeof SETTINGS)[K]["schema"]>;

export class Settings {
  constructor(private db: DB, private clock: Clock) {}

  get<K extends SettingKey>(key: K): SettingValue<K> {
    const def = SETTINGS[key];
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row) return def.default as SettingValue<K>;
    try {
      const parsed = def.schema.safeParse(JSON.parse(row.value));
      return (parsed.success ? parsed.data : def.default) as SettingValue<K>;
    } catch {
      return def.default as SettingValue<K>;
    }
  }

  set(key: string, value: unknown, by: string) {
    if (!(key in SETTINGS)) throw new AppError("VALIDATION_ERROR", `Unknown setting ${key}`);
    const def = SETTINGS[key as SettingKey];
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", `Invalid value for ${key}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
    this.db.prepare("INSERT INTO settings (key,value,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by")
      .run(key, JSON.stringify(parsed.data), this.clock.now().toISOString(), by);
    return this.get(key as SettingKey);
  }

  all() {
    return (Object.keys(SETTINGS) as SettingKey[]).map((k) => ({ key: k, label: SETTINGS[k].label, value: this.get(k), default: SETTINGS[k].default }));
  }
}
