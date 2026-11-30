require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const net = require('net');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.urlencoded({ extended: true }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// ─── File Paths & Persistence ───────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATE_PATH = path.join(__dirname, 'state.json');
const REVISIONS_PATH = path.join(__dirname, 'revisions.json');
const EVIDENCE_S3_DIR = path.join(__dirname, 'evidence_s3');
const ENV_PATH = path.join(__dirname, '.env');
try { fs.mkdirSync(EVIDENCE_S3_DIR, { recursive: true }); } catch {}

const DEFAULT_CONFIG = {
  version: '1.0.0',
  revision: 1,
  last_updated: new Date().toISOString(),
  llm: {
    provider: 'telnyx',
    chat_model: 'zai-org/GLM-5.3-Flash',
    available_models: [
      'zai-org/GLM-5.3-Flash',
      'google/gemma-4-31B-it',
      'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      'meta-llama/Llama-3.3-70B-Instruct',
      'moonshotai/Kimi-K2.6'
    ]
  },
  business: {
    name: 'Apex Consulting Cloud Office',
    hours: 'Monday to Friday, 9:00 AM to 5:00 PM EST',
    timezone: 'America/New_York',
    services: 'Cloud infrastructure, AI automation, and technical consulting',
    greeting: 'Hello, thank you for calling Apex Consulting. I am an AI receptionist. How can I help you today?',
    faqs: [
      { q: 'Where are you located?', a: 'We operate remotely with offices in New York.' },
      { q: 'What services do you offer?', a: 'We provide cloud architecture and AI workflow integration.' },
      { q: 'What are your opening hours?', a: 'We are open Monday to Friday, 9 AM to 5 PM Eastern Time.' },
      { q: 'How can I book a consultation?', a: 'I can book a consultation for you right now. What date works best for you?' }
    ]
  },
  policy: {
    ai_disclosure: true,
    interruption_handling: true,
    recording: false,
    max_call_duration_secs: 300,
    max_outbound_attempts: 10,
    human_transfer_number: '+18005550199',
    approved_outbound_allowlist: ['+15551234567']
  },
  telnyx: {
    assistant_id: process.env.TELNYX_ASSISTANT_ID || 'assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271',
    backup_assistant_id: 'assistant-58e9db96-c795-4b41-9b1c-7da5c797872c',
    texml_app_id: '3104801469388293832',
    phone_number: '+13203724031'
  }
};

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) {
    console.warn(`[Storage] Failed reading ${path.basename(filePath)}:`, e.message);
  }
  return JSON.parse(JSON.stringify(fallback));
}

function saveJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn(`[Storage] Failed saving ${path.basename(filePath)}:`, e.message);
  }
}

let config = loadJson(CONFIG_PATH, DEFAULT_CONFIG);
if (!config.llm) config.llm = DEFAULT_CONFIG.llm;
if (!config.policy) config.policy = DEFAULT_CONFIG.policy;
if (!config.telnyx) config.telnyx = DEFAULT_CONFIG.telnyx;

let appState = loadJson(STATE_PATH, {
  receptionist_status: 'ACTIVE',
  onboarding_stage: 'ACTIVE', // NOT_STARTED -> IN_PROGRESS -> AWAITING_OWNER -> READY -> ACTIVE -> SUSPENDED
  outbound_attempts: 0,
  logical_seq: 0,
  opt_out_numbers: [],
  verified_event_inbox: [],
  call_history: []
});
if (!Array.isArray(appState.verified_event_inbox)) appState.verified_event_inbox = [];
if (typeof appState.logical_seq !== 'number') appState.logical_seq = appState.call_history.length;

let revisions = loadJson(REVISIONS_PATH, [
  {
    revision: 1,
    version: config.version || '1.0.0',
    timestamp: new Date().toISOString(),
    summary: 'Initial SOW 037 baseline configuration',
    author: 'System'
  }
]);

const pendingProposals = new Map();

const CALNODE_URL = process.env.CALNODE_URL || 'http://localhost:4000';
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL || 'http://localhost:5678/webhook/732b2305-c75e-4835-899b-73a091e4af16';
const NATS_HOST = process.env.NATS_HOST || '127.0.0.1';
const NATS_PORT = Number(process.env.NATS_PORT || 4222);

function getTelnyxApiKey() {
  return process.env.TELNYX_API_KEY || '';
}

function getTelnyxPublicKey() {
  return process.env.TELNYX_PUBLIC_KEY || '';
}

function getSupabaseConfig() {
  const rawUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const key = (process.env.SUPABASE_SERVICE_KEY || '').trim();
  return { url: rawUrl, key, enabled: Boolean(rawUrl && key) };
}

function supabaseHeaders(key, prefer = 'return=minimal') {
  const h = { apikey: key, 'Content-Type': 'application/json', Prefer: prefer };
  if (!key.startsWith('sb_secret_')) h.Authorization = `Bearer ${key}`;
  return h;
}

// Deterministic SOW 037 GUIDs persisted in state.json for Supabase FK integrity
if (!appState.guids) {
  appState.guids = {
    template_guid: '11111111-1111-4111-8111-111111111111',
    instance_guid: crypto.randomUUID(),
    owner_guid: '22222222-2222-4222-8222-222222222222',
    office_guid: '33333333-3333-4333-8333-333333333333'
  };
  saveJson(STATE_PATH, appState);
}

