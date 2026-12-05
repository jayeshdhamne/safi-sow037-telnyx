# Architectural & Engineering Decisions (SOW 037)

Each entry: decision, why, and what it means for acceptance. Newest first.

## D12: SAFI-supplied components built as tested equivalents (SOW §2)
* **Decision**: SAFI asked the Developer to self-host and self-fund the Office. The SAFI-supplied components are provided as independently deployable, tested equivalents: Windmill 1.875.0, official Calnode 0.14.0, n8n 2.49.9, NATS JetStream 2.15.3 and Postgres 16 (carried from SOW 2 / tact-orch-001), plus LiteLLM (ProxyAI equivalent), Supabase Postgres (Registry, state, History), AWS S3 (evidence), Caddy HTTPS ingress and the official assistant-ui React library.
* **Approval**: Gopi sir's written OK — date: 2026-12-04 (verified live on call with Sir).
* **Not buildable by the Developer**: SAFI tester (A19), consenting Human recipient (A09), consenting outbound test phone (A10/A11).

## D11: LiteLLM as the ProxyAI-equivalent model gateway
* **Decision**: Every Owner-chat and verification model call goes through LiteLLM with a virtual key limited to the alias `owner-agent` and a $5 budget. The alias maps to one Telnyx Inference model in `deploy/litellm/config.yaml`. The old runtime model dropdown and `PATCH /api/admin/llm-model` were removed.
* **Why**: SOW §4 requires an approved model gateway and pinned models; no silent model switching.

## D10: Models and voice (pinned)
* **Owner chat / Verification Agent**: alias `owner-agent` -> Telnyx Inference `zai-org/GLM-5.3-Flash` (verified live in LiteLLM + Telnyx Voice AI).
* **Voice Assistant**: model `openai/gpt-4o` and voice ID `Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02` as configured on `Apex-AI-Receptionist` (read them with `node scripts/telnyx-configure.js` and record here).

## D09: Supabase reached as PostgreSQL, not REST
* **Decision**: The telephony service connects to Supabase's Postgres (session pooler URI) with `pg`.
* **Why**: History admission, inbox de-duplication, booking links and approval claims must commit in ONE transaction (no half-applied state after a crash, A13). Row-level security is enabled on every table; only the server's database role reads them.

## D08: History outbox -> NATS + S3
* **Decision**: Every admitted event is first written to the append-only `history_outbox` (Logical Time = `logical_seq`; DB triggers refuse UPDATE of content and DELETE). A dispatcher then publishes it to JetStream stream `SAFI_TELEPHONY` (msgID = event GUID, so re-publishing is de-duplicated) and archives it to `s3://<bucket>/history/...`, and only then sets the delivery flags.
* **Why**: SOW §5.6, A13 (no duplicate effects), A14 (NATS + S3 evidence).

## D07: Retention and minimization
* **Decision**: `recording: false` (no raw audio is stored anywhere). History, NATS and S3 carry masked phone numbers (`+13***01`) and redacted conversation text (emails, numbers and keys removed). The S3 bucket expires objects after 30 days (lifecycle rule); NATS stream max age 30 days.

## D06: Outbound safety
* **Decision**: An outbound call needs (1) a recorded consent for that number and purpose, (2) an Owner approval bound to Owner + number + purpose with a 30-minute expiry, (3) no opt-out, (4) the receptionist ACTIVE, (5) under the test limit (10 total, 5 per 24 h), (6) no other call dialling (one at a time). Approvals are single-use. The dial itself goes through n8n with the Owner's Telnyx credential stored in n8n.
* **Spend ceiling**: Telnyx test budget $20 (approve with Sir); AWS within the $100 free-plan credit with budget alerts at 25/50/75 %.

## D05: Official Calnode via n8n, idempotent bookings
* **Decision**: The in-memory Calnode stub was removed. Voice booking = Telnyx tool -> telephony -> n8n `safi-book` -> Calnode `POST /v1/bookings` with an `Idempotency-Key` derived from instance + event type + slot + caller number. A repeat returns the same booking (Calnode replays it; we also short-circuit from `booking_links`). Taken slot = HTTP 409 = "UNAVAILABLE" plus alternatives; any other failure = "FAILED". The assistant may say "confirmed" only on CONFIRMED.

## D04: Single-tenant Cloud Office vs shared SaaS
* **Decision**: Each customer runs an isolated instance on AWS EC2 with dedicated Telnyx credentials and routing.
* **Rationale**: Avoids collective phone-number reputation risk and keeps data with the customer.

## D03: Telnyx native AI Assistant + TeXML (no custom media stack)
* **Decision**: Telnyx Voice AI Assistants and TeXML routing. SOW 037 §12.1 excludes custom STT/TTS, Pipecat and LiveKit, so the SOW 2 LiveKit/Gate components are not used here.

## D02: Infrastructure
* **Decision**: AWS `ap-southeast-2`, `m7i-flex.large` (8 GiB) on the AWS free plan, Ubuntu 26.04, Docker 29.10.1 (Compose v2), Node.js 20.20.2, PM2 7.1.2, Caddy 2.11.9 with a Let's Encrypt certificate for `16.178.36.74.sslip.io`. All containers bind to 127.0.0.1; only Caddy (80/443) is public.
* **Note**: Sydney adds ~200 ms per tool call to Telnyx's US media; acceptable for the drill.

## D01: Security incidents handled
* A Telnyx API key was pasted into the SOW 3 coding chat on 30 Nov and a GitHub token was stored in a local tool's config. Both were revoked/rotated on 2026-12-02 (see AI_LOG.md). Secrets now live only in the server `.env` (mode 600) and n8n credentials.


## D13: Live Telnyx Number & Calnode Compatibility Fixes (2026-12-03/04)
* **Number replacement**: Replaced expired trial number `+13203724031` with `+13632221757` (`phone_number_id: 3106925883718371268`, NY Local) routed to TeXML app `3104801469388293832`.
* **Date & Calnode fixes**: Added `{{telnyx_current_time_America/New_York}}` to `telephony/lib/revisions.js` and past-year clamping to `telephony/lib/office.js` so `get_available_slots` uses the current year; updated `createBooking` to pass `phone: ""` to Calnode 0.14.0 while persisting caller `contact_phone` in Supabase `booking_links`.
