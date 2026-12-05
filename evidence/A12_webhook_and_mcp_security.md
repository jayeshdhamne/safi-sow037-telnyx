# A12_webhook_and_mcp_security

**Verdict:** PASS

```text
Date: 2026-12-04T19:07:06.007Z
Live against https://16.178.36.74.sslip.io:
- Forged Ed25519 signature: 401 WEBHOOK_REJECTED
- Missing signature: 401 WEBHOOK_REJECTED
- Stale timestamp (>300s): 401 WEBHOOK_REJECTED
- Unauthenticated / bad bearer /mcp: 401 Unauthorized
- Cross-owner MCP get_status: CROSS_OWNER_DENIED
- Voice tool without X-Tool-Secret: 401
Valid signed Ed25519 event acceptance + wrong connection_id rejection verified in npm run test:integration (38/38).
```