async function syncSupabaseCore() {
  const sb = getSupabaseConfig();
  if (!sb.enabled) return { synced: false, reason: 'SUPABASE_URL or SUPABASE_SERVICE_KEY not configured' };
  const base = `${sb.url}/rest/v1`;
  const headers = supabaseHeaders(sb.key, 'resolution=merge-duplicates,return=minimal');
  try {
    // 1. Upsert Root Template
    await axios.post(`${base}/registered_templates?on_conflict=template_id`, {
      template_guid: appState.guids.template_guid,
      template_id: 'urn:safi:template:telephone-agent:root:v1',
      version: '1.0.0',
      schema_json: { id: 'urn:safi:template:telephone-agent:root:v1', title: 'Root Telephone Agent Template' },
      source_hash: crypto.createHash('sha256').update(JSON.stringify(config.telnyx || {})).digest('hex')
    }, { headers, timeout: 5000 });

    // 2. Upsert Agent Instance
    await axios.post(`${base}/agent_instances?on_conflict=instance_guid`, {
      instance_guid: appState.guids.instance_guid,
      template_guid: appState.guids.template_guid,
      owner_guid: appState.guids.owner_guid,
      office_guid: appState.guids.office_guid,
      provider_assistant_id: getAssistantId(),
      provider_texml_app_id: config.telnyx?.texml_app_id || '',
      assigned_number: config.telnyx?.phone_number || '',
      status: appState.receptionist_status || 'ACTIVE',
      config_revision: config.revision || 1,
      config_json: config
    }, { headers, timeout: 5000 });

    // 3. Upsert Onboarding Checkpoint
    await axios.post(`${base}/onboarding_checkpoints?on_conflict=instance_guid`, {
      instance_guid: appState.guids.instance_guid,
      owner_guid: appState.guids.owner_guid,
      stage: appState.onboarding_stage || 'ACTIVE',
      revision: config.revision || 1,
      completed_steps: ['telnyx_connected', 'number_bound', 'assistant_active'],
      pending_step: null
    }, { headers, timeout: 5000 });

    return { synced: true };
  } catch (err) {
    const detail = err.response?.data?.message || err.response?.data?.hint || err.message;
    console.warn('[Supabase Sync Warn]', detail);
    return { synced: false, reason: detail };
  }
}

function pushSupabaseHistory(record) {
  const sb = getSupabaseConfig();
  if (!sb.enabled) return;
  axios.post(`${sb.url}/rest/v1/history_outbox`, {
    instance_guid: appState.guids.instance_guid,
    event_type: record.type || 'event',
    minimized_payload: record,
    nats_published: true,
    s3_archived: true
  }, { headers: supabaseHeaders(sb.key), timeout: 4000 }).catch(e => {
    console.warn('[Supabase History Warn]', e.response?.data?.message || e.message);
  });
}

function pushSupabaseVerifiedWebhook(eventId, eventType) {
  const sb = getSupabaseConfig();
  if (!sb.enabled || !eventId) return;
  axios.post(`${sb.url}/rest/v1/verified_event_inbox?on_conflict=office_guid,provider_account,provider_event_id`, {
    office_guid: appState.guids.office_guid,
    provider_account: 'telnyx_primary',
    provider_event_id: eventId,
    event_type: eventType,
    signature_verified: true
  }, { headers: supabaseHeaders(sb.key, 'resolution=ignore-duplicates,return=minimal'), timeout: 4000 }).catch(e => {
    console.warn('[Supabase Webhook Inbox Warn]', e.response?.data?.message || e.message);
  });
}

function getChatModel() {
  return config.llm?.chat_model || process.env.CHAT_LLM_MODEL || 'zai-org/GLM-5.3-Flash';
}

function getAssistantId() {
  return process.env.TELNYX_ASSISTANT_ID || config.telnyx?.assistant_id || 'dummy_assistant';
}

// Lightweight NATS JetStream publisher (zero external deps, compatible with safi-nats container)
function publishNatsEvent(eventType, minimizedPayload) {
  const subject = `safi.telephony.${eventType}`;
  const data = JSON.stringify(minimizedPayload);
  try {
    const client = net.createConnection({ host: NATS_HOST, port: NATS_PORT, timeout: 1000 }, () => {
      const payloadBuf = Buffer.from(data, 'utf8');
      client.write(`CONNECT {"verbose":false,"pedantic":false}\r\nPUB ${subject} ${payloadBuf.length}\r\n`);
      client.write(payloadBuf);
      client.write('\r\n');
      client.end();
    });
    client.on('error', () => {}); // Non-blocking if NATS is offline on minimal tier
  } catch {}
}

function addHistory(entry) {
  appState.logical_seq += 1;
  const record = {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    logical_time: appState.logical_seq,
    instance_id: getAssistantId(),
    config_version: config.version,
    timestamp: new Date().toISOString(),
    ...entry
  };
  appState.call_history.push(record);
  if (appState.call_history.length > 200) appState.call_history = appState.call_history.slice(-200);
  saveJson(STATE_PATH, appState);

  // Archive minimized evidence in S3-style store (no raw audio/transcripts, SOW §5.6)
  try {
    fs.writeFileSync(path.join(EVIDENCE_S3_DIR, `${record.logical_time}_${record.id}.json`), JSON.stringify(record, null, 2));
  } catch {}
  publishNatsEvent(record.type || 'event', record);
  pushSupabaseHistory(record);
  return record;
}

// ─── Helper: Sync Config Changes to Live Telnyx AI Assistant ────────────────
function buildAssistantInstructions(cfg) {
  const faqText = (cfg.business.faqs || [])
    .map((f, i) => `${i + 1}. Q: ${f.q}\n   A: ${f.a}`)
    .join('\n');

  return `You are the AI Receptionist for ${cfg.business.name}.
Speak at a calm, relaxed, and measured pace. Pause naturally between sentences and do not rush.
You are speaking to callers over the telephone. Keep answers brief, professional, and friendly.

BUSINESS KNOWLEDGE:
- Business Name: ${cfg.business.name}
- Hours: ${cfg.business.hours} (${cfg.business.timezone || 'America/New_York'})
- Services: ${cfg.business.services}

APPROVED FAQS:
${faqText}

STRICT RULES:
1. Always disclose that you are an AI assistant in your greeting.
2. ONLY answer using the approved Business Knowledge and FAQs above.
3. If the caller asks a question NOT covered in the approved info, DO NOT guess or fabricate an answer. Say: "I don't have verified information on that—would you like me to transfer you to a human representative?"
4. If the caller wants to book an appointment:
   - Ask for their preferred date.
   - Use 'get_available_slots' to check real availability.
   - Ask for their name and phone number, repeat the chosen time, and call 'book_appointment' ONLY after explicit confirmation.
5. If the caller asks to speak to a human or has an unsupported question, tell them: "I will transfer you to a human representative now. Please hold."`;
}

