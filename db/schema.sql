-- =============================================================================
-- SAFI SOW 037 — Supabase / PostgreSQL Schema
-- Durable checkpoints, Immutable Templates, Instances, Verified-Event Inbox & History
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Registered Immutable Templates
CREATE TABLE IF NOT EXISTS registered_templates (
  template_guid UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  schema_json JSONB NOT NULL,
  source_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Agent Instances (Isolated per Owner / Office)
CREATE TABLE IF NOT EXISTS agent_instances (
  instance_guid UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_guid UUID NOT NULL REFERENCES registered_templates(template_guid),
  owner_guid UUID NOT NULL,
  office_guid UUID NOT NULL,
  parent_guid UUID,
  provider_assistant_id TEXT NOT NULL,
  provider_texml_app_id TEXT,
  assigned_number TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED', 'INACTIVE')),
  config_revision INTEGER NOT NULL DEFAULT 1,
  config_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Persistent Onboarding Checkpoints
CREATE TABLE IF NOT EXISTS onboarding_checkpoints (
  instance_guid UUID PRIMARY KEY REFERENCES agent_instances(instance_guid),
  owner_guid UUID NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN (
    'NOT_STARTED', 'IN_PROGRESS', 'AWAITING_OWNER',
    'AWAITING_PROVIDER', 'AWAITING_VERIFICATION', 'READY', 'ACTIVE', 'SUSPENDED'
  )),
  revision INTEGER NOT NULL DEFAULT 1,
  completed_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  pending_step TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Verified-Event Inbox (Replay & Duplicate Prevention)
CREATE TABLE IF NOT EXISTS verified_event_inbox (
  office_guid UUID NOT NULL,
  provider_account TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  signature_verified BOOLEAN NOT NULL DEFAULT false,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (office_guid, provider_account, provider_event_id)
);

-- 5. Transactional History Outbox (NATS JetStream + S3 Evidence)
CREATE TABLE IF NOT EXISTS history_outbox (
  logical_seq BIGSERIAL PRIMARY KEY,
  event_guid UUID NOT NULL DEFAULT gen_random_uuid(),
  instance_guid UUID REFERENCES agent_instances(instance_guid),
  event_type TEXT NOT NULL,
  minimized_payload JSONB NOT NULL,
  nats_published BOOLEAN NOT NULL DEFAULT false,
  s3_archived BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enable Row-Level Security (Owner Isolation)
ALTER TABLE agent_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE onboarding_checkpoints ENABLE ROW LEVEL SECURITY;
