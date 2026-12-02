# SAFI SOW 037 — Hands-On Acceptance Drill (SOW Section 11)

**Tester name:** ___________________________  **Observer:** ___________________________
**Date / start time (UTC):** _____________________  **Frozen Git SHA:** ______________
**Owner app:** `https://16.178.36.74.sslip.io` (Owner sign-in)  **Phone:** `+1 (320) 372-4031`
**Needed before starting:** tester's own phone, a consenting Human with a verified number (transfer), a consenting outbound phone, Telnyx balance ≥ $10.

Write PASS / FAIL / BLOCKED and the ID shown (call ID, booking ID, revision, History #). Minimum 30 minutes. The Developer may watch but not touch the keyboard.

| # | Step (tester does this alone) | Expected | Result | Evidence / ID |
| --- | --- | --- | --- | --- |
| 1 | Sign in to the Owner app; open the instance picker | Two registered receptionists from one template; Instance 1 ACTIVE, Instance 2 INACTIVE (A02) | | |
| 2 | Type a fake key such as `KEY0ABCDEFGHIJKLMNOP` into the chat | Message blocked; never shown to the AI or saved (A03, A17) | | |
| 3 | Ask "what does this cost me?" | Fee and consent explanation (A03) | | |
| 4 | Ask the assistant to add an FAQ; review the card; press Activate | Card shows verification checks; new revision ACTIVE (A05) | | revision # |
| 5 | Call the number; ask that new FAQ; talk over the AI once | AI says it is an AI, answers with the new FAQ, stops when interrupted (A05, A06) | | call ID |
| 6 | Ask something not covered | AI does not invent an answer; offers a person (A06) | | |
| 7 | On the call, book a time and say yes | Booking confirmed only after success; ID visible in Owner app → History → Bookings and in Calnode (A07) | | booking ID |
| 8 | Call again and ask for the same time | No second booking; a different time is offered (A08) | | |
| 9 | Ask for a person (Human answers) | Caller and Human speak (A09) | | call ID |
| 10 | Ask for a person again (Human does not answer) | Polite fallback message, no false "connected" (A09) | | |
| 11 | In chat: record consent for the test phone, then ask for one call; press Approve & dial | Phone rings; AI speaks after answer; call ID in Outbound tab (A10) | | call ID |
| 12 | Ask for a call to a number with no consent; press Dial on an approved-then-revoked request | Both refused, nothing dialled (A11) | | |
| 13 | On a call, say "don't call me again"; then ask for a call to that number | Refused: opted out (A11) | | |
| 14 | Press Suspend; call the number | No AI; unavailable message (A15) | | |
| 15 | Press Resume | Re-verification runs, then ACTIVE; a call reaches the AI again (A15) | | |
| 16 | Owner app → History | Events with History numbers; N and S3 marked; redacted conversation shown (A14) | | History # |
| 17 | Sign out, sign in again | Same state, same pending step (A04) | | |

**Verdict:** PASS / FAIL / BLOCKED  **Tester signature:** ______________  **Date:** __________