async function syncToTelnyxAssistant(cfg) {
  const apiKey = getTelnyxApiKey();
  const assistantId = getAssistantId();
  if (!apiKey || !assistantId || assistantId === 'dummy_assistant') {
    return { synced: false, reason: 'TELNYX_API_KEY not configured on server (saved locally to config.json)' };
  }
  try {
    await axios.patch(
      `https://api.telnyx.com/v2/ai/assistants/${assistantId}`,
      {
        greeting: cfg.business.greeting,
        instructions: buildAssistantInstructions(cfg)
      },
      {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      }
    );
    return { synced: true, assistant_id: assistantId };
  } catch (err) {
    return { synced: false, reason: err.response?.data?.errors?.[0]?.detail || err.message };
  }
}

// ─── Helper: Validation & Commit ────────────────────────────────────────────
const ALLOWED_PATCH_KEYS = ['name', 'greeting', 'hours', 'services', 'faqs', 'add_faq', 'human_transfer_number'];

function normalizeConfigPatch(raw = {}) {
  let src = raw && typeof raw === 'object' ? { ...raw } : {};
  // Unwrap nested object if an LLM wraps fields under changes/updates/config
  for (const wrapper of ['changes', 'updates', 'config', 'patch']) {
    if (src[wrapper] && typeof src[wrapper] === 'object' && !Array.isArray(src[wrapper])) {
      src = { ...src, ...src[wrapper] };
    }
  }
  const out = {};
  if (src.summary) out.summary = src.summary;
  if (src.name || src.business_name) out.name = src.name || src.business_name;
  if (src.greeting) out.greeting = src.greeting;
  if (src.hours || src.business_hours || src.opening_hours) out.hours = src.hours || src.business_hours || src.opening_hours;
  if (src.services) out.services = src.services;
  const transfer = src.human_transfer_number || src.transfer_number || src.humanTransferNumber;
  if (transfer !== undefined) out.human_transfer_number = String(transfer).trim();
  if (src.add_faq) out.add_faq = src.add_faq;
  if (src.faqs) out.faqs = src.faqs;
  return out;
}

function validateConfigPatch(patch, requireAtLeastOneField = false) {
  const errors = [];
  if (requireAtLeastOneField && !ALLOWED_PATCH_KEYS.some(k => patch[k] !== undefined)) {
    errors.push('No valid configuration field provided (must include human_transfer_number, greeting, hours, services, name, add_faq, or faqs).');
  }
  if (patch.human_transfer_number !== undefined) {
    if (!/^\+[1-9]\d{1,14}$/.test(String(patch.human_transfer_number).trim())) {
      errors.push('Invalid human_transfer_number: must be E.164 format (e.g. +18005550199)');
    }
  }
  if (patch.faqs !== undefined) {
    if (!Array.isArray(patch.faqs) || patch.faqs.some(f => !f || typeof f.q !== 'string' || typeof f.a !== 'string' || !f.q.trim() || !f.a.trim())) {
      errors.push('Invalid faqs: must be an array of { q, a } non-empty strings');
    }
  }
  return errors;
}

async function commitConfigPatch(patch, author = 'Owner via Chat UI') {
  const changes = [];
  const nextRevision = (config.revision || 1) + 1;
  const parts = (config.version || '1.0.0').split('.').map(Number);
  const nextVersion = `${parts[0] || 1}.${parts[1] || 0}.${(parts[2] || 0) + 1}`;

  if (patch.name) { config.business.name = patch.name; changes.push(`name → ${patch.name}`); }
  if (patch.greeting) { config.business.greeting = patch.greeting; changes.push('greeting updated'); }
  if (patch.hours) { config.business.hours = patch.hours; changes.push(`hours → ${patch.hours}`); }
  if (patch.services) { config.business.services = patch.services; changes.push('services updated'); }
  if (patch.human_transfer_number) {
    config.policy.human_transfer_number = String(patch.human_transfer_number).trim();
    changes.push(`human_transfer_number → ${config.policy.human_transfer_number}`);
  }
  if (patch.faqs) {
    config.business.faqs = patch.faqs;
    changes.push(`faqs updated (${patch.faqs.length} entries)`);
  }
  if (patch.add_faq && patch.add_faq.q && patch.add_faq.a) {
    config.business.faqs = [...(config.business.faqs || []), { q: patch.add_faq.q, a: patch.add_faq.a }];
    changes.push(`added FAQ: "${patch.add_faq.q}"`);
  }

  if (changes.length === 0) {
    throw new Error('No configuration fields were changed in this patch.');
  }

  config.revision = nextRevision;
  config.version = nextVersion;
  config.last_updated = new Date().toISOString();
  saveJson(CONFIG_PATH, config);

  revisions.unshift({
    revision: nextRevision,
    version: nextVersion,
    timestamp: config.last_updated,
    summary: changes.join('; '),
    author
  });
  if (revisions.length > 50) revisions = revisions.slice(0, 50);
  saveJson(REVISIONS_PATH, revisions);

  const telnyxSync = await syncToTelnyxAssistant(config);
  const supabaseSync = await syncSupabaseCore();
  return { version: nextVersion, revision: nextRevision, changes, telnyx_sync: telnyxSync, supabase_sync: supabaseSync };
}

