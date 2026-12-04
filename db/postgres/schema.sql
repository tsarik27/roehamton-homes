-- PostgreSQL target schema (equivalent of SQLite schema version 2).
-- STATUS: migration target only. The application currently runs on SQLite
-- (node:sqlite, synchronous API). Switching requires an async data-access
-- layer (e.g. node-postgres) - see docs/DEPLOYMENT_GUIDE.md, section "PostgreSQL".
-- Timestamps are timestamptz; JSON columns are jsonb.

CREATE TABLE contacts (
  id text PRIMARY KEY, email text NOT NULL UNIQUE, name text, phone text, phone_normalised text, source text NOT NULL,
  marketing_consent boolean NOT NULL DEFAULT false, preferred_contact_method text NOT NULL DEFAULT 'email',
  opted_out_at timestamptz, erased_at timestamptz, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX idx_contacts_phone ON contacts(phone_normalised);

CREATE TABLE leads (
  id text PRIMARY KEY, contact_id text NOT NULL REFERENCES contacts(id),
  status text NOT NULL CHECK (status IN ('NEW','CONTACTED','QUALIFYING','QUALIFIED','HIGH_PRIORITY','VIEWING_INTEREST','VIEWING_BOOKED','FOLLOW_UP','NURTURE','ESCALATED','CLOSED')),
  requirements jsonb NOT NULL DEFAULT '{}', assigned_negotiator_id text, assigned_manager text, score integer NOT NULL DEFAULT 0,
  score_explanation jsonb NOT NULL DEFAULT '[]', next_action text, follow_up_at text, market text NOT NULL DEFAULT 'roehampton', source text,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, closed_at timestamptz
);
CREATE UNIQUE INDEX ux_leads_open_contact ON leads(contact_id) WHERE status <> 'CLOSED';
CREATE INDEX idx_leads_status ON leads(status, score);

CREATE TABLE crm_notes (id text PRIMARY KEY, contact_id text NOT NULL REFERENCES contacts(id), author text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL);

CREATE TABLE properties (
  id text PRIMARY KEY, type text NOT NULL CHECK (type IN ('flat','maisonette','house')), title text NOT NULL, address text NOT NULL, area text NOT NULL,
  postcode_district text NOT NULL, price integer NOT NULL CHECK (price > 0), bedrooms integer NOT NULL, bathrooms integer NOT NULL, description text NOT NULL,
  features jsonb NOT NULL DEFAULT '[]', tenure text NOT NULL, epc text NOT NULL, council_tax_band text NOT NULL,
  status text NOT NULL CHECK (status IN ('available','under_offer','sold_stc','withdrawn')), viewing_windows jsonb NOT NULL DEFAULT '[]',
  is_demo boolean NOT NULL DEFAULT true, source text NOT NULL DEFAULT 'demo', source_ref text, verification_status text NOT NULL DEFAULT 'demo_unverified',
  last_synced_at timestamptz, market text NOT NULL DEFAULT 'roehampton'
);

CREATE TABLE negotiators (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, phone text NOT NULL, calendar_id text, active boolean NOT NULL DEFAULT true);

-- Double-booking is additionally prevented at database level with an exclusion constraint.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE TABLE calendar_events (
  id text PRIMARY KEY, negotiator_id text NOT NULL REFERENCES negotiators(id), start_local timestamp NOT NULL, end_local timestamp NOT NULL, title text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('viewing','internal','valuation')), property_id text, contact_id text, workflow_id text,
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')), created_at timestamptz NOT NULL,
  external_provider text, external_event_id text, sync_status text NOT NULL DEFAULT 'local_only', CHECK (end_local > start_local),
  EXCLUDE USING gist (negotiator_id WITH =, tsrange(start_local, end_local) WITH &&) WHERE (status = 'confirmed')
);

