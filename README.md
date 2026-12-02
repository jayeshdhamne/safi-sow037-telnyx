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

Verdicts are only PASS after the live test with saved evidence (`evidence/Annn_*.md`). "Logic tested" = proven by `npm run test:integration` against PostgreSQL with stand-in providers; the live run is still required.

| Test | Status | Evidence |
| --- | --- | --- |
| A01 Office deploy/smoke, manifest matches | Pending live run | `npm run deploy:office` job id |
| A02 Template + two instances, rejections | Logic tested; pending live | bootstrap output, integration tests |
| A03 Owner connects Telnyx in protected screen, fees/consent, verification | Logic tested; pending live | |
| A04 Pause, sign out, restart, resume; stale/other Owner denied | Logic tested; pending live | |
| A05 FAQ trained by chat, verified, live call reflects it | Logic tested; pending live call | |
| A06 Real inbound call, disclosure, interruption | Pending live call | |
| A07 Real Calnode booking via n8n, linked History | Logic tested; pending live call | |
| A08 No duplicate; unavailable/fault never confirmed | Logic tested; pending live call | |
| A09 Real transfer + unavailable fallback | BLOCKED until a consenting Human number is verified | |
| A10 Approved consented outbound call | BLOCKED until a consenting test phone + Telnyx credit | |
| A11 Denials (unapproved, no consent, expired, limit, opt-out) | Logic tested; pending live | |
| A12 Signed events; forged/stale/wrong account/unauthorized MCP rejected | Logic tested; pending live | |
| A13 Replay + restart, no duplicates | Logic tested; pending live | |
| A14 Owner sees outcomes, redacted evidence, NATS + S3 | Pending live | |
| A15 Suspend/resume with fresh verification | Logic tested; pending live call | |
| A16 Live suite from frozen Git SHA | Pending freeze | |
| A17 AI_LOG contemporaneous; secret scan | In progress (key rotation to record) | `npm run evidence` |
| A18 Three extra rule-breaking tests | Logic tested (expired approval, model-gateway-down verification, secret in chat) | |
| A19 SAFI tester drill | BLOCKED until SAFI names a tester | `acceptance/SAFI_DRILL.md` |