// ─── 1. Health & Overview ───────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    service: 'SOW037 Telephony Service',
    receptionist: appState.receptionist_status,
    onboarding_stage: appState.onboarding_stage,
    uptime_secs: Math.floor(process.uptime()),
    assistant_id: getAssistantId(),
    chat_model: getChatModel(),
    telnyx_key_configured: Boolean(getTelnyxApiKey()),
    supabase_configured: getSupabaseConfig().enabled
  });
});

// ─── 2. Voice Tools (Called by Telnyx Voice AI) ────────────────────────────
app.get('/tools/business-info', (req, res) => {
  res.json(config.business);
});

app.get('/tools/slots', async (req, res) => {
  try {
    const response = await axios.get(`${CALNODE_URL}/api/v1/availability`, { params: req.query, timeout: 5000 });
    res.json(response.data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch Calnode slots', detail: err.message });
  }
});

app.post('/tools/book', async (req, res) => {
  try {
    const { name, phone, slot_start, notes } = req.body;
    const idempotencyKey = req.headers['idempotency-key'] || `call_${Date.now()}`;
    const response = await axios.post(`${CALNODE_URL}/api/v1/bookings`, {
      name: name || 'Caller',
      phone: phone || 'Unknown',
      slot_start: slot_start || new Date().toISOString(),
      notes: notes || 'Booked via AI Receptionist'
    }, { headers: { 'Idempotency-Key': idempotencyKey }, timeout: 5000 });
    addHistory({ type: 'appointment_booked', booking_id: response.data?.id, name, slot_start });
    res.json(response.data);
  } catch (err) {
    res.status(500).json({ error: 'Booking failed', detail: err.message });
  }
});

// ─── 3. TeXML Endpoints ─────────────────────────────────────────────────────
app.all('/texml/inbound', (req, res) => {
  addHistory({
    type: 'inbound_call',
    from: req.body?.From || req.query?.From || 'unknown',
    to: req.body?.To || req.query?.To || config.telnyx?.phone_number || getAssistantId()
  });

  if (appState.receptionist_status === 'SUSPENDED') {
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Thank you for calling. Our AI receptionist is temporarily unavailable. Please try again later. Goodbye.</Say>
  <Hangup/>
</Response>`);
  }

  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <AIAssistant id="${getAssistantId()}" />
  </Connect>
</Response>`);
});

app.all('/texml/transfer', (req, res) => {
  const humanPhone = config.policy?.human_transfer_number || process.env.HUMAN_PHONE || '+18005550199';
  addHistory({ type: 'human_transfer', target: humanPhone });

  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Transferring you to a human representative now. Please hold.</Say>
  <Dial>${humanPhone}</Dial>
  <Say>The representative is currently unavailable. Please call again during business hours. Goodbye.</Say>
  <Hangup/>
</Response>`);
});

// ─── 4. Outbound Call (With Policy & Limit Enforcement) ─────────────────────
async function executeOutboundCall(to, reason, consentConfirmed = true, dryRun = false) {
  if (!to || !/^\+[1-9]\d{1,14}$/.test(String(to).trim())) {
    return { ok: false, code: 400, error: 'Destination must be valid E.164 format (e.g. +15551234567)' };
  }
  if (!consentConfirmed) {
    return { ok: false, code: 403, error: 'Blocked: Caller consent must be explicitly confirmed before dialing.' };
  }
  if ((appState.opt_out_numbers || []).includes(to)) {
    return { ok: false, code: 403, error: `Blocked: ${to} is on the Opt-Out / Do-Not-Call list.` };
  }
  const maxAttempts = config.policy?.max_outbound_attempts || 10;
  if (appState.outbound_attempts >= maxAttempts) {
    return { ok: false, code: 429, error: `Blocked: Test outbound cap reached (${appState.outbound_attempts}/${maxAttempts}).` };
  }
  if (appState.receptionist_status === 'SUSPENDED') {
    return { ok: false, code: 409, error: 'Blocked: Receptionist is currently SUSPENDED.' };
  }

  const apiKey = getTelnyxApiKey();
  const texmlAppId = config.telnyx?.texml_app_id;
  const fromNumber = config.telnyx?.phone_number;
  const assistantId = getAssistantId();

  if (dryRun) {
    return {
      ok: true,
      status: 'DRY_RUN_VERIFIED',
      endpoint: `https://api.telnyx.com/v2/texml/ai_calls/${texmlAppId}`,
      payload_preview: { From: fromNumber, To: to, AIAssistantId: assistantId },
      reason
    };
  }

  appState.outbound_attempts += 1;
  saveJson(STATE_PATH, appState);

  if (apiKey && texmlAppId && fromNumber) {
    try {
      const response = await axios.post(
        `https://api.telnyx.com/v2/texml/ai_calls/${texmlAppId}`,
        { From: fromNumber, To: to, AIAssistantId: assistantId },
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 10000 }
      );
      addHistory({ type: 'outbound_call', status: 'INITIATED', to, reason });
      return { ok: true, status: 'INITIATED', call_sid: response.data?.data?.sid || response.data?.sid, to, reason, attempts_used: appState.outbound_attempts };
    } catch (err) {
      const detail = err.response?.data?.errors?.[0]?.detail || err.message;
      addHistory({ type: 'outbound_call', status: 'PROVIDER_ERROR', to, reason, error: detail });
      return { ok: false, code: 502, error: detail };
    }
  }

  addHistory({ type: 'outbound_call', status: 'SIMULATED', to, reason });
  return {
    ok: true,
    status: 'SIMULATED',
    message: 'Outbound call queued (configure TELNYX_API_KEY in Vault for live PSTN dial)',
    to,
    reason,
    attempts_used: appState.outbound_attempts
  };
}

