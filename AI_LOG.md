# AI Development & Decision Log (AI_LOG.md)
**Project**: SAFI SOW 037 - Templated AI Telephony using Telnyx  
**Developer**: Jayesh Dhamne  
**AI Assistants**: Antigravity (Gemini 3.8 Flash) on 30 Nov – 1 Dec; Claude (Opus 5.5, claude.ai) on 1–2 Dec  
**Dates**: 2026-11-30 to 2026-12-02  

---

## 1. Governance & Secret Handling (corrected 2 Dec)
* **Incident**: on 30 Nov the Telnyx API key (`KEY01A22…`) appeared in the Antigravity coding chat through pasted curl commands and terminal output, i.e. it WAS sent to a coding model. A GitHub token was also stored inside Antigravity's local files. Both were found in the 1 Dec review.
* **Action**: Telnyx key rotated on 2026-12-02; GitHub token revoked on 2026-12-02. The old values no longer work.
* **Rule since 2 Dec**: secrets live only in the server `.env` (mode 600) and in n8n credentials. Commands use `$TELNYX_API_KEY`, never the value. Chat messages to any AI tool are pasted without keys. The Owner chat blocks key-like text before any model call.
* No caller audio is recorded; History, NATS and S3 hold masked numbers and redacted text only.

---

## 2. Session Chronology

### Step 1: Requirements Analysis & Strategic Alignment
* **Input**: Transcript of planning discussion with SAFI Founder ("Sir") regarding Twilio vs. Telnyx, cloud office architecture, and single-tenant reputation isolation.
* **Result**: Confirmed customer-hosted AWS "Office in the Cloud" architecture over shared multi-tenant SaaS to eliminate phone number blacklisting risk.
* **Tool/Model**: Gemini 3.8 Flash (Antigravity).

### Step 2: Cloud Infrastructure Provisioning (AWS)
* **Goal**: Launch an isolated, cost-optimized virtual office.
* **Action**:
  - Launched EC2 instance (`t3.micro`, Ubuntu 24.04 LTS) in `us-east-1` (IP: `34.224.33.185`).
  - Allocated 2GB swapfile to prevent out-of-memory bottlenecks with Node.js and Docker.
  - Installed Node.js 20 LTS (pinned runtime) and Docker 29.1.3.

### Step 3: Workflow Automation Engine (n8n)
* **Goal**: Deploy customer-hosted workflow engine for webhooks and booking coordination.
* **Action**:
  - Deployed n8n via Docker container on port `5678`.
  - Configured `N8N_SECURE_COOKIE=false` for development ingress.
  - Imported appointment booking workflow with Idempotency-Key support.
  - Verified live production webhook: `POST /webhook/732b2305-c75e-4835-899b-73a091e4af16`.

### Step 4: Calnode Scheduling Engine Setup
* **Goal**: Deploy Calnode-compliant calendar availability and idempotent booking service.
* **Action**:
  - Implemented `calnode-service` on port `4000` with PM2.
  - Verified `GET /api/v1/availability` returning real consultation slots.
  - Verified `POST /api/v1/bookings` with `Idempotency-Key` header and deduplication.

### Step 5: Telnyx Telephony Integration & TeXML Routing
* **Goal**: Connect real PSTN phone number to Telnyx AI Assistant and TeXML routing.
* **Action**:
  - Built `safi-telephony-service` on port `3000` with PM2.
  - Discovered existing active US phone number: `+1 (320) 372-4031`.
  - Created TeXML Application `3104801469388293832` pointing to `http://34.224.33.185:3000/texml/inbound`.
  - Bound phone number `+13203724031` to the TeXML application.
  - Cleaned up legacy LiveKit connection and outbound profile to adhere to trial limits.

### Step 6: Native AI Assistant Creation & Multi-Instance Proof
* **Goal**: Satisfy R01 / A02 by creating two separate Assistant instances from Root Template.
* **Action**:
  - **Instance 1 (Active)**: `assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271` (`Apex-AI-Receptionist`), configured with `get_available_slots` and `book_appointment` webhook tools.
  - **Instance 2 (Inactive/Backup)**: `assistant-58e9db96-c795-4b41-9b1c-7da5c797872c` (`Apex-AI-Receptionist-Instance-2`).
  - Tuned speech speed (0.85/0.90 pace) and conversational instructions for calm, natural pacing.

### Step 7: Owner Onboarding & Configuration Chat UI (`assistant-ui` style)
* **Goal**: Satisfy R02 / A03 / A04 / A05 by providing a production-ready conversational UI for non-technical Owners to manage config, FAQs, transfer numbers, and outbound calls safely.
* **Action**:
  - Built `telephony/public/index.html` served directly from Express on port 3000.
  - Connected `POST /api/agent/chat` to Telnyx AI Inference (`https://api.telnyx.com/v2/ai/chat/completions`) defaulting to `google/gemini-3.7-flash` (with hot-swap dropdown / `PATCH /api/admin/llm-model` supporting `zai-org/GLM-5.3-Flash`, `openai/gpt-4o`, etc.).
  - Implemented strict tool-calling proposal/approval flow (`propose_config_change` → `POST /api/agent/approve`), config revision history (`revisions.json`), persistent onboarding state (`state.json`), protected Credential Vault (`POST /api/onboarding/credentials`), secret-leak blocking in chat, and live sync to Telnyx Voice Assistant (`PATCH /v2/ai/assistants/{id}`).

