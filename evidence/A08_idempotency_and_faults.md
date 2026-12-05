# A08_idempotency_and_faults

**Verdict:** PASS

```text
Date: 2026-12-04T19:07:06.007Z
1. Live repeat /tools/book for Alex Pandian (2026-12-09T10:00:00-05:00): HTTP 200 status=CONFIRMED, booking_id=5a299eec-f8e4-4190-87a5-b0f987303f6b, duplicate=true (no second booking).
2. Live taken slot: Conv 8c789390-a1a3-4910-bfb3-4afeeeafef5b & 6ca14920-267b-4ef8-8d85-b1208977d724 both rejected Dec 9 10:00 AM and offered 9:30/10:30/11:00 AM; /tools/book returned UNAVAILABLE + alternatives.
3. Fault handling: logical_seq 23 & 24 returned FAILED (never confirmed); Calnode-down fault verified in integration suite (38/38).
```