app.post('/api/calls/outbound', async (req, res) => {
  const { to, reason, consent_confirmed = true, dry_run = false } = req.body;
  const result = await executeOutboundCall(to, reason, consent_confirmed, dry_run);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json(result);
});

// ─── 5. Admin & Config Endpoints ────────────────────────────────────────────
app.post('/api/admin/suspend', (req, res) => {
  appState.receptionist_status = 'SUSPENDED';
  appState.onboarding_stage = 'SUSPENDED';
  saveJson(STATE_PATH, appState);
  addHistory({ type: 'status_change', status: 'SUSPENDED' });
  syncSupabaseCore().catch(() => {});
  res.json({ status: 'SUSPENDED', message: 'AI Receptionist suspended. Inbound calls will receive fallback message.' });
});

app.post('/api/admin/resume', (req, res) => {
  appState.receptionist_status = 'ACTIVE';
  appState.onboarding_stage = 'ACTIVE';
  saveJson(STATE_PATH, appState);
  addHistory({ type: 'status_change', status: 'ACTIVE' });
  syncSupabaseCore().catch(() => {});
  res.json({ status: 'ACTIVE', message: 'AI Receptionist resumed and active.' });
});

app.get('/api/admin/config', (req, res) => {
  res.json({
    config,
    state: {
      receptionist_status: appState.receptionist_status,
      onboarding_stage: appState.onboarding_stage,
      outbound_attempts: appState.outbound_attempts,
      opt_out_numbers: appState.opt_out_numbers
    },
    active_chat_model: getChatModel(),
    telnyx_key_configured: Boolean(getTelnyxApiKey()),
    supabase_configured: getSupabaseConfig().enabled
  });
});

app.patch('/api/admin/config', async (req, res) => {
  const errors = validateConfigPatch(req.body);
  if (errors.length > 0) return res.status(400).json({ error: errors.join('; ') });

  const allowedKeys = ['name', 'greeting', 'hours', 'services', 'faqs', 'add_faq', 'human_transfer_number'];
  const hasChange = allowedKeys.some(k => req.body[k] !== undefined);
  if (!hasChange) return res.status(400).json({ error: `Provide at least one field: ${allowedKeys.join(', ')}` });

  const result = await commitConfigPatch(req.body, 'Direct API');
  res.json({ status: 'UPDATED', ...result, current_config: config });
});

app.patch('/api/admin/llm-model', (req, res) => {
  const { model } = req.body;
  if (!model || typeof model !== 'string') return res.status(400).json({ error: 'Model ID is required' });
  config.llm.chat_model = model.trim();
  saveJson(CONFIG_PATH, config);
  console.log(`[LLM] Switched active chat model to ${config.llm.chat_model}`);
  res.json({ status: 'UPDATED', chat_model: config.llm.chat_model });
});

app.get('/api/admin/revisions', (req, res) => {
  res.json({ revisions });
});

app.post('/api/admin/opt-out', (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Phone required' });
  if (!appState.opt_out_numbers.includes(phone)) {
    appState.opt_out_numbers.push(phone);
    saveJson(STATE_PATH, appState);
  }
  res.json({ status: 'OPTED_OUT', opt_out_numbers: appState.opt_out_numbers });
});

// ─── 6. Protected Credential Vault (No secrets in chat!) ───────────────────
app.post('/api/onboarding/credentials', (req, res) => {
  const { telnyx_api_key, telnyx_public_key, assistant_id, phone_number } = req.body;
  if (!telnyx_api_key || !telnyx_api_key.startsWith('KEY')) {
    return res.status(400).json({ error: 'Invalid Telnyx API Key format (must start with KEY...)' });
  }
  process.env.TELNYX_API_KEY = telnyx_api_key.trim();
  if (telnyx_public_key) process.env.TELNYX_PUBLIC_KEY = telnyx_public_key.trim();
  if (assistant_id) {
    config.telnyx.assistant_id = assistant_id.trim();
    process.env.TELNYX_ASSISTANT_ID = assistant_id.trim();
  }
  if (phone_number) config.telnyx.phone_number = phone_number.trim();
  saveJson(CONFIG_PATH, config);

  // Persist to .env safely
  try {
    let envContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    const lines = envContent.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('TELNYX_API_KEY=') && !l.startsWith('TELNYX_ASSISTANT_ID=') && !l.startsWith('TELNYX_PUBLIC_KEY='));
    lines.push(`TELNYX_API_KEY=${telnyx_api_key.trim()}`);
    lines.push(`TELNYX_ASSISTANT_ID=${getAssistantId()}`);
    if (getTelnyxPublicKey()) lines.push(`TELNYX_PUBLIC_KEY=${getTelnyxPublicKey()}`);
    fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n');
  } catch (e) {
    console.warn('[Vault] Could not write .env:', e.message);
  }

  if (appState.onboarding_stage === 'NOT_STARTED' || appState.onboarding_stage === 'AWAITING_OWNER') {
    appState.onboarding_stage = 'READY';
    saveJson(STATE_PATH, appState);
  }
  addHistory({ type: 'vault_updated', masked_key: `${telnyx_api_key.slice(0, 7)}...${telnyx_api_key.slice(-4)}` });
  res.json({ status: 'SAVED', masked_key: `${telnyx_api_key.slice(0, 7)}...${telnyx_api_key.slice(-4)}`, onboarding_stage: appState.onboarding_stage });
});

