import type { DatabaseSync } from "node:sqlite";

/**
 * Append-only schema migrations. Never edit a migration that has shipped;
 * add a new one. Each runs in its own transaction (see migrate()).
 */
export interface Migration { version: number; name: string; up: string | ((db: DatabaseSync) => void) }

export const LEAD_STATUSES = [
  "NEW", "CONTACTED", "QUALIFYING", "QUALIFIED", "HIGH_PRIORITY", "VIEWING_INTEREST",
  "VIEWING_BOOKED", "FOLLOW_UP", "NURTURE", "ESCALATED", "CLOSED",
] as const;

const V1_BASELINE = `
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, phone TEXT, source TEXT NOT NULL,
  marketing_consent INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id), stage TEXT NOT NULL,
  requirements TEXT NOT NULL DEFAULT '{}', assigned_negotiator_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crm_notes (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id), author TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_contact ON crm_notes(contact_id);
CREATE TABLE IF NOT EXISTS properties (
  id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('flat','maisonette','house')), title TEXT NOT NULL, address TEXT NOT NULL,
  area TEXT NOT NULL, postcode_district TEXT NOT NULL, price INTEGER NOT NULL CHECK (price > 0), bedrooms INTEGER NOT NULL,
  bathrooms INTEGER NOT NULL, description TEXT NOT NULL, features TEXT NOT NULL DEFAULT '[]', tenure TEXT NOT NULL, epc TEXT NOT NULL,
  council_tax_band TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('available','under_offer','sold_stc','withdrawn')),
  viewing_windows TEXT NOT NULL DEFAULT '[]', is_demo INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS negotiators (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, phone TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY, negotiator_id TEXT NOT NULL REFERENCES negotiators(id), start TEXT NOT NULL, end TEXT NOT NULL, title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('viewing','internal','valuation')), property_id TEXT, contact_id TEXT, workflow_id TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')), created_at TEXT NOT NULL, CHECK (end > start)
);
CREATE INDEX IF NOT EXISTS idx_events_neg ON calendar_events(negotiator_id, start);
CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, workflow_id TEXT, in_reply_to TEXT,
  status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_emails_wf ON emails(workflow_id);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, recipient TEXT NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, workflow_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, workflow_id TEXT, property_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, lead_id TEXT NOT NULL, state TEXT NOT NULL, requirements TEXT NOT NULL,
  missing TEXT NOT NULL DEFAULT '[]', shortlist TEXT NOT NULL DEFAULT '[]', proposed_slots TEXT NOT NULL DEFAULT '[]', booking TEXT,
  flags TEXT NOT NULL DEFAULT '[]', human_control INTEGER NOT NULL DEFAULT 0, pending_step TEXT, last_error TEXT,
  info_requests INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id), kind TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')), decided_by TEXT, decision_note TEXT, created_at TEXT NOT NULL, decided_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, workflow_id TEXT, actor TEXT NOT NULL, action TEXT NOT NULL, tool TEXT,
  input TEXT, output TEXT, status TEXT NOT NULL, duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_audit_wf ON audit_log(workflow_id, id);
`;

const statusList = LEAD_STATUSES.map((s) => `'${s}'`).join(",");

