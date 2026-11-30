# SAFI SOW 037: Templated AI Telephony using Telnyx

A production-grade, single-tenant AI Receptionist built on **AWS EC2**, **Telnyx Voice AI**, **n8n**, and **Calnode**.

---

## 1. Live Deployment Details

| Component | Target / Value |
| :--- | :--- |
| **AWS Region / Machine** | `us-east-1` (N. Virginia), `t3.micro` (Ubuntu 24.04 LTS) |
| **Server Public IP** | `34.224.33.185` |
| **Active Telnyx Phone Number** | **`+1 (320) 372-4031`** |
| **TeXML Application ID** | `3104801469388293832` |
| **TeXML Inbound URL** | `http://34.224.33.185:3000/texml/inbound` |
| **AI Assistant Instance 1 (Active)** | `assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271` |
| **AI Assistant Instance 2 (Inactive)** | `assistant-58e9db96-c795-4b41-9b1c-7da5c797872c` |
| **n8n Webhook Dashboard** | `http://34.224.33.185:5678/` |
| **Calnode Scheduling API** | `http://172.17.0.1:4000/api/v1/availability` |

---

## 2. Architecture Overview

```
                      [ Caller on Phone / Browser ]
                                   │
                                   ▼ Dials +1 (320) 372-4031
                      ┌─────────────────────────┐
                      │    Telnyx Voice AI      │
                      │  (Native AI Assistant)  │
                      └────────────┬────────────┘
                                   │
                  ┌────────────────┴────────────────┐
                  │ TeXML Inbound                   │ Tool Calls
                  ▼                                 ▼
       ┌──────────────────────┐          ┌──────────────────────┐
       │   Telephony Engine   │          │   n8n Automation     │
       │   (Port 3000, PM2)   │          │   (Port 5678, Docker)│
       └──────────┬───────────┘          └──────────┬───────────┘
                  │                                 │
                  └────────────────┬────────────────┘
                                   │
                                   ▼
                       ┌──────────────────────┐
                       │    Calnode Service   │
                       │   (Port 4000, PM2)   │
                       │  - Availability Slots│
                       │  - Idempotent Booking│
                       └──────────────────────┘
```

---

## 3. How to Test the Live System

### A. Phone Call Test (Inbound)
Dial **`+1 (320) 372-4031`** from any phone:
1. The AI answers with disclosure: *"Hello, thank you for calling Apex Consulting. I am an AI receptionist. How can I help you today?"*
2. Ask: *"What are your opening hours?"* $\rightarrow$ AI answers: *"Monday to Friday, 9:00 AM to 5:00 PM EST."*
3. Ask: *"I'd like to book an appointment for tomorrow."* $\rightarrow$ AI queries Calnode and reads out available slots (10:00 AM, 2:00 PM, 4:00 PM).
4. Say: *"Book 2:00 PM for Jayesh."* $\rightarrow$ AI triggers n8n, books on Calnode, and confirms your booking ID!

### B. Automated Endpoint Verification

1. **Verify Inbound TeXML**:
   ```bash
   curl http://34.224.33.185:3000/texml/inbound
   ```
   *Expected*: Returns XML connecting caller to `assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271`.

2. **Verify Calendar Slots**:
   ```bash
   curl http://34.224.33.185:3000/tools/slots
   ```
   *Expected*: Returns JSON with available slots from Calnode.

3. **Verify Booking via n8n (with Idempotency)**:
   ```bash
   curl -X POST http://34.224.33.185:5678/webhook/732b2305-c75e-4835-899b-73a091e4af16 \
     -H "Content-Type: application/json" \
     -d '{"name": "Alice Smith", "phone": "+15551234567", "slot_start": "2026-12-01T14:00:00Z"}'
   ```
   *Expected*: Returns `{"status":"CONFIRMED", "id":"cal_..."}`.

---

## 4. Acceptance Criteria Checklist (SOW 037)

- [x] **R01 / A01 / A02**: Root Template in standard JSON Schema, live cloud machine, and two separate registered Telnyx Assistant instances (`assistant-6cbc639c...` and `assistant-58e9db...`).
- [x] **R03 / A06**: Live inbound phone conversation with AI disclosure and interruption handling.
- [x] **R04 / A07 / A08**: Real Calnode scheduling via n8n with strict idempotency (no duplicate bookings).
- [x] **R05 / A09**: TeXML human transfer routing endpoint with unavailable-recipient fallback.
- [x] **R10 / A16**: Reproducible release manifest, environment config, and operator instructions.
- [x] **R11 / A17**: Contemporaneous `AI_LOG.md` maintaining secret scrubbing and change logs.