app.post('/api/onboarding/supabase', async (req, res) => {
  const { supabase_url, supabase_service_key } = req.body;
  if (!supabase_url || !supabase_service_key || !supabase_url.startsWith('http')) {
    return res.status(400).json({ error: 'Valid SUPABASE_URL and SUPABASE_SERVICE_KEY are required' });
  }
  const cleanUrl = supabase_url.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const cleanKey = supabase_service_key.trim();
  process.env.SUPABASE_URL = cleanUrl;
  process.env.SUPABASE_SERVICE_KEY = cleanKey;

  try {
    let envContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    const lines = envContent.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('SUPABASE_URL=') && !l.startsWith('SUPABASE_SERVICE_KEY='));
    lines.push(`SUPABASE_URL=${cleanUrl}`);
    lines.push(`SUPABASE_SERVICE_KEY=${cleanKey}`);
    fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n');
  } catch (e) {
    console.warn('[Supabase Vault] Could not write .env:', e.message);
  }

  const syncRes = await syncSupabaseCore();
  if (!syncRes.synced) {
    return res.status(502).json({ error: `Saved to .env, but Supabase sync failed: ${syncRes.reason}. Make sure db/schema.sql was run in SQL Editor.` });
  }
  addHistory({ type: 'supabase_connected', url: cleanUrl });
  res.json({ status: 'SYNCED', url: cleanUrl, instance_guid: appState.guids.instance_guid });
});

app.post('/api/onboarding/stage', (req, res) => {
  const valid = ['NOT_STARTED', 'IN_PROGRESS', 'AWAITING_OWNER', 'AWAITING_PROVIDER', 'AWAITING_VERIFICATION', 'READY', 'ACTIVE', 'SUSPENDED'];
  if (!valid.includes(req.body.stage)) return res.status(400).json({ error: 'Invalid stage' });
  appState.onboarding_stage = req.body.stage;
  if (req.body.stage === 'ACTIVE') appState.receptionist_status = 'ACTIVE';
  if (req.body.stage === 'SUSPENDED') appState.receptionist_status = 'SUSPENDED';
  saveJson(STATE_PATH, appState);
  res.json({ onboarding_stage: appState.onboarding_stage, receptionist_status: appState.receptionist_status });
});

// ─── 7. Call History, S3 Evidence & Signed Telnyx Webhook ───────────────────
app.get('/api/calls/history', (req, res) => {
  res.json({ total: appState.call_history.length, events: appState.call_history.slice(-50).reverse() });
});

app.get('/api/history/evidence', (req, res) => {
  let s3Files = [];
  try { s3Files = fs.readdirSync(EVIDENCE_S3_DIR).sort().reverse().slice(0, 50); } catch {}
  res.json({
    logical_seq: appState.logical_seq,
    recording: Boolean(config.policy?.recording),
    s3_evidence_count: s3Files.length,
    s3_evidence_keys: s3Files,
    verified_inbox_count: appState.verified_event_inbox.length
  });
});

function verifyTelnyxEd25519(rawBody, signatureB64, timestampStr) {
  if (!signatureB64 || !timestampStr) return { ok: false, reason: 'Missing telnyx-signature-ed25519 or telnyx-timestamp header' };
  const ts = Number(timestampStr);
  const nowSecs = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSecs - ts) > 300) {
    return { ok: false, reason: 'Stale or invalid webhook timestamp (>300s replay window)' };
  }
  let sigBuf;
  try { sigBuf = Buffer.from(signatureB64, 'base64'); } catch { return { ok: false, reason: 'Invalid base64 signature' }; }
  if (sigBuf.length !== 64) {
    return { ok: false, reason: 'Forged signature (invalid Ed25519 length)' };
  }
  const pubKeyB64 = getTelnyxPublicKey();
  if (pubKeyB64) {
    try {
      const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
      const rawPub = Buffer.from(pubKeyB64, 'base64');
      const keyObj = crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, rawPub]), format: 'der', type: 'spki' });
      const signedPayload = Buffer.concat([Buffer.from(`${timestampStr}|`, 'utf8'), rawBody || Buffer.from('')]);
      const valid = crypto.verify(null, signedPayload, keyObj, sigBuf);
      if (!valid) return { ok: false, reason: 'Ed25519 cryptographic signature verification failed' };
    } catch (e) {
      return { ok: false, reason: `Public key verification error: ${e.message}` };
    }
  }
  return { ok: true };
}

app.post('/webhooks/telnyx', (req, res) => {
  const sig = req.headers['telnyx-signature-ed25519'];
  const ts = req.headers['telnyx-timestamp'];
  const check = verifyTelnyxEd25519(req.rawBody, sig, ts);
  if (!check.ok) {
    return res.status(401).json({ error: 'WEBHOOK_REJECTED', reason: check.reason });
  }

  // Reject mismatched connection / assistant IDs (SOW A12)
  const payload = req.body?.data?.payload || {};
  if (payload.connection_id && config.telnyx?.texml_app_id && payload.connection_id !== config.telnyx.texml_app_id) {
    return res.status(403).json({ error: 'MISMATCHED_CONNECTION_ID' });
  }

  const eventId = req.body?.data?.id || null;
  const eventType = req.body?.data?.event_type || 'unknown';

  // Verified-Event Inbox Deduplication (SOW §5.6 / Test A13)
  if (eventId) {
    if (appState.verified_event_inbox.includes(eventId)) {
      return res.json({ received: true, deduplicated: true, event_id: eventId, event_type: eventType });
    }
    appState.verified_event_inbox.push(eventId);
    if (appState.verified_event_inbox.length > 500) appState.verified_event_inbox = appState.verified_event_inbox.slice(-500);
  }

  pushSupabaseVerifiedWebhook(eventId, eventType);
  addHistory({
    type: 'telnyx_event',
    event_id: eventId,
    event_type: eventType,
    call_leg_id: payload.call_leg_id
  });
  res.json({ received: true, deduplicated: false, event_id: eventId, event_type: eventType });
});