function hasColumn(db: DatabaseSync, table: string, col: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "baseline schema (v1 prototype)", up: V1_BASELINE },
  {
    version: 2,
    name: "commercial lead model, jobs, auth, privacy, integrations",
    up: (db) => {
      const add = (t: string, c: string, def: string) => { if (!hasColumn(db, t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); };
      // Contacts: communication preferences, opt-out, erasure, phone de-duplication
      add("contacts", "preferred_contact_method", "TEXT NOT NULL DEFAULT 'email'");
      add("contacts", "phone_normalised", "TEXT");
      add("contacts", "opted_out_at", "TEXT");
      add("contacts", "erased_at", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone_normalised)");

      // Leads: rebuild with the commercial status model and profile fields
      db.exec(`CREATE TABLE leads_v2 (
        id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id),
        status TEXT NOT NULL CHECK (status IN (${statusList})),
        requirements TEXT NOT NULL DEFAULT '{}', assigned_negotiator_id TEXT, assigned_manager TEXT,
        score INTEGER NOT NULL DEFAULT 0, score_explanation TEXT NOT NULL DEFAULT '[]', next_action TEXT, follow_up_at TEXT,
        market TEXT NOT NULL DEFAULT 'roehampton', source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT)`);
      db.exec(`INSERT INTO leads_v2 (id,contact_id,status,requirements,assigned_negotiator_id,created_at,updated_at)
        SELECT id, contact_id, CASE stage WHEN 'new' THEN 'NEW' WHEN 'qualifying' THEN 'QUALIFYING' WHEN 'qualified' THEN 'QUALIFIED'
          WHEN 'matched' THEN 'VIEWING_INTEREST' WHEN 'viewing_booked' THEN 'VIEWING_BOOKED' WHEN 'nurture' THEN 'NURTURE'
          WHEN 'escalated' THEN 'ESCALATED' ELSE 'CLOSED' END, requirements, assigned_negotiator_id, created_at, updated_at FROM leads`);
      db.exec("DROP TABLE leads");
      db.exec("ALTER TABLE leads_v2 RENAME TO leads");
      db.exec("CREATE INDEX idx_leads_contact ON leads(contact_id)");
      db.exec("CREATE INDEX idx_leads_status ON leads(status, score)");
      // At most one open lead per contact: duplicate enquiries attach to it.
      db.exec("CREATE UNIQUE INDEX ux_leads_open_contact ON leads(contact_id) WHERE status <> 'CLOSED'");

      // Messages (all channels) - the emails table becomes the unified conversation log
      add("emails", "channel", "TEXT NOT NULL DEFAULT 'email'");
      add("emails", "generated_by", "TEXT");
      add("emails", "provider", "TEXT");
      add("emails", "provider_message_id", "TEXT");
      add("emails", "attempts", "INTEGER NOT NULL DEFAULT 0");
      add("emails", "last_error", "TEXT");
      add("emails", "contact_id", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS idx_emails_status ON emails(direction, status)");

      // Properties: provenance and verification
      add("properties", "source", "TEXT NOT NULL DEFAULT 'demo'");
      add("properties", "source_ref", "TEXT");
      add("properties", "verification_status", "TEXT NOT NULL DEFAULT 'demo_unverified'");
      add("properties", "last_synced_at", "TEXT");
      add("properties", "market", "TEXT NOT NULL DEFAULT 'roehampton'");

      // Calendar: external sync
      add("negotiators", "calendar_id", "TEXT");
      add("negotiators", "active", "INTEGER NOT NULL DEFAULT 1");
      add("calendar_events", "external_provider", "TEXT");
      add("calendar_events", "external_event_id", "TEXT");
      add("calendar_events", "sync_status", "TEXT NOT NULL DEFAULT 'local_only'");

      // Workflows: channel, chat access, stretch options
      add("workflows", "channel", "TEXT NOT NULL DEFAULT 'email'");
      add("workflows", "chat_token_hash", "TEXT");
      add("workflows", "stretch_options", "TEXT NOT NULL DEFAULT '[]'");
      add("workflows", "market", "TEXT NOT NULL DEFAULT 'roehampton'");
      db.exec("CREATE INDEX IF NOT EXISTS idx_workflows_contact ON workflows(contact_id, state)");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_workflows_chat ON workflows(chat_token_hash) WHERE chat_token_hash IS NOT NULL");
      add("notifications", "delivered_to", "TEXT NOT NULL DEFAULT '[]'");

      db.exec(`
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, run_at TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')),
          attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, last_error TEXT,
          dedupe_key TEXT UNIQUE, workflow_id TEXT, locked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX idx_jobs_due ON jobs(status, run_at);
        CREATE INDEX idx_jobs_wf ON jobs(workflow_id);

        CREATE TABLE users (
          id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin','manager','negotiator','viewer')),
          password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, negotiator_id TEXT,
          failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, created_at TEXT NOT NULL, last_login_at TEXT);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
          ip TEXT, user_agent TEXT);
        CREATE INDEX idx_sessions_user ON sessions(user_id);

        CREATE TABLE consents (
          id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, purpose TEXT NOT NULL, granted INTEGER NOT NULL,
          source TEXT NOT NULL, wording_version TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE INDEX idx_consents_contact ON consents(contact_id, purpose);

        CREATE TABLE llm_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, workflow_id TEXT, agent TEXT NOT NULL, model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER,
          status TEXT NOT NULL, error TEXT);

        CREATE TABLE integration_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, provider TEXT NOT NULL, operation TEXT NOT NULL,
          status TEXT NOT NULL, duration_ms INTEGER, http_status INTEGER, error TEXT, ref TEXT);
        CREATE INDEX idx_integration_events ON integration_events(provider, id);

        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT);
      `);
    },
  },
];
