# Architectural & Engineering Decisions (DECISIONS.md)

## D01: Single-Tenant Cloud Office vs. Shared SaaS
* **Decision**: Each customer runs an isolated instance on AWS EC2 ("Office in the Cloud") with dedicated Telnyx credentials and routing.
* **Rationale**: Eliminates collective phone number blacklisting risk across customers and guarantees complete data sovereignty.

## D02: Telnyx Native AI Assistant & TeXML vs. Custom LiveKit/Pipecat Pipeline
* **Decision**: Use Telnyx Native Voice AI (`/v2/ai/assistants`) and TeXML routing.
* **Rationale**: SOW 037 Section 4 strictly freezes the stack to native Telnyx Voice AI; eliminates custom WebRTC media server maintenance and complex audio latency buffering.

## D03: Pinned Models and Speech Rate
* **Decision**: Selected `openai/gpt-4o` for Assistant reasoning, paired with Telnyx Natural Speech tuned to 0.85 speaking pace.
* **Rationale**: Balances low speech-to-speech latency with intelligent appointment tool calling and natural human cadences.

## D04: Scheduling Idempotency
* **Decision**: Enforce `Idempotency-Key` header on all booking creations between n8n and Calnode.
* **Rationale**: Satisfies SOW 037 Section 5.5 and test A08 (preventing duplicate calendar entries upon caller interruption or retry).