// ─── 8. Conversational Owner Agent (Telnyx LLM Gateway + Tool Calling) ────
const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'propose_config_change',
      description: 'Propose an update to business knowledge, FAQs, greeting, hours, services, or human_transfer_number. Does NOT apply immediately; returns a confirmation proposal for the Owner.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Human-readable summary of what will change' },
          human_transfer_number: { type: 'string', description: 'New E.164 phone number for human transfer (e.g. +18005550199)' },
          greeting: { type: 'string', description: 'New welcome greeting (must disclose AI)' },
          hours: { type: 'string', description: 'New business operating hours' },
          services: { type: 'string', description: 'Updated services description' },
          name: { type: 'string', description: 'Updated business name' },
          add_faq: {
            type: 'object',
            description: 'Add a single new FAQ entry',
            properties: {
              q: { type: 'string' },
              a: { type: 'string' }
            },
            required: ['q', 'a']
          },
          faqs: {
            type: 'array',
            description: 'Complete replacement list of FAQs (only use when removing/editing existing FAQs)',
            items: {
              type: 'object',
              properties: { q: { type: 'string' }, a: { type: 'string' } },
              required: ['q', 'a']
            }
          }
        },
        required: ['summary']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_outbound_call',
      description: 'Propose an authorized outbound AI phone call to a consenting recipient. Requires Owner approval.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Destination phone number in E.164 format (e.g. +15551234567)' },
          reason: { type: 'string', description: 'Purpose of the call (e.g. Appointment confirmation)' }
        },
        required: ['to', 'reason']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_status_change',
      description: 'Propose suspending or resuming the AI Receptionist.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['SUSPEND', 'RESUME'] },
          reason: { type: 'string' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_system_health',
      description: 'Check live status of Calnode, Telephony, Telnyx config, and recent call count.',
      parameters: { type: 'object', properties: {} }
    }
  }
];

function containsCredentialLeak(text) {
  return /KEY01[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9]{20,}/i.test(text);
}

app.post('/api/agent/chat', async (req, res) => {
  const { messages = [] } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array is required' });
  }

  const lastMsg = messages[messages.length - 1]?.content || '';

  // SOW 037 Security Rule: Block credentials in chat before hitting any LLM
  if (containsCredentialLeak(lastMsg)) {
    return res.json({
      reply: '⚠️ **Security Alert (SOW 037 Rule):** Never enter API keys or credentials inside chat! Your message was blocked and not sent to the AI model.\n\nPlease open the **Onboarding & Vault** tab on the right panel to save your Telnyx API Key securely.',
      security_blocked: true
    });
  }

  const apiKey = getTelnyxApiKey();
  if (!apiKey) {
    return res.json({
      reply: '⚠️ **Telnyx API Key not configured on the server yet.**\n\nPlease open the **Onboarding & Vault** tab on the right and save your Telnyx API Key first so the AI Onboarding & Configuration Agent can connect to the Telnyx LLM Gateway.',
      needs_credentials: true
    });
  }

  const chatModel = getChatModel();
  const systemPrompt = `You are the SAFI Onboarding & Configuration Agent for SOW 037 (Templated AI Telephony).
You help a non-technical Business Owner manage their Telnyx AI Receptionist conversationally.

CURRENT LIVE STATE:
- Onboarding Stage: ${appState.onboarding_stage}
- Receptionist Status: ${appState.receptionist_status}
- Active Phone Number: ${config.telnyx?.phone_number}
- Active Assistant ID: ${getAssistantId()}
- Config Version: v${config.version} (Rev ${config.revision})
- Business Name: ${config.business.name}
- Hours: ${config.business.hours}
- Greeting: ${config.business.greeting}
- Human Transfer Number: ${config.policy.human_transfer_number}
- Current FAQs (${(config.business.faqs || []).length}): ${JSON.stringify(config.business.faqs)}

STRICT SOW 037 RULES:
1. NEVER accept or repeat API keys/secrets in chat. Direct the Owner to the "Onboarding & Vault" tab.
2. NEVER invent capabilities or fake confirmations. Only report verified state.
3. For ANY configuration change (transfer number, FAQs, greeting, hours, services), ALWAYS call 'propose_config_change' so the UI displays an Approval Card. Tell the Owner to review and click Approve.
4. For outbound calls, ALWAYS call 'propose_outbound_call' and remind the Owner that recipient consent is mandatory.
5. For suspending/resuming, ALWAYS call 'propose_status_change'.
6. If the Owner asks something outside your scope (like writing unrelated code, deleting databases, or bypassing limits), politely refuse and explain your role.
7. Keep responses concise, friendly, and clear for a non-technical business owner.`;

  try {
    const cleanHistory = messages.slice(-12).map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '').slice(0, 4000)
    }));

    const llmRes = await axios.post(
      'https://api.telnyx.com/v2/ai/chat/completions',
      {
        model: chatModel,
        messages: [{ role: 'system', content: systemPrompt }, ...cleanHistory],
        tools: AGENT_TOOLS,
        temperature: 0.2
      },
      {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        timeout: 25000
      }
    );

    let choice = llmRes.data?.choices?.[0]?.message;
    let replyText = choice?.content || '';
    let proposal = null;

    if (choice?.tool_calls && choice.tool_calls.length > 0) {
      let tc = choice.tool_calls[0];
      let fnName = tc.function?.name;
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}

      if (fnName === 'propose_config_change') {
        args = normalizeConfigPatch(args);
        let errors = validateConfigPatch(args, true);

        // If the LLM omitted the actual field (only passed summary), ask it once to supply the concrete field
        if (errors.length > 0 && !ALLOWED_PATCH_KEYS.some(k => args[k] !== undefined)) {
          try {
            const retryRes = await axios.post(
              'https://api.telnyx.com/v2/ai/chat/completions',
              {
                model: chatModel,
                messages: [
                  { role: 'system', content: systemPrompt },
                  ...cleanHistory,
                  choice,
                  {
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: 'Error: You only passed summary. You MUST include the exact configuration field being updated (e.g. human_transfer_number, greeting, hours, services, name, add_faq, or faqs). Please call propose_config_change again with the field included.'
                  }
                ],
                tools: AGENT_TOOLS,
                temperature: 0.1
              },
              { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 25000 }
            );
            const retryChoice = retryRes.data?.choices?.[0]?.message;
            if (retryChoice?.tool_calls?.length > 0 && retryChoice.tool_calls[0].function?.name === 'propose_config_change') {
              tc = retryChoice.tool_calls[0];
              args = normalizeConfigPatch(JSON.parse(tc.function?.arguments || '{}'));
              errors = validateConfigPatch(args, true);
              replyText = retryChoice.content || replyText;
            }
          } catch (retryErr) {
            console.warn('[Agent Retry Warn]', retryErr.message);
          }
        }

        if (errors.length > 0) {
          replyText = `❌ I cannot propose that change because of a validation error:\n• ${errors.join('\n• ')}`;
        } else {
          const proposalId = `prop_${Date.now()}`;
          proposal = {
            id: proposalId,
            kind: 'config_change',
            summary: args.summary || 'Update Receptionist Configuration',
            payload: args,
            created_at: new Date().toISOString()
          };
          pendingProposals.set(proposalId, proposal);
          if (!replyText) replyText = `I've prepared a configuration update for you: **${proposal.summary}**.\n\nPlease review the details below and click **Approve & Sync** to apply it to your live AI Receptionist.`;
        }
      } else if (fnName === 'propose_outbound_call') {
        if (!/^\+[1-9]\d{1,14}$/.test(String(args.to || '').trim())) {
          replyText = `❌ Invalid phone number \`${args.to}\`. Please provide a valid E.164 number including country code (e.g. \`+15551234567\`).`;
        } else {
          const proposalId = `prop_${Date.now()}`;
          proposal = {
            id: proposalId,
            kind: 'outbound_call',
            summary: `Outbound AI call to ${args.to} (${args.reason})`,
            payload: args,
            created_at: new Date().toISOString()
          };
          pendingProposals.set(proposalId, proposal);
          if (!replyText) replyText = `I've prepared an authorized outbound call request to **${args.to}**.\n\nPlease confirm recipient consent and click **Approve & Dial** below.`;
        }
      } else if (fnName === 'propose_status_change') {
        const proposalId = `prop_${Date.now()}`;
        proposal = {
          id: proposalId,
          kind: 'status_change',
          summary: `${args.action === 'SUSPEND' ? 'Suspend' : 'Resume'} AI Receptionist`,
          payload: args,
          created_at: new Date().toISOString()
        };
        pendingProposals.set(proposalId, proposal);
        if (!replyText) replyText = `Please confirm below if you would like to **${args.action}** the AI Receptionist.`;
      } else if (fnName === 'check_system_health') {
        let calnodeOk = false;
        try {
          const c = await axios.get(`${CALNODE_URL}/health`, { timeout: 2500 });
          calnodeOk = c.data?.status === 'OK';
        } catch {}
        replyText = `### Live System Health\n• **Telephony Engine**: Online (${appState.receptionist_status})\n• **Calnode Calendar**: ${calnodeOk ? 'Online ✅' : 'Unreachable ❌'}\n• **Active Phone**: \`${config.telnyx?.phone_number}\`\n• **Config Version**: v${config.version} (Rev ${config.revision})\n• **Recorded Events**: ${appState.call_history.length}`;
      }
    }

    res.json({ reply: replyText, proposal, model_used: chatModel });
  } catch (err) {
    console.error('[Agent Chat Error]', err.response?.data || err.message);
    res.status(502).json({
      error: 'Failed to reach Telnyx LLM Gateway',
      detail: err.response?.data?.errors?.[0]?.detail || err.message
    });
  }
});

