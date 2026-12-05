'use strict';
/**
 * SAFI SOW 037 — Office telephony service (127.0.0.1:3000, published by Caddy)
 *
 *  Provider paths (no Owner login; each checks its own proof):
 *    /texml/*           Telnyx TeXML (inbound routing, transfer + fallback)
 *    /tools/*           Telnyx Assistant webhook tools   (X-Tool-Secret header)
 *    /webhooks/telnyx   signed Telnyx events             (Ed25519, 300 s window)
 *    /mcp               MCP adapter                      (Bearer: owner token or tool secret)
 *    /health            dependency summary (booleans only)
 *  Owner paths (/api/*, Owner session required) + the assistant-ui app at /.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

const settingsMod = require('./lib/settings');
const db = require('./lib/db');
const history = require('./lib/history');
const auth = require('./lib/auth');
const registry = require('./lib/registry');
const { create: createDelivery } = require('./lib/delivery');
const { create: createTelnyx, verifyWebhook } = require('./lib/telnyx');
const { create: createN8n } = require('./lib/n8n');
const { create: createLlm } = require('./lib/llm');
const { create: createOffice, OfficeError } = require('./lib/office');
const { create: createAgent } = require('./lib/agent');
const mcp = require('./lib/mcp');

const settings = settingsMod.load({ strict: true });
db.connect(settings.dbUrl);

const telnyx = createTelnyx(settings);
const n8n = createN8n(settings);
const llm = createLlm(settings);
const office = createOffice({ settings, telnyx, n8n, llm });
const agent = createAgent({ office, llm });
const delivery = createDelivery(settings);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '64kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: '512kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const xml = (res, body) => res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n${body}\n</Response>`);
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function requireTexml(req, res, next) {
  if (settings.texmlSecret && !safeEqual(req.query?.token, settings.texmlSecret)) {
    return res.status(401).type('text/plain').send('Unauthorized');
  }
  next();
}
function checkRate(map, key, max, windowMs) {
  const now = Date.now();
  if (map.size > 500) { for (const [k, v] of map) if (now - v.since > windowMs) map.delete(k); }
  const rec = map.get(key) || { n: 0, since: now };
  if (now - rec.since > windowMs) { rec.n = 0; rec.since = now; }
  if (rec.n >= max) return false;
  rec.n += 1; map.set(key, rec);
  return true;
}

// ─── Health ─────────────────────────────────────────────────────────────────
let healthCache = { at: 0, deps: null };
app.get('/health', ah(async (_req, res) => {
  if (Date.now() - healthCache.at > 30000) healthCache = { at: Date.now(), deps: await office.health(delivery) };
  const deps = healthCache.deps;
  const ok = deps.supabase && deps.n8n && deps.litellm && deps.nats && deps.calnode;
  res.status(ok ? 200 : 503).json({ status: ok ? 'OK' : 'DEGRADED', service: 'safi-sow037-telephony', deps });
}));

// ─── TeXML: inbound routing + transfer with fallback ────────────────────────
app.all('/texml/inbound', requireTexml, ah(async (req, res) => {
  const p = { ...req.query, ...req.body };
  if (!p.CallSid && !p.call_control_id) return res.status(400).type('text/plain').send('Missing CallSid');
  const d = await office.inboundDecision({ callSid: p.CallSid || p.call_control_id, from: p.From });
  if (!d.allowed) {
    return xml(res, '  <Say>Thank you for calling. Our assistant is not available right now. Please call again later. Goodbye.</Say>\n  <Hangup/>');
  }
  xml(res, `  <Connect>\n    <AIAssistant id="${esc(d.assistantId)}" />\n  </Connect>\n  <Hangup/>`);
}));

app.all('/texml/transfer', requireTexml, ah(async (_req, res) => {
  const inst = await registry.instanceByAssistant(settings.telnyx.assistantId);
  const target = inst?.config_json?.policy?.human_transfer_number || settings.telnyx.humanPhone;
  const qs = settings.texmlSecret ? `?token=${encodeURIComponent(settings.texmlSecret)}` : '';
  xml(res, `  <Say>Connecting you to a person now. Please hold.</Say>\n  <Dial timeout="20" action="${esc(settings.publicBaseUrl)}/texml/transfer-result${qs}">${esc(target)}</Dial>`);
}));

app.all('/texml/transfer-result', requireTexml, ah(async (req, res) => {
  const p = { ...req.query, ...req.body };
  const status = String(p.DialCallStatus || p.DialStatus || '').toLowerCase();
  const inst = await registry.instanceByAssistant(settings.telnyx.assistantId);
  const ok = status === 'completed' || status === 'answered';
  if (inst) {
    await db.tx((c) => history.admit(c, {
      instanceGuid: inst.instance_guid,
      eventType: ok ? 'transfer_completed' : 'transfer_failed',
      payload: { dial_status: status || 'unknown', call: p.CallSid || null },
      idempotencyKey: p.CallSid ? `transfer:${p.CallSid}` : null,
    }));
  }
  if (ok) return xml(res, '  <Hangup/>');
  xml(res, '  <Say>Sorry, nobody is available to take your call right now. We have noted your call and will get back to you during business hours. Goodbye.</Say>\n  <Hangup/>');
}));

// ─── Voice tools (Telnyx Assistant webhook tools) ───────────────────────────
function requireToolSecret(req, res, next) {
  if (!safeEqual(req.headers['x-tool-secret'], settings.toolSecret)) return res.status(401).json({ error: 'UNAUTHORIZED_TOOL_CALL' });
  next();
}
const toolArgs = (req) => ({ ...req.query, ...(req.body || {}) });

app.all('/tools/business-info', requireToolSecret, ah(async (_req, res) => res.json(await office.businessInfo())));
app.all('/tools/slots', requireToolSecret, ah(async (req, res) => res.json(await office.availableSlots(toolArgs(req)))));
app.post('/tools/book', requireToolSecret, ah(async (req, res) => res.json(await office.createBooking(toolArgs(req)))));
app.post('/tools/opt-out', requireToolSecret, ah(async (req, res) => res.json(await office.voiceOptOut(toolArgs(req)))));

// ─── Signed Telnyx events ───────────────────────────────────────────────────
app.post('/webhooks/telnyx', ah(async (req, res) => {
  const check = verifyWebhook(settings.telnyx.publicKey, req.rawBody, req.headers['telnyx-signature-ed25519'], req.headers['telnyx-timestamp']);
  if (!check.ok) return res.status(401).json({ error: 'WEBHOOK_REJECTED', reason: check.reason });
  const body = req.body || {};
  const connId = body.data?.payload?.connection_id ?? body.ConnectionId ?? body.ApplicationSid;
  if (connId && String(connId) !== String(settings.telnyx.texmlAppId)) {
    return res.status(403).json({ error: 'WRONG_ACCOUNT', reason: 'event is for a different connection' });
  }
  res.json(await office.processProviderEvent(body, { eventId: req.headers['x-request-id'] }));
}));

// ─── MCP adapter ────────────────────────────────────────────────────────────
const mcpLimits = new Map();
app.post('/mcp', (req, res, next) => checkRate(mcpLimits, req.ip || 'x', 60, 60 * 1000) ? next() : res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests' }, id: null }), ah(mcp.handler({ settings, office })));
app.all('/mcp', (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

// ─── Owner API ──────────────────────────────────────────────────────────────
const loginAttempts = new Map();
const chatLimits = new Map();
app.post('/api/auth/login', ah(async (req, res) => {
  const ip = req.ip || 'x';
  const rec = loginAttempts.get(ip);
  if (rec && Date.now() - rec.since <= 10 * 60 * 1000 && rec.n >= 10) return res.status(429).json({ error: 'TOO_MANY_ATTEMPTS', message: 'wait 10 minutes' });
  const r = await auth.login(settings.sessionSecret, req.body?.email, req.body?.password);
  if (!r) { checkRate(loginAttempts, ip, 100, 10 * 60 * 1000); return res.status(401).json({ error: 'BAD_LOGIN' }); }
  loginAttempts.delete(ip);
  res.setHeader('Set-Cookie', `safi_owner=${encodeURIComponent(r.token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`);
  // Token also returned for API/MCP clients; the browser app relies on the HttpOnly cookie.
  res.json({ owner_guid: r.owner_guid, email: r.email, expires_at: r.expires_at, token: r.token });
}));

const owner = auth.requireOwner(settings.sessionSecret);

app.post('/api/auth/logout', owner, ah(async (req, res) => {
  await auth.logout(req.owner.owner_guid);
  res.setHeader('Set-Cookie', 'safi_owner=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
  res.json({ signed_out: true });
}));

app.get('/api/me', owner, ah(async (req, res) => {
  res.json({ owner: req.owner, instances: await registry.instancesForOwner(req.owner.owner_guid) });
}));

const I = (fn) => [owner, ah(async (req, res) => res.json(await fn(req.owner.owner_guid, req.params.id, req)))];

app.post('/api/instances', ...I((o, _id, req) => office.createInstanceFor(o, req.body || {})));
app.get('/api/instances/:id/status', ...I((o, id) => office.getStatus(o, id)));
app.post('/api/instances/:id/onboarding/advance', ...I((o, id, req) => office.advanceOnboarding(o, id, { expectedRevision: req.body?.expected_revision, acknowledge: req.body?.acknowledge === true })));
app.post('/api/instances/:id/activate', ...I((o, id, req) => office.activateInstance(o, id, { expectedRevision: req.body?.expected_revision })));
app.post('/api/instances/:id/chat', ...I((o, id, req) => {
  if (!checkRate(chatLimits, o, 30, 60 * 1000)) throw new OfficeError('RATE_LIMITED', 'too many chat messages; wait a minute', 429);
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  if (!messages.length) throw new OfficeError('NO_MESSAGES', 'messages are required');
  return agent.chat(req.owner, id, messages);
}));
app.post('/api/instances/:id/cards/act', ...I((_o, id, req) => agent.act(req.owner, id, req.body || {})));
app.get('/api/instances/:id/revisions', ...I(async (o, id) => { await office.getStatus(o, id); return { revisions: await require('./lib/revisions').list(id) }; }));
app.post('/api/instances/:id/revisions', ...I((o, id, req) => office.proposeRevision(o, id, req.body?.change || {})));
app.post('/api/instances/:id/revisions/:rev/verify', ...I((o, id, req) => office.verifyRevision(o, id, Number(req.params.rev))));
app.post('/api/instances/:id/revisions/:rev/activate', ...I((o, id, req) => office.activateRevision(o, id, Number(req.params.rev))));
app.post('/api/instances/:id/revisions/:rev/reject', ...I((o, id, req) => office.rejectRevision(o, id, Number(req.params.rev))));
app.post('/api/instances/:id/suspend', ...I((o, id, req) => office.suspend(o, id, req.body?.reason)));
app.post('/api/instances/:id/resume', ...I((o, id) => office.resume(o, id)));
app.get('/api/instances/:id/outbound', ...I((o, id) => office.listOutbound(o, id)));
app.post('/api/instances/:id/consents', ...I((o, id, req) => office.recordConsent(o, id, req.body || {})));
app.delete('/api/instances/:id/consents/:cid', ...I((o, id, req) => office.revokeConsent(o, id, req.params.cid)));
app.post('/api/instances/:id/outbound', ...I((o, id, req) => office.requestOutbound(o, id, req.body || {})));
app.post('/api/instances/:id/outbound/:aid/approve', ...I((o, id, req) => office.approveOutbound(o, id, req.params.aid)));
app.post('/api/instances/:id/outbound/:aid/revoke', ...I((o, id, req) => office.revokeOutbound(o, id, req.params.aid)));
app.post('/api/instances/:id/opt-outs', ...I((o, id, req) => office.optOutByOwner(o, id, req.body?.phone)));
app.get('/api/instances/:id/history', ...I((o, id, req) => office.callHistory(o, id, Math.min(Number(req.query.limit) || 50, 200))));

// Authorized replay path (A13): re-submits a captured, correctly signed event.
// Freshness is not checked (it is old by design); signature and dedupe still are.
app.post('/api/instances/:id/replay', ...I(async (o, id, req) => {
  await office.getStatus(o, id);
  const raw = Buffer.from(String(req.body?.raw_body || ''), 'utf8');
  const check = verifyWebhook(settings.telnyx.publicKey, raw, req.body?.signature, req.body?.timestamp, null);
  if (!check.ok) throw new OfficeError('REPLAY_REJECTED', check.reason, 401);
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { throw new OfficeError('REPLAY_REJECTED', 'raw_body is not JSON', 400); }
  return office.processProviderEvent(event, { replay: true });
}));

// ─── assistant-ui Owner app ─────────────────────────────────────────────────
const uiDir = path.join(__dirname, '..', 'owner-ui', 'dist');
if (fs.existsSync(uiDir)) {
  app.use(express.static(uiDir, { index: 'index.html', maxAge: '1h' }));
  app.get(/^\/(?!api\/|tools\/|texml\/|webhooks\/|mcp).*/, (_req, res) => res.sendFile(path.join(uiDir, 'index.html')));
} else {
  app.get('/', (_req, res) => res.type('text').send('Owner UI not built. Run: cd owner-ui && npm ci && npm run build'));
}

// ─── Errors ─────────────────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  if (err instanceof OfficeError) return res.status(err.status || 400).json({ error: err.code, message: err.message, ...(err.verification ? { verification: err.verification } : {}) });
  if (err?.status && err.status < 500) return res.status(err.status).json({ error: 'REQUEST_FAILED', message: err.message });
  console.error('[error]', err?.stack || err);
  res.status(500).json({ error: 'INTERNAL', message: 'internal error' });
});

// ─── Start ──────────────────────────────────────────────────────────────────
history.startDispatcher(delivery);
const server = app.listen(settings.port, '127.0.0.1', () => {
  console.log(`SAFI SOW 037 telephony listening on 127.0.0.1:${settings.port}`);
  console.log(`  model gateway : ${settings.litellm.url} (${settings.litellm.model})`);
  console.log(`  assistant     : ${settings.telnyx.assistantId}`);
});

function shutdown() {
  history.stopDispatcher();
  server.close(() => { delivery.close().catch(() => {}); db.close().then(() => process.exit(0)); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { app };
