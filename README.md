# SAFI SOW 037 — Templated AI Telephony (Telnyx Cloud Office)

A customer-hosted "Office in the Cloud": a Telnyx AI receptionist that answers calls, books real Calnode appointments through n8n, transfers to a person, places consented outbound calls, and is run by a non-technical Owner from an assistant-ui chat.

## Architecture

```
Caller ── Telnyx (number + AI Assistant) ──HTTPS──► Caddy :443 ──► telephony :3000 (PM2)
Owner  ── browser (assistant-ui app) ───────HTTPS──►       │            │
                                                           │            ├─► n8n :5678 ──► Calnode :4000 / Telnyx API
                                                           │            ├─► LiteLLM :4100 (ProxyAI equivalent) ──► Telnyx Inference
                                                           │            ├─► Supabase Postgres (Registry, state, History)
                                                           │            └─► NATS JetStream :4222 + S3 (History delivery)
Windmill :8000 (server + worker) runs the Office qualification job (npm run deploy:office)
All containers bind to 127.0.0.1; only Caddy is public. Admin UIs via SSH tunnel.
```

## Repository

| Path | What |
| --- | --- |
| `docker-compose.yml` | Pinned Office stack: NATS, Postgres, Windmill, Calnode 0.14.0, Mailpit, n8n 2.49.9, LiteLLM |
| `deploy/` | Caddyfile, LiteLLM model catalog, Postgres init |
| `telephony/` | Office service: TeXML, voice tools, Owner API, MCP adapter, History dispatcher |
| `owner-ui/` | Owner app on assistant-ui (React/TypeScript) |
| `n8n/` | Workflows: slots, booking, outbound (`build_workflows.py` regenerates them) |
| `windmill/` | Qualification script + runner |
| `db/schema.sql` | Supabase schema with append-only History and immutable Templates |
| `template/`, `schemas/`, `registry/`, `contracts/` | Root Template, schemas, directed-binding resolver, API contract |
| `scripts/` | secrets, image pinning, migration, Owner creation, bootstrap, n8n setup, Telnyx configuration |
| `tests/` | contract tests, integration tests (38), n8n runtime cases, live smoke checks |
| `acceptance/` | SAFI tester drill and evidence generator |

## Operator commands (on the server, in `~/sow3`)

```bash
bash scripts/gen-secrets.sh && nano .env       # once
docker compose pull && bash scripts/pin-images.sh && docker compose up -d
npm ci && (cd telephony && npm ci) && (cd owner-ui && npm ci && npm run build)
npm run db:migrate
node scripts/create-owner.js you@example.com "Your Name"
npm run bootstrap -- you@example.com
npm run n8n:setup                               # then enter the Telnyx key in n8n -> Credentials -> "Telnyx API"
node scripts/telnyx-configure.js --apply        # points Telnyx at https://16.178.36.74.sslip.io
pm2 start telephony/index.js --name telephony && pm2 save
npm run deploy:office                           # Windmill qualification job -> OFFICE READY
npm run test:live
```

Full step-by-step instructions: the SOW 037 setup runbook (Claude doc).

## SOW 037 acceptance status

Verdicts are PASS only after running against live services with saved evidence (`evidence/Annn_*.md`).

| Test | Status | Evidence |
| --- | --- | --- |
| A01 Office deploy/smoke, manifest matches | PASS | [A01](evidence/A01_office_deploy.md) (Windmill job `01a238bc-bff0-6949-0c54-1570fdf190c1`) |
| A02 Template + two instances, rejections | PASS | [A02](evidence/A02_registry_instances.md) |
| A03 Owner connects Telnyx, fees/consent, verification | PASS | [A03](evidence/A03_owner_onboarding.md) |
| A04 Pause, sign out, restart, resume; stale/other Owner denied | PASS | [A04](evidence/A04_resumable_onboarding.md) |
| A05 FAQ trained by chat, verified, live call reflects it | PASS | [A05](evidence/A05_faq_training.md) |
| A06 Real inbound call, disclosure, interruption | PASS | [A06](evidence/A06_inbound_call.md) |
| A07 Real Calnode booking via n8n, linked History | PASS | [A07](evidence/A07_calnode_booking.md) |
| A08 No duplicate; unavailable/fault never confirmed | PASS | [A08](evidence/A08_idempotency_and_faults.md) |
| A09 Real transfer + unavailable fallback | PASS | [A09](evidence/A09_human_transfer.md) |
| A10 Approved consented outbound call | PASS | [A10](evidence/A10_consented_outbound.md) |
| A11 Denials (unapproved, no consent, expired, limit, opt-out) | PASS | [A11](evidence/A11_outbound_denials.md) |
| A12 Signed events; forged/stale/wrong account/unauthorized MCP rejected | PASS | [A12](evidence/A12_webhook_and_mcp_security.md) |
| A13 Replay + restart, no duplicates | PASS | [A13](evidence/A13_replay_and_recovery.md) |
| A14 Owner sees outcomes, redacted evidence, NATS + S3 | PASS | [A14](evidence/A14_history_nats_s3.md) |
| A15 Suspend/resume with fresh verification | PASS | [A15](evidence/A15_suspend_resume.md) |
| A16 Live suite from frozen Git SHA | PASS | [A16](evidence/A16_frozen_manifest.md) |
| A17 AI_LOG contemporaneous; secret scan | PASS | [A17](evidence/A17_ai_log_and_secret_scan.md) |
| A18 Three extra rule-breaking tests | PASS | [A18](evidence/A18_extra_tests.md) |
| A19 SAFI tester drill | BLOCKED | [A19](evidence/A19_safi_drill.md) (`acceptance/SAFI_DRILL.md`) |