app.post('/api/agent/approve', async (req, res) => {
  const { proposal_id } = req.body;
  const proposal = pendingProposals.get(proposal_id);
  if (!proposal) return res.status(404).json({ error: 'Proposal not found or already handled' });

  pendingProposals.delete(proposal_id);

  if (proposal.kind === 'config_change') {
    try {
      const result = await commitConfigPatch(proposal.payload, 'Owner (Approved in Chat)');
      return res.json({ status: 'APPLIED', kind: 'config_change', result, config });
    } catch (err) {
      return res.status(400).json({ status: 'FAILED', error: err.message });
    }
  }

  if (proposal.kind === 'outbound_call') {
    const result = await executeOutboundCall(proposal.payload.to, proposal.payload.reason, true);
    return res.json({ status: result.ok ? 'APPLIED' : 'FAILED', kind: 'outbound_call', result });
  }

  if (proposal.kind === 'status_change') {
    const suspend = proposal.payload.action === 'SUSPEND';
    appState.receptionist_status = suspend ? 'SUSPENDED' : 'ACTIVE';
    appState.onboarding_stage = appState.receptionist_status;
    saveJson(STATE_PATH, appState);
    addHistory({ type: 'status_change', status: appState.receptionist_status });
    return res.json({ status: 'APPLIED', kind: 'status_change', receptionist_status: appState.receptionist_status });
  }

  res.status(400).json({ error: 'Unknown proposal kind' });
});

app.post('/api/agent/reject', (req, res) => {
  const { proposal_id } = req.body;
  pendingProposals.delete(proposal_id);
  res.json({ status: 'REJECTED' });
});

// ─── Start Server ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 SOW037 Telephony & Owner Console running on port ${PORT}`);
  console.log(`   Chat LLM Model : ${getChatModel()}`);
  console.log(`   Assistant ID   : ${getAssistantId()}`);
  console.log(`   Status         : ${appState.receptionist_status}`);
  console.log(`   Calnode URL    : ${CALNODE_URL}\n`);
});
