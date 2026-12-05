-- =============================================================================
-- SAFI SOW 037 — Supabase / PostgreSQL schema (idempotent: safe to run again)
-- Registry (offices, owners, templates, instances), onboarding checkpoints,
-- config revisions, outbound approvals/consents/opt-outs, verified-event inbox
-- and the append-only History outbox.
--
-- Apply with:  npm run db:migrate          (uses SUPABASE_DB_URL from .env)
--        or:   paste into Supabase SQL Editor and Run.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── Owners (people who control an Office) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS owners (
  owner_guid       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email            TEXT NOT NULL UNIQUE,
  display_name     TEXT,
  password_hash    TEXT NOT NULL,
  session_version  INTEGER NOT NULL DEFAULT 1,   -- bumped on sign-out: old tokens die
  revoked_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Offices (one customer-hosted Cloud Office) ──────────────────────────────
CREATE TABLE IF NOT EXISTS offices (
  office_guid  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_guid   UUID NOT NULL REFERENCES owners(owner_guid),
  name         TEXT NOT NULL,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,   -- source for directed bindings
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Registered immutable Templates ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS registered_templates (
  template_guid UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id   TEXT NOT NULL UNIQUE,
  version       TEXT NOT NULL,
  schema_json   JSONB NOT NULL,
  source_hash   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Agent Instances (one per provider Assistant) ────────────────────────────
CREATE TABLE IF NOT EXISTS agent_instances (
  instance_guid         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_guid         UUID NOT NULL REFERENCES registered_templates(template_guid),
  owner_guid            UUID NOT NULL,
  office_guid           UUID NOT NULL,
  parent_guid           UUID,
  provider_assistant_id TEXT NOT NULL,
  provider_texml_app_id TEXT,
  assigned_number       TEXT,
  status                TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED', 'INACTIVE')),
  config_revision       INTEGER NOT NULL DEFAULT 1,
  config_json           JSONB NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_instance_provider_assistant ON agent_instances (provider_assistant_id);

-- ─── Onboarding checkpoints (durable, resumable) ─────────────────────────────
CREATE TABLE IF NOT EXISTS onboarding_checkpoints (
  instance_guid   UUID PRIMARY KEY REFERENCES agent_instances(instance_guid),
  owner_guid      UUID NOT NULL,
  stage           TEXT NOT NULL CHECK (stage IN (
    'NOT_STARTED', 'IN_PROGRESS', 'AWAITING_OWNER',
    'AWAITING_PROVIDER', 'AWAITING_VERIFICATION', 'READY', 'ACTIVE', 'SUSPENDED'
  )),
  revision        INTEGER NOT NULL DEFAULT 1,            -- optimistic lock: stale writes refused
  completed_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  pending_step    TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Config revisions (candidate -> verified -> active) ──────────────────────
CREATE TABLE IF NOT EXISTS config_revisions (
  instance_guid UUID NOT NULL REFERENCES agent_instances(instance_guid),
  revision      INTEGER NOT NULL,
  config_json   JSONB NOT NULL,
  summary       TEXT NOT NULL,
  author_guid   UUID,
  status        TEXT NOT NULL CHECK (status IN ('CANDIDATE','VERIFIED','FAILED','ACTIVE','SUPERSEDED','REJECTED')),
  verification  JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_guid, revision)
);

-- ─── Outbound: consents, approvals, opt-outs ─────────────────────────────────
CREATE TABLE IF NOT EXISTS consents (
  consent_guid  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_guid UUID NOT NULL REFERENCES agent_instances(instance_guid),
  phone         TEXT NOT NULL,
  purpose       TEXT NOT NULL,
  evidence      TEXT NOT NULL,          -- how consent was obtained (e.g. "verbal on 2 Dec call")
  recorded_by   UUID NOT NULL,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS outbound_approvals (
  approval_guid    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_guid    UUID NOT NULL REFERENCES agent_instances(instance_guid),
  owner_guid       UUID NOT NULL,
  to_number        TEXT NOT NULL,
  purpose          TEXT NOT NULL,
  consent_guid     UUID REFERENCES consents(consent_guid),
  status           TEXT NOT NULL CHECK (status IN ('PROPOSED','APPROVED','DIALING','USED','REVOKED','DENIED','FAILED')),
  expires_at       TIMESTAMPTZ NOT NULL,
  denial_reason    TEXT,
  provider_call_id TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS opt_outs (
  instance_guid UUID NOT NULL REFERENCES agent_instances(instance_guid),
  phone         TEXT NOT NULL,
  source        TEXT NOT NULL,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_guid, phone)
);

-- ─── Verified-event inbox (replay + duplicate prevention) ────────────────────
CREATE TABLE IF NOT EXISTS verified_event_inbox (
  office_guid        UUID NOT NULL,
  provider_account   TEXT NOT NULL,
  provider_event_id  TEXT NOT NULL,
  event_type         TEXT NOT NULL,
  signature_verified BOOLEAN NOT NULL DEFAULT false,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (office_guid, provider_account, provider_event_id)
);

-- ─── History outbox (append-only; Logical Time = logical_seq) ────────────────
CREATE TABLE IF NOT EXISTS history_outbox (
  logical_seq       BIGSERIAL PRIMARY KEY,
  event_guid        UUID NOT NULL DEFAULT gen_random_uuid(),
  instance_guid     UUID REFERENCES agent_instances(instance_guid),
  event_type        TEXT NOT NULL,
  minimized_payload JSONB NOT NULL,
  nats_published    BOOLEAN NOT NULL DEFAULT false,
  s3_archived       BOOLEAN NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE history_outbox ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE history_outbox ADD COLUMN IF NOT EXISTS actor_guid UUID;
ALTER TABLE history_outbox ADD COLUMN IF NOT EXISTS s3_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_history_idempotency ON history_outbox (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_history_undelivered ON history_outbox (logical_seq) WHERE NOT (nats_published AND s3_archived);

-- ─── Bookings linked to History (A07) ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS booking_links (
  booking_id      TEXT PRIMARY KEY,               -- Calnode booking id
  instance_guid   UUID NOT NULL REFERENCES agent_instances(instance_guid),
  start_at        TIMESTAMPTZ NOT NULL,
  contact_name    TEXT NOT NULL,
  contact_phone   TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  history_seq     BIGINT REFERENCES history_outbox(logical_seq),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Guards: History append-only, Templates immutable ────────────────────────
CREATE OR REPLACE FUNCTION history_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'history is append-only'; END IF;
  IF NEW.logical_seq <> OLD.logical_seq OR NEW.event_guid <> OLD.event_guid
     OR NEW.event_type <> OLD.event_type OR NEW.minimized_payload <> OLD.minimized_payload
     OR NEW.created_at <> OLD.created_at OR NEW.instance_guid IS DISTINCT FROM OLD.instance_guid
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.actor_guid IS DISTINCT FROM OLD.actor_guid THEN
    RAISE EXCEPTION 'history rows are immutable (only delivery flags may change)';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS history_guard ON history_outbox;
CREATE TRIGGER history_guard BEFORE UPDATE OR DELETE ON history_outbox
  FOR EACH ROW EXECUTE FUNCTION history_append_only();

CREATE OR REPLACE FUNCTION template_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'registered templates are immutable'; END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS template_guard ON registered_templates;
CREATE TRIGGER template_guard BEFORE UPDATE OR DELETE ON registered_templates
  FOR EACH ROW EXECUTE FUNCTION template_immutable();

CREATE OR REPLACE FUNCTION forbid_truncate() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only / immutable (truncate forbidden)', TG_TABLE_NAME; END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS history_truncate_guard ON history_outbox;
CREATE TRIGGER history_truncate_guard BEFORE TRUNCATE ON history_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_truncate();

DROP TRIGGER IF EXISTS template_truncate_guard ON registered_templates;
CREATE TRIGGER template_truncate_guard BEFORE TRUNCATE ON registered_templates
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_truncate();

-- ─── Row-level security: nobody but the server's database role gets in ───────
ALTER TABLE owners                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE offices                ENABLE ROW LEVEL SECURITY;
ALTER TABLE registered_templates   ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_instances        ENABLE ROW LEVEL SECURITY;
ALTER TABLE onboarding_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE config_revisions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE consents               ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbound_approvals     ENABLE ROW LEVEL SECURITY;
ALTER TABLE opt_outs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE verified_event_inbox   ENABLE ROW LEVEL SECURITY;
ALTER TABLE history_outbox         ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_links          ENABLE ROW LEVEL SECURITY;