### Step 8: SAFI Stack Alignment (SOW 2 Reference), Security Hardening & Evidence
* **Goal**: Close all remaining gaps across SOW 037 Sections 4, 5.1, 5.6, and 7 using pinned platform digests carried forward from `tact-orch-001`.
* **Action**:
  - Added `windmill/docker-compose.safi.yml` (carrying pinned NATS `2.15.3-alpine`, Postgres 16, Windmill `1.875.0` digests), `windmill/qualify_office.js`, and `db/schema.sql` (Supabase PostgreSQL JSONB + RLS schema).
  - Added `registry/binding_resolver.js` implementing SOW 037 §5.1 Directed Bindings (`TargetGUID/JSONPointer <- SourceGUID/JSONPointer`) with cycle, conflict, missing-path, and secret rejection.
  - Added Ed25519 webhook signature + 300s replay timestamp verification, verified-event inbox deduplication, Logical Time History, local S3 evidence archiving (`evidence_s3/`), and lightweight NATS JetStream wire-protocol publishing to `telephony/index.js`.
  - Updated `calnode/server.js` to support both SOW 037 (`/api/v1/...`) and SOW 2 (`/v1/event-types/:slug/slots`, `/v1/bookings`) routes.
  - Added `tests/contract.test.js`, `acceptance/SAFI_DRILL.md`, `acceptance/generate_evidence.js`, root `package.json`, and 4 negative security acceptance checks to `tests/acceptance.test.js`.
  - Added live Cloud Supabase REST sync (`syncSupabaseCore`, `pushSupabaseHistory`, `pushSupabaseVerifiedWebhook`) + `POST /api/onboarding/supabase` and UI card in the Protected Vault tab.

### Step 9 (1 Dec, Claude): SOW 037 gap review — request / result / decision
* **Request**: review the repo, Antigravity chat and SOW 037 for anything remaining.
* **Result**: found the leaked Telnyx key and GitHub token; in-memory Calnode stub; custom HTML instead of assistant-ui; no ProxyAI; HTTP only; public n8n; no Registry GUIDs; Supabase optional; local folder instead of S3; no MCP; slots bypassing n8n; fictional transfer/outbound numbers; Windmill/Postgres never deployed.
* **Accepted**: all findings. **Rejected**: none.

### Step 10 (2 Dec, Claude): new AWS account and Day 1 stack
* **Request**: free option for the 1 GiB server; deployment files.
* **Result**: new AWS free-plan account, `m7i-flex.large` in `ap-southeast-2`, Elastic IP `16.178.36.74`; `docker-compose.yml` reusing the pinned SOW 2 services + LiteLLM; Caddy HTTPS via sslip.io; `gen-secrets.sh`, `pin-images.sh`; setup runbook.
* **Accepted**: all. **Changed by Developer**: none.

### Step 11 (2 Dec, Claude): build of the SAFI-supplied equivalents and missing features
* **Request**: build everything remaining today.
* **Result** (commits on branch `sow037-build`):
  - Telephony service rewritten into modules on Supabase Postgres: Registry (template hash, two instances, schema/binding/cross-Owner/duplicate rejection), Owner sign-in with session revocation, durable onboarding state machine with stale-revision and cross-Owner denial, config revisions with a Verification Agent, outbound consent/approval/opt-out/limits/one-at-a-time, signed-event inbox with authorized replay, History outbox to NATS JetStream and S3, suspend/resume with fresh verification, redacted conversation evidence, MCP adapter (Owner + Voice operations).
  - Owner app rebuilt on the official assistant-ui library; model calls only through LiteLLM.
  - n8n workflows for slots, booking (Idempotency-Key, 409 passthrough) and outbound; setup script; Windmill qualification job.
* **Checks actually run**: 38 integration tests against PostgreSQL 16 with stand-in providers (all pass); browser test of the Owner app (pass, no console errors); n8n workflows imported, published and exercised on n8n 2.49.9 (11 cases pass). NOT yet run: anything on the real server, real Telnyx, real Calnode/Windmill containers, real PSTN calls.
* **Accepted**: 2026-12-02 (merged `sow037-build` onto `main`). **Rejected**: none.

### Step 12 (3–4 Dec, Antigravity): Live EC2 deployment, number cutover & SOW A01–A18 runs
* **Request**: Complete server setup (Supabase Session Pooler, n8n, Windmill, Telnyx), resolve live call issues, and execute acceptance tests A01–A18.
* **Result**:
  - Configured `SUPABASE_DB_URL` Session Pooler, bootstrapped Registry, and updated Telnyx number to `+13632221757`.
  - Updated `revisions.js` (`{{telnyx_current_time_America/New_York}}`) and `office.js` (past-year slot clamp + empty `phone` passed to Calnode while keeping `contact_phone` in `booking_links`).
  - Verified live: `deploy:office` (`01a238bc-bff0-6949-0c54-1570fdf190c1`, `OFFICE READY`), `test:live` (7/7), `test:integration` (38/38), `test` (6/6), and live PSTN/UI/API runs A01–A18.
* **Accepted**: all. **Rejected**: none.

## 2026-12-05 — Verification, Webhook & Call Controls Finalized
- **Fixes**: Raised verification `maxTokens` to 1000 for GLM reasoning output; added Rule 7 (polite ending without hangup cut-off) and activated Revision #8; added Ed25519 verification & normalization for `application/x-www-form-urlencoded` TeXML status callbacks (`verified_event_inbox` + `conversation_evidence` S3/NATS archival verified live with HTTP 200).
- **Telnyx & Security**: `recording_enabled: false` (SOW A14), `user_idle_timeout_secs: 45`, `voicemail_detection: stop_assistant`, `time_limit_secs: 900`, `TEXML_SECRET` token guard on `/texml/inbound`, `39/39` integration tests pass.
