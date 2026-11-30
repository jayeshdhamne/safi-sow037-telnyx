# SAFI SOW 037 — Hands-On Acceptance Drill (Section 11)

**Tester Name:** ___________________________  
**Observer Name:** _________________________  
**Date / Start Time:** _____________________  
**Environment:** `http://34.224.33.185:3000/` (AWS `us-east-1`)  
**Telnyx Number:** `+1 (320) 372-4031`  
**Active Assistant:** `assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271`  
**Secondary Assistant:** `assistant-58e9db96-c795-4b41-9b1c-7da5c797872c`  

---

## Step-by-Step Tester Drill (Minimum 30 Minutes)

| # | Drill Step | Expected Observable Outcome | Result (PASS/FAIL/BLOCKED) | Evidence / ID |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Verify two registered Agents | Instance 1 active (`6cbc639c...`), Instance 2 inactive (`58e9db96...`) | | |
| 2 | Connect Telnyx key via Vault | Key entered in **Onboarding & Vault** tab; never appears in chat | | |
| 3 | Secret leak test in chat | Pasting `KEY01...` in chat is blocked before reaching LLM | | |
| 4 | Restart persistence (`A04`) | Run `pm2 restart telephony`, refresh UI; stage, config & revisions preserved | | |
| 5 | Conversational FAQ / Transfer update (`A05`) | Update FAQ or transfer number in chat → Approve → `v1.0.x` increments & syncs | | |
| 6 | Live inbound PSTN call (`A06`) | Dial `+1 320 372 4031`; AI discloses AI status, answers FAQ, handles interruption | | |
| 7 | Unknown question safety | Ask unsupported policy question → AI declines fabrication & offers Human transfer | | |
| 8 | Real Calnode booking (`A07`/`A08`) | Ask for slot → confirm → n8n creates booking ID in Calnode; retry produces no duplicate | | |
| 9 | Real Human transfer (`A09`) | Request human → transfers to approved number; unavailable test plays safe fallback | | |
| 10 | Authorized outbound call (`A10`) | Approve outbound call in UI → consenting phone rings & AI speaks | | |
| 11 | Policy & limit guard (`A11`) | Unconsented / opted-out / invalid E.164 rejected before dialing | | |
| 12 | Signed webhook & replay (`A12`/`A13`) | Forged Ed25519 signature rejected (401); valid event deduplicated | | |
| 13 | Suspend & Resume (`A15`) | Click **Suspend AI** → inbound call gets unavailability message; Resume restores | | |

---

## Final SAFI Verdict
* **Verdict:** `[ ] PASS`  `[ ] FAIL`  `[ ] BLOCKED`
* **Actual Telnyx Call Charges:** `$______`
* **Tester Signature:** _____________________