CREATE TABLE emails (
  id text PRIMARY KEY, message_id text NOT NULL UNIQUE, direction text NOT NULL CHECK (direction IN ('inbound','outbound')), from_addr text NOT NULL, to_addr text NOT NULL,
  subject text NOT NULL, body text NOT NULL, workflow_id text, in_reply_to text, status text NOT NULL, created_at timestamptz NOT NULL, channel text NOT NULL DEFAULT 'email',
  generated_by text, provider text, provider_message_id text, attempts integer NOT NULL DEFAULT 0, last_error text, contact_id text
);
CREATE INDEX idx_emails_wf ON emails(workflow_id);

CREATE TABLE notifications (id text PRIMARY KEY, recipient text NOT NULL, channel text NOT NULL, title text NOT NULL, body text NOT NULL, workflow_id text, created_at timestamptz NOT NULL, delivered_to jsonb NOT NULL DEFAULT '[]');
CREATE TABLE documents (id text PRIMARY KEY, kind text NOT NULL, title text NOT NULL, content text NOT NULL, workflow_id text, property_id text, created_at timestamptz NOT NULL);

CREATE TABLE workflows (
  id text PRIMARY KEY, contact_id text NOT NULL, lead_id text NOT NULL, state text NOT NULL, requirements jsonb NOT NULL, missing jsonb NOT NULL DEFAULT '[]',
  shortlist jsonb NOT NULL DEFAULT '[]', stretch_options jsonb NOT NULL DEFAULT '[]', proposed_slots jsonb NOT NULL DEFAULT '[]', booking jsonb, flags jsonb NOT NULL DEFAULT '[]',
  human_control boolean NOT NULL DEFAULT false, pending_step jsonb, last_error text, info_requests integer NOT NULL DEFAULT 0, channel text NOT NULL DEFAULT 'email',
  chat_token_hash text UNIQUE, market text NOT NULL DEFAULT 'roehampton', created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE TABLE approvals (
  id text PRIMARY KEY, workflow_id text NOT NULL REFERENCES workflows(id), kind text NOT NULL, summary text NOT NULL, payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected')), decided_by text, decision_note text, created_at timestamptz NOT NULL, decided_at timestamptz
);
CREATE TABLE audit_log (id bigserial PRIMARY KEY, ts timestamptz NOT NULL, workflow_id text, actor text NOT NULL, action text NOT NULL, tool text, input jsonb, output jsonb, status text NOT NULL, duration_ms integer);
CREATE INDEX idx_audit_wf ON audit_log(workflow_id, id);

-- Jobs: claim with  UPDATE ... WHERE id = (SELECT id FROM jobs WHERE status='pending' AND run_at <= now() ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1)
CREATE TABLE jobs (
  id text PRIMARY KEY, kind text NOT NULL, run_at timestamptz NOT NULL, payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')), attempts integer NOT NULL DEFAULT 0, max_attempts integer NOT NULL DEFAULT 5,
  last_error text, dedupe_key text UNIQUE, workflow_id text, locked_at timestamptz, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX idx_jobs_due ON jobs(status, run_at);

CREATE TABLE users (
  id text PRIMARY KEY, email text NOT NULL UNIQUE, name text NOT NULL, role text NOT NULL CHECK (role IN ('admin','manager','negotiator','viewer')),
  password_hash text NOT NULL, active boolean NOT NULL DEFAULT true, negotiator_id text, failed_logins integer NOT NULL DEFAULT 0, locked_until timestamptz,
  created_at timestamptz NOT NULL, last_login_at timestamptz
);
CREATE TABLE sessions (id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL, ip text, user_agent text);
CREATE TABLE consents (id text PRIMARY KEY, contact_id text NOT NULL, purpose text NOT NULL, granted boolean NOT NULL, source text NOT NULL, wording_version text NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE llm_usage (id bigserial PRIMARY KEY, ts timestamptz NOT NULL, workflow_id text, agent text NOT NULL, model text NOT NULL, input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0, duration_ms integer, status text NOT NULL, error text);
CREATE TABLE integration_events (id bigserial PRIMARY KEY, ts timestamptz NOT NULL, provider text NOT NULL, operation text NOT NULL, status text NOT NULL, duration_ms integer, http_status integer, error text, ref text);
CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL, updated_by text);
