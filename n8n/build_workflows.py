#!/usr/bin/env python3
"""Generates the three SOW 037 n8n workflows (n8n 2.49.x node versions).

  safi_slots.json     POST /webhook/safi-slots     -> Calnode GET  /v1/event-types/{slug}/slots
  safi_book.json      POST /webhook/safi-book      -> Calnode POST /v1/bookings (Idempotency-Key)
  safi_outbound.json  POST /webhook/safi-outbound  -> Telnyx  POST /v2/texml/ai_calls/{texml_app_id}

Every webhook uses Header Auth (credential "SAFI webhook secret": X-Webhook-Secret).
The Telnyx call uses credential "Telnyx API" (Authorization: Bearer <key>) that the
Owner enters in n8n's credential screen. The JSON files carry NO credential bindings;
scripts/n8n-setup.js adds them at import time (ids below). All workflows are inactive.
Run: python3 n8n/build_workflows.py
"""
import json
import os
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
CALNODE = "http://calnode:3000"      # Docker-network address of the Calnode container
WEBHOOK_CRED = {"httpHeaderAuth": {"id": "safiWebhookSecret1", "name": "SAFI webhook secret"}}
TELNYX_CRED = {"httpHeaderAuth": {"id": "safiTelnyxApi0001", "name": "Telnyx API"}}
RESPONSE_OPTS = {"response": {"response": {"fullResponse": True, "neverError": True, "responseFormat": "json"}}, "timeout": 15000}


def nid(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"safi-sow037/{name}"))


def webhook(name, path, pos):
    return {
        "id": nid(name), "name": name, "type": "n8n-nodes-base.webhook", "typeVersion": 2.2, "position": pos,
        "webhookId": nid(f"webhook/{path}"),
        "parameters": {"httpMethod": "POST", "path": path, "authentication": "headerAuth", "responseMode": "responseNode", "options": {}},
    }


def check(name, conditions, pos):
    return {
        "id": nid(name), "name": name, "type": "n8n-nodes-base.if", "typeVersion": 2.2, "position": pos,
        "parameters": {
            "conditions": {
                "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose", "version": 2},
                "conditions": [
                    {"id": nid(f"{name}/{i}"), "leftValue": left, "rightValue": right, "operator": op}
                    for i, (left, op, right) in enumerate(conditions)
                ],
                "combinator": "and",
            },
            "options": {},
        },
    }


def respond(name, body, code, pos):
    return {
        "id": nid(name), "name": name, "type": "n8n-nodes-base.respondToWebhook", "typeVersion": 1.5, "position": pos,
        "parameters": {"respondWith": "json", "responseBody": body, "options": {"responseCode": code}},
    }


NOT_EMPTY = {"type": "string", "operation": "notEmpty", "singleValue": True}
REGEX = {"type": "string", "operation": "regex"}


def workflow(name, nodes, connections, tag):
    return {
        "name": name,
        "nodes": nodes,
        "connections": connections,
        "active": False,
        "settings": {"executionOrder": "v1", "saveDataSuccessExecution": "none", "saveDataErrorExecution": "all", "saveManualExecutions": False},
        "id": tag,
        "meta": {"templateCredsSetupCompleted": False},
        "pinData": {},
        "tags": [],
    }


def link(a, b, output=0):
    return {a: {"main": [[{"node": b, "type": "main", "index": 0}]] if output == 0 else [[], [{"node": b, "type": "main", "index": 0}]]}}


def merge(*dicts):
    out = {}
    for d in dicts:
        for k, v in d.items():
            if k in out:
                for i, conns in enumerate(v["main"]):
                    while len(out[k]["main"]) <= i:
                        out[k]["main"].append([])
                    out[k]["main"][i].extend(conns)
            else:
                out[k] = json.loads(json.dumps(v))
    return out


# ─── 1. Slots ──────────────────────────────────────────────────────────────
slots_nodes = [
    webhook("Slots request", "safi-slots", [0, 0]),
    check("Valid dates?", [
        ("={{ $json.body.from }}", REGEX, "^\\d{4}-\\d{2}-\\d{2}$"),
        ("={{ $json.body.to }}", REGEX, "^\\d{4}-\\d{2}-\\d{2}$"),
    ], [220, 0]),
    {
        "id": nid("Calnode slots"), "name": "Calnode slots", "type": "n8n-nodes-base.httpRequest", "typeVersion": 4.2, "position": [440, -100],
        "parameters": {
            "method": "GET",
            "url": f"={CALNODE}/v1/event-types/{{{{ encodeURIComponent($json.body.event_slug || 'intro-call') }}}}/slots",
            "sendQuery": True,
            "queryParameters": {"parameters": [
                {"name": "from", "value": "={{ $json.body.from }}"},
                {"name": "to", "value": "={{ $json.body.to }}"},
                {"name": "tz", "value": "={{ $json.body.tz || 'America/New_York' }}"},
            ]},
            "options": RESPONSE_OPTS,
        },
    },
    respond("Return slots",
            "={{ $json.statusCode < 300 ? { slots: $json.body.slots || [], hosts: $json.body.hosts || {} } : { error: ($json.body && $json.body.error) || 'calendar error' } }}",
            "={{ $json.statusCode }}", [660, -100]),
    respond("Reject bad dates", "={{ { error: 'from and to must be YYYY-MM-DD' } }}", 400, [440, 120]),
]
slots_conn = merge(link("Slots request", "Valid dates?"), link("Valid dates?", "Calnode slots"),
                   link("Valid dates?", "Reject bad dates", output=1), link("Calnode slots", "Return slots"))

