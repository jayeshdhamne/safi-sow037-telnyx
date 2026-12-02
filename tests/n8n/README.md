# n8n workflow runtime check (n8n 2.49.9)

Verified on 2 Dec 2026 against a disposable n8n 2.49.9 (Node 24, Postgres), never the production instance.

1. Start the stand-ins: `node tests/n8n/fakes.js` (Calnode on :47100 with the v0.14.0 booking rules, Telnyx on :47101).
2. Copy `n8n/safi_*.json` to a temp folder, replacing `http://calnode:3000` -> `http://127.0.0.1:47100` and `https://api.telnyx.com` -> `http://127.0.0.1:47101`; point `SAFI_N8N_DIR` at it.
3. `node scripts/n8n-setup.js --local` (imports credentials + workflows, publishes them).
4. Put a test Telnyx key in the "Telnyx API" credential (the fake expects `Bearer KEY_TEST_TELNYX`), start n8n, run `bash tests/n8n/webhook-cases.sh`.

Observed results (all as expected): missing/wrong secret 403; slots 200; bad dates 400; booking 201;
same Idempotency-Key 200 `replayed:true` same id; other key same slot 409; no key 400 (Calnode not called);
outbound 200 with provider_call_id; bad number / no approval 400 (Telnyx not called); re-running the setup
kept the Owner's Telnyx credential.
