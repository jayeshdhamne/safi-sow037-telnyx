# A13_replay_and_recovery

**Verdict:** PASS

```text
Date: 2026-12-04T19:07:06.007Z
- Live idempotent booking replay returned duplicate=true with zero second booking or History row.
- Authorized signed-event replay through verified_event_inbox + restart deduplication verified in npm run test:integration (38/38).
```