# ─── 2. Booking ────────────────────────────────────────────────────────────
book_nodes = [
    webhook("Booking request", "safi-book", [0, 0]),
    check("Complete request?", [
        ("={{ $json.body.idempotency_key }}", NOT_EMPTY, ""),
        ("={{ $json.body.event_type_slug }}", NOT_EMPTY, ""),
        ("={{ $json.body.start_at }}", REGEX, "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}"),
        ("={{ $json.body.name }}", NOT_EMPTY, ""),
        ("={{ $json.body.email }}", NOT_EMPTY, ""),
    ], [220, 0]),
    {
        "id": nid("Calnode booking"), "name": "Calnode booking", "type": "n8n-nodes-base.httpRequest", "typeVersion": 4.2, "position": [440, -100],
        "parameters": {
            "method": "POST",
            "url": f"{CALNODE}/v1/bookings",
            "sendHeaders": True,
            "headerParameters": {"parameters": [{"name": "Idempotency-Key", "value": "={{ $json.body.idempotency_key }}"}]},
            "sendBody": True,
            "specifyBody": "json",
            "jsonBody": "={{ JSON.stringify({ event_type_slug: $json.body.event_type_slug, start_at: $json.body.start_at, name: $json.body.name, email: $json.body.email, phone: $json.body.phone || '', timezone: $json.body.timezone || 'America/New_York' }) }}",
            "options": RESPONSE_OPTS,
        },
    },
    respond("Return booking",
            "={{ $json.statusCode < 300 ? { ok: true, replayed: String(($json.headers || {})['idempotency-replayed'] || '') === 'true', booking: $json.body } : { ok: false, status: $json.statusCode, error: ($json.body && $json.body.error) || 'booking failed' } }}",
            "={{ $json.statusCode }}", [660, -100]),
    respond("Reject incomplete", "={{ { ok: false, error: 'idempotency_key, event_type_slug, start_at, name and email are required' } }}", 400, [440, 120]),
]
book_conn = merge(link("Booking request", "Complete request?"), link("Complete request?", "Calnode booking"),
                  link("Complete request?", "Reject incomplete", output=1), link("Calnode booking", "Return booking"))

# ─── 3. Outbound AI call ───────────────────────────────────────────────────
out_nodes = [
    webhook("Outbound request", "safi-outbound", [0, 0]),
    check("Approved call details?", [
        ("={{ $json.body.approval_guid }}", NOT_EMPTY, ""),
        ("={{ $json.body.to }}", REGEX, "^\\+[1-9]\\d{6,14}$"),
        ("={{ $json.body.from }}", REGEX, "^\\+[1-9]\\d{6,14}$"),
        ("={{ $json.body.texml_app_id }}", NOT_EMPTY, ""),
        ("={{ $json.body.assistant_id }}", NOT_EMPTY, ""),
    ], [220, 0]),
    {
        "id": nid("Telnyx AI call"), "name": "Telnyx AI call", "type": "n8n-nodes-base.httpRequest", "typeVersion": 4.2, "position": [440, -100],
        "parameters": {
            "method": "POST",
            "url": "=https://api.telnyx.com/v2/texml/ai_calls/{{ encodeURIComponent($json.body.texml_app_id) }}",
            "authentication": "genericCredentialType",
            "genericAuthType": "httpHeaderAuth",
            "sendBody": True,
            "specifyBody": "json",
            "jsonBody": "={{ JSON.stringify({ From: $json.body.from, To: $json.body.to, AIAssistantId: $json.body.assistant_id }) }}",
            "options": RESPONSE_OPTS,
        },
    },
    respond("Return call",
            "={{ $json.statusCode < 300 ? { ok: true, provider_call_id: $json.body.call_sid || ($json.body.data || {}).call_sid || $json.body.sid || ($json.body.data || {}).sid || null } : { ok: false, error: ((($json.body || {}).errors || [])[0] || {}).detail || 'Telnyx rejected the call' } }}",
            "={{ $json.statusCode < 300 ? 200 : 502 }}", [660, -100]),
    respond("Reject unapproved", "={{ { ok: false, error: 'approval_guid, E.164 to/from, texml_app_id and assistant_id are required' } }}", 400, [440, 120]),
]
out_conn = merge(link("Outbound request", "Approved call details?"), link("Approved call details?", "Telnyx AI call"),
                 link("Approved call details?", "Reject unapproved", output=1), link("Telnyx AI call", "Return call"))

FILES = {
    "safi_slots.json": workflow("SAFI · Calnode slots", slots_nodes, slots_conn, "safiSlots0000001"),
    "safi_book.json": workflow("SAFI · Calnode booking", book_nodes, book_conn, "safiBook00000001"),
    "safi_outbound.json": workflow("SAFI · Outbound AI call", out_nodes, out_conn, "safiOutbound0001"),
}

if __name__ == "__main__":
    for fname, wf in FILES.items():
        with open(os.path.join(HERE, fname), "w") as f:
            json.dump(wf, f, indent=2)
            f.write("\n")
        print("wrote", fname)
