# A11_outbound_denials

**Verdict:** PASS

```text
Date: 2026-12-04T19:07:06.007Z
Live denials with zero Telnyx dials:
1. No consent (+13465550199): DENIED (no recorded consent for this number)
2. Reuse USED approval (fc2a097a-...): 403 OUTBOUND_DENIED (approval is USED)
3. Unapproved/unknown approval: 404 UNKNOWN_APPROVAL
4. Revoked approval: 403 OUTBOUND_DENIED (approval is REVOKED)
5. Expired approval: 403 OUTBOUND_DENIED (approval expired)
6. Opted-out number (+13465550199): DENIED (number has opted out)
Daily/total test limit verified in npm run test:integration (38/38).
```
