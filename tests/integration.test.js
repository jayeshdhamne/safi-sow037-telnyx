#!/usr/bin/env node
'use strict';
/**
 * Integration tests: the real service (telephony/index.js) + real PostgreSQL,
 * with small stand-in servers for Telnyx, n8n (-> Calnode) and LiteLLM.
 * They prove the rules (A02, A04, A05, A07/A08, A11, A12, A13, A15 logic).
 * They do NOT replace the live PSTN drill: real calls are still required.
 *
 *   TEST_DB_URL=postgres://postgres@127.0.0.1:55432/sow_test node tests/integration.test.js
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');

const TP = path.join(__dirname, '..', 'telephony', 'node_modules');
const { Client } = require(path.join(TP, 'pg'));
const axios = require(path.join(TP, 'axios'));

const DB = process.env.TEST_DB_URL;
if (!DB) { console.error('Set TEST_DB_URL to an EMPTY test database'); process.exit(2); }

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  PASS ${name}`); passed++; } catch (e) { console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); failed++; }
}

function listen(handler) {
  return new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
}
function readBody(req) {
  return new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

(async () => {
  // ─── reset test DB ──────────────────────────────────────────────────────
  const admin = new Client({ connectionString: DB });
  await admin.connect();
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();

  // ─── stand-ins ──────────────────────────────────────────────────────────
  const ed = crypto.generateKeyPairSync('ed25519');
  const pubRaw = ed.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  const signEvt = (body, ts) => crypto.sign(null, Buffer.from(`${ts}|${body}`), ed.privateKey).toString('base64');

  const calls = { assistantUpdates: 0, dials: [], books: new Map(), bookCalls: 0 };
  const telnyx = await listen(async (req, res) => {
    const body = await readBody(req);
    if (req.url.startsWith('/balance')) return json(res, 200, { data: { balance: '4.65', currency: 'USD' } });
    if (req.url.startsWith('/phone_numbers')) return json(res, 200, { data: [{ phone_number: '+13203724031', status: 'active', connection_id: '3104801469388293832' }] });
    if (req.url.startsWith('/texml_applications/')) return json(res, 200, { data: { voice_url: 'x', outbound: { outbound_voice_profile_id: '3084277075859735605' } } });
    if (req.url.startsWith('/ai/assistants/') && req.method === 'POST') { calls.assistantUpdates++; JSON.parse(body); return json(res, 200, { data: {} }); }
    if (req.url.startsWith('/ai/conversations')) return json(res, 200, { data: [] });
    json(res, 404, { errors: [{ detail: 'not found' }] });
  });
  const SECRET = 'n8n-test-secret';
  const taken = new Set();
  const n8n = await listen(async (req, res) => {
    if (req.url === '/healthz') return json(res, 200, { status: 'ok' });
    if (req.headers['x-webhook-secret'] !== SECRET) return json(res, 401, { error: 'bad secret' });
    const b = JSON.parse((await readBody(req)) || '{}');
    if (req.url === '/webhook/safi-slots') return json(res, 200, { slots: [{ start: '2026-12-08T15:00:00Z' }, { start: '2026-12-08T15:30:00Z' }, { start: '2026-12-08T16:00:00Z' }] });
    if (req.url === '/webhook/safi-book') {
      calls.bookCalls++;
      if (calls.books.has(b.idempotency_key)) return json(res, 200, { ok: true, replayed: true, booking: calls.books.get(b.idempotency_key) });
      if (taken.has(b.start_at)) return json(res, 409, { error: 'this slot is no longer available' });
      if (b.start_at === '2026-12-08T17:00:00Z') return json(res, 502, { error: 'calnode down' });
      const booking = { id: `bk_${calls.books.size + 1}`, start_at: b.start_at, status: 'confirmed' };
      calls.books.set(b.idempotency_key, booking); taken.add(b.start_at);
      return json(res, 201, { ok: true, booking });
    }
    if (req.url === '/webhook/safi-outbound') { calls.dials.push(b); return json(res, 200, { ok: true, provider_call_id: `v3:call_${calls.dials.length}` }); }
    json(res, 404, {});
  });
  let llmMode = 'good';
  const litellm = await listen(async (req, res) => {
    if (req.url === '/health/liveliness') return json(res, 200, 'I\'m alive!');
    const b = JSON.parse(await readBody(req));
    if (llmMode === 'down') return json(res, 500, { error: { message: 'gateway down' } });
    const sys = b.messages[0].content;
    const q = b.messages[b.messages.length - 1].content;
    let answer = 'I do not have verified information on that.';
    const m = sys.match(new RegExp(`Q: ${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\s+A: (.*)`));
    if (m) answer = m[1];
    else if (/hours/i.test(q)) answer = (sys.match(/- Hours: (.*)/) || [])[1] || answer;
    json(res, 200, { choices: [{ message: { role: 'assistant', content: answer } }] });
  });

  const port = 39000 + Math.floor(Math.random() * 1000);
  const env = {
    ...process.env,
    PORT: String(port), PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    SUPABASE_DB_URL: DB, SESSION_SECRET: 's'.repeat(64), VOICE_TOOL_SECRET: 'tool-secret-123', TEXML_SECRET: '',
    TELNYX_API_KEY: 'KEY_TEST', TELNYX_PUBLIC_KEY: pubRaw, TELNYX_ASSISTANT_ID: 'assistant-test-1', TELNYX_BACKUP_ASSISTANT_ID: 'assistant-test-2',
    TELNYX_TEXML_APP_ID: '3104801469388293832', TELNYX_PHONE_NUMBER: '+13203724031', HUMAN_PHONE: '+13466483411',
    TELNYX_API_BASE: `http://127.0.0.1:${telnyx.address().port}`,
    N8N_BASE_URL: `http://127.0.0.1:${n8n.address().port}`, N8N_WEBHOOK_SECRET: SECRET,
    LITELLM_URL: `http://127.0.0.1:${litellm.address().port}`, LITELLM_APP_KEY: 'sk-test', CALNODE_URL: 'http://127.0.0.1:9',
    NATS_URL: 'nats://127.0.0.1:9', S3_BUCKET: 'test-bucket', OUTBOUND_MAX_ATTEMPTS: '3', OUTBOUND_MAX_PER_DAY: '3',
  };
  const root = path.join(__dirname, '..');
  const run = (args, extra = {}) => new Promise((resolve, reject) => {
    const p = spawn('node', args, { cwd: root, env: { ...env, ...extra } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${args.join(' ')} exited ${code}: ${out}`))));
  });

  await run(['scripts/db-migrate.js']);
  await run(['scripts/create-owner.js', 'owner@test.local', 'Owner One'], { OWNER_PASSWORD: 'correct-horse-1' });
  await run(['scripts/create-owner.js', 'other@test.local', 'Owner Two'], { OWNER_PASSWORD: 'correct-horse-2' });
  const boot = await run(['scripts/bootstrap.js', 'owner@test.local']);

  const svc = spawn('node', ['telephony/index.js'], { cwd: root, env });
  let svcLog = ''; svc.stdout.on('data', (d) => { svcLog += d; }); svc.stderr.on('data', (d) => { svcLog += d; });
  const api = axios.create({ baseURL: `http://127.0.0.1:${port}`, validateStatus: () => true });
  for (let i = 0; i < 50; i++) { try { await api.get('/api/me'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }

  const pg = new Client({ connectionString: DB }); await pg.connect();
  const login = async (email, password) => (await api.post('/api/auth/login', { email, password })).data;
  const as = (tok) => ({ headers: { Authorization: `Bearer ${tok}` } });

  const o1 = await login('owner@test.local', 'correct-horse-1');
  const o2 = await login('other@test.local', 'correct-horse-2');
  const me = (await api.get('/api/me', as(o1.token))).data;
  if (!me.instances) { console.log('ME', JSON.stringify(me), 'O1', JSON.stringify(o1)); console.log(svcLog); process.exit(1); }
  const inst = me.instances.find((i) => i.provider_assistant_id === 'assistant-test-1').instance_guid;
  const tool = { headers: { 'X-Tool-Secret': 'tool-secret-123' } };

  console.log('\nSOW 037 integration tests (real service + PostgreSQL, stand-in providers)\n');

  await t('A02 bootstrap: template registered once, two separate instances from it', async () => {
    assert.match(boot, /Template urn:safi:template:telephone-agent:root:v1/);
    assert.strictEqual(me.instances.length, 2);
    assert.notStrictEqual(me.instances[0].instance_guid, me.instances[1].instance_guid);
    const again = await run(['scripts/bootstrap.js', 'owner@test.local']);
    assert.match(again, /already registered, unchanged/);
  });

  await t('A02 template is immutable in the database', async () => {
    await assert.rejects(pg.query(`UPDATE registered_templates SET version = 'x'`), /immutable/);
  });

  const tpl = (await pg.query('SELECT template_guid FROM registered_templates')).rows[0].template_guid;
  const office = (await pg.query('SELECT office_guid FROM offices')).rows[0].office_guid;
  const newInst = (tok, extra = {}) => api.post('/api/instances', { office_guid: office, template_guid: tpl, assistant_id: `assistant-x-${crypto.randomUUID()}`, texml_app_id: '1', phone_number: '+13203724031', ...extra }, as(tok));

  await t('A02 rejects duplicate registration of the same provider Assistant', async () => {
    const r = await newInst(o1.token, { assistant_id: 'assistant-test-1' });
    assert.strictEqual(r.status, 409); assert.strictEqual(r.data.error, 'DUPLICATE_REGISTRATION');
  });
  await t('A02 rejects another Owner creating an instance in this Office', async () => {
    const r = await newInst(o2.token);
    assert.strictEqual(r.status, 403); assert.strictEqual(r.data.error, 'CROSS_OWNER_DENIED');
  });
  await t('A02 rejects a missing binding source', async () => {
    const r = await newInst(o1.token, { bindings: [{ target: '/business/timezone', source: '/Business/NoSuchField' }] });
    assert.strictEqual(r.status, 400); assert.strictEqual(r.data.error, 'BINDING_REJECTED');
  });
  await t('A02 rejects a document that breaks the template schema', async () => {
    const r = await newInst(o1.token, { policy: { recording: 'yes please' } });
    assert.strictEqual(r.status, 400); assert.strictEqual(r.data.error, 'SCHEMA_REJECTED');
  });

  await t('A04 another Owner cannot read or move this instance', async () => {
    const r = await api.get(`/api/instances/${inst}/status`, as(o2.token));
    assert.strictEqual(r.status, 403);
    const r2 = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: 1 }, as(o2.token));
    assert.strictEqual(r2.status, 403);
  });

  let st = (await api.get(`/api/instances/${inst}/status`, as(o1.token))).data;
  await t('A03/A04 onboarding walks the steps and pauses at AWAITING_OWNER for fees/consent', async () => {
    let r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: st.onboarding.revision }, as(o1.token));
    assert.strictEqual(r.data.result, 'STARTED');
    r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: r.data.onboarding.revision }, as(o1.token));
    assert.strictEqual(r.data.step, 'connect_telnyx'); assert.strictEqual(r.data.result, 'STEP_DONE');
    r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: r.data.onboarding.revision }, as(o1.token));
    assert.strictEqual(r.data.result, 'AWAITING_OWNER'); assert.match(r.data.fees, /Telnyx/);
    st = (await api.get(`/api/instances/${inst}/status`, as(o1.token))).data;
    assert.strictEqual(st.onboarding.stage, 'AWAITING_OWNER');
  });

  await t('A04 sign out ends the session; old token refused; sign in again works', async () => {
    const out = await api.post('/api/auth/logout', {}, as(o1.token));
    assert.strictEqual(out.status, 200);
    assert.strictEqual((await api.get('/api/me', as(o1.token))).status, 401);
  });

  // restart the service (simulates n8n/onboarding service restart)
  svc.kill('SIGTERM'); await new Promise((r) => svc.on('close', r));
  const svc2 = spawn('node', ['telephony/index.js'], { cwd: root, env });
  svc2.stderr.on('data', (d) => { svcLog += d; });
  for (let i = 0; i < 50; i++) { try { await api.get('/api/me'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  const o1b = await login('owner@test.local', 'correct-horse-1');

  await t('A04 after restart + re-sign-in, onboarding resumes at the exact pending step', async () => {
    const s = (await api.get(`/api/instances/${inst}/status`, as(o1b.token))).data;
    assert.strictEqual(s.onboarding.stage, 'AWAITING_OWNER');
    assert.strictEqual(s.onboarding.pending_step, 'fees_and_consent');
    st = s;
  });

  await t('A04 a stale onboarding revision is refused', async () => {
    const r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: st.onboarding.revision - 1, acknowledge: true }, as(o1b.token));
    assert.strictEqual(r.status, 409); assert.strictEqual(r.data.error, 'STALE_REVISION');
  });

  await t('A03 onboarding completes: fees acknowledged, number + profile verified, config verified -> READY -> ACTIVE', async () => {
    let rev = st.onboarding.revision;
    let r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: rev, acknowledge: true }, as(o1b.token));
    assert.strictEqual(r.data.step, 'fees_and_consent');
    for (let i = 0; i < 4 && r.data.result !== 'READY_TO_ACTIVATE'; i++) {
      r = await api.post(`/api/instances/${inst}/onboarding/advance`, { expected_revision: r.data.onboarding.revision }, as(o1b.token));
      assert.ok(r.status === 200, JSON.stringify(r.data));
    }
    assert.strictEqual(r.data.result, 'READY_TO_ACTIVATE', JSON.stringify(r.data));
    const a = await api.post(`/api/instances/${inst}/activate`, { expected_revision: r.data.onboarding.revision }, as(o1b.token));
    assert.strictEqual(a.status, 200, JSON.stringify(a.data));
    assert.strictEqual(a.data.status, 'ACTIVE'); assert.strictEqual(a.data.onboarding.stage, 'ACTIVE');
    assert.ok(calls.assistantUpdates >= 1, 'live assistant updated');
  });

  await t('A05 new FAQ: candidate -> verified -> activated; template unchanged', async () => {
    const hashBefore = (await pg.query('SELECT source_hash FROM registered_templates')).rows[0].source_hash;
    const p = await api.post(`/api/instances/${inst}/revisions`, { change: { summary: 'parking FAQ', add_faq: { q: 'Is there parking?', a: 'Yes, free parking behind the building on Main Street.' } } }, as(o1b.token));
    assert.strictEqual(p.status, 200, JSON.stringify(p.data));
    assert.strictEqual(p.data.status, 'VERIFIED', JSON.stringify(p.data.verification));
    const a = await api.post(`/api/instances/${inst}/revisions/${p.data.revision}/activate`, {}, as(o1b.token));
    assert.strictEqual(a.data.status, 'ACTIVE');
    const info = await api.post('/tools/business-info', {}, tool);
    assert.ok(info.data.faqs.some((f) => f.q === 'Is there parking?'));
    assert.strictEqual((await pg.query('SELECT source_hash FROM registered_templates')).rows[0].source_hash, hashBefore);
  });

  await t('A05 verification fails closed when the model gateway is down', async () => {
    llmMode = 'down';
    const p = await api.post(`/api/instances/${inst}/revisions`, { change: { add_faq: { q: 'Do you open Sundays?', a: 'No, closed Sundays.' } } }, as(o1b.token));
    llmMode = 'good';
    assert.strictEqual(p.data.status, 'FAILED');
    const a = await api.post(`/api/instances/${inst}/revisions/${p.data.revision}/activate`, {}, as(o1b.token));
    assert.strictEqual(a.status, 409);
  });

  await t('A05 a change without AI disclosure in the greeting is not verified', async () => {
    const p = await api.post(`/api/instances/${inst}/revisions`, { change: { greeting: 'Hello, Apex Consulting, how can I help?' } }, as(o1b.token));
    assert.strictEqual(p.data.status, 'FAILED');
    assert.ok(p.data.verification.checks.find((c) => c.id === 'ai_disclosure' && !c.passed));
  });

  await t('A12 voice tools refuse calls without the tool secret', async () => {
    const r = await api.post('/tools/book', { name: 'X', start: '2026-12-08T15:00:00Z' });
    assert.strictEqual(r.status, 401);
  });

  let firstBooking;
  await t('A07 booking via n8n -> Calnode, linked to History, confirmed only after success', async () => {
    const r = await api.post('/tools/book', { name: 'Alice', phone: '+13465550101', start: '2026-12-08T15:00:00Z' }, tool);
    assert.strictEqual(r.data.status, 'CONFIRMED', JSON.stringify(r.data));
    firstBooking = r.data.booking_id;
    const link = (await pg.query('SELECT history_seq FROM booking_links WHERE booking_id = $1', [firstBooking])).rows[0];
    assert.ok(link && link.history_seq, 'booking linked to History');
  });

  await t('A08 the same booking request again creates no duplicate', async () => {
    const before = calls.bookCalls;
    const r = await api.post('/tools/book', { name: 'Alice', phone: '+13465550101', start: '2026-12-08T15:00:00Z' }, tool);
    assert.strictEqual(r.data.status, 'CONFIRMED'); assert.strictEqual(r.data.booking_id, firstBooking);
    assert.strictEqual(calls.bookCalls, before, 'no second call to Calnode');
    assert.strictEqual((await pg.query('SELECT COUNT(*)::int AS n FROM booking_links')).rows[0].n, 1);
  });

  await t('A08 a taken slot returns UNAVAILABLE with alternatives, never CONFIRMED', async () => {
    const r = await api.post('/tools/book', { name: 'Bob', phone: '+13465550102', start: '2026-12-08T15:00:00Z' }, tool);
    assert.strictEqual(r.data.status, 'UNAVAILABLE'); assert.ok(r.data.alternatives.length >= 1);
  });

  await t('A08 a Calnode fault returns FAILED, never CONFIRMED', async () => {
    const r = await api.post('/tools/book', { name: 'Carol', phone: '+13465550103', start: '2026-12-08T17:00:00Z' }, tool);
    assert.strictEqual(r.data.status, 'FAILED');
  });

  const consentPhone = '+13465550199';
  await t('A11 outbound without consent is denied with no dial', async () => {
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: consentPhone, purpose: 'Confirm appointment' }, as(o1b.token));
    assert.strictEqual(r.data.status, 'DENIED'); assert.match(r.data.denial_reason, /consent/);
    assert.strictEqual(calls.dials.length, 0);
  });

  let approval;
  await t('A10 consent recorded, approval created, Owner approves -> exactly one dial', async () => {
    const c = await api.post(`/api/instances/${inst}/consents`, { phone: consentPhone, purpose: 'Confirm appointment', evidence: 'verbal consent on 2 Dec test call' }, as(o1b.token));
    assert.strictEqual(c.status, 200, JSON.stringify(c.data));
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: consentPhone, purpose: 'Confirm appointment' }, as(o1b.token));
    assert.strictEqual(r.data.status, 'PROPOSED'); approval = r.data.approval_guid;
    const d = await api.post(`/api/instances/${inst}/outbound/${approval}/approve`, {}, as(o1b.token));
    assert.strictEqual(d.data.status, 'DIALED', JSON.stringify(d.data)); assert.strictEqual(calls.dials.length, 1);
  });

  await t('A11 the same approval cannot dial twice', async () => {
    const d = await api.post(`/api/instances/${inst}/outbound/${approval}/approve`, {}, as(o1b.token));
    assert.strictEqual(d.status, 403); assert.strictEqual(calls.dials.length, 1);
  });

  await t('A11 a revoked approval is denied without dialling', async () => {
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: consentPhone, purpose: 'Follow-up' }, as(o1b.token));
    await api.post(`/api/instances/${inst}/outbound/${r.data.approval_guid}/revoke`, {}, as(o1b.token));
    const d = await api.post(`/api/instances/${inst}/outbound/${r.data.approval_guid}/approve`, {}, as(o1b.token));
    assert.strictEqual(d.status, 403); assert.strictEqual(calls.dials.length, 1);
  });

  await t('A11 an expired approval is denied without dialling', async () => {
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: consentPhone, purpose: 'Follow-up 2' }, as(o1b.token));
    await pg.query(`ALTER TABLE outbound_approvals DISABLE ROW LEVEL SECURITY`);
    await pg.query(`UPDATE outbound_approvals SET expires_at = now() - interval '1 minute' WHERE approval_guid = $1`, [r.data.approval_guid]);
    const d = await api.post(`/api/instances/${inst}/outbound/${r.data.approval_guid}/approve`, {}, as(o1b.token));
    assert.strictEqual(d.status, 403); assert.match(d.data.message, /expired/); assert.strictEqual(calls.dials.length, 1);
  });

  await t('A11 opt-out by the caller blocks every later call', async () => {
    const o = await api.post('/tools/opt-out', { phone: consentPhone }, tool);
    assert.strictEqual(o.data.status, 'OPTED_OUT');
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: consentPhone, purpose: 'Again' }, as(o1b.token));
    assert.strictEqual(r.data.status, 'DENIED'); assert.match(r.data.denial_reason, /opted out/);
  });

  await t('A11 test limit reached -> denied without dialling', async () => {
    const p2 = '+13465550222';
    await api.post(`/api/instances/${inst}/consents`, { phone: p2, purpose: 'Test', evidence: 'written consent' }, as(o1b.token));
    for (let i = 0; i < 2; i++) {
      const r = await api.post(`/api/instances/${inst}/outbound`, { to: p2, purpose: `t${i}` }, as(o1b.token));
      if (r.data.status === 'PROPOSED') await api.post(`/api/instances/${inst}/outbound/${r.data.approval_guid}/approve`, {}, as(o1b.token));
    }
    const dialsBefore = calls.dials.length;
    const r = await api.post(`/api/instances/${inst}/outbound`, { to: p2, purpose: 'over the limit' }, as(o1b.token));
    assert.strictEqual(r.data.status, 'DENIED'); assert.match(r.data.denial_reason, /limit/);
    assert.strictEqual(calls.dials.length, dialsBefore);
  });

  const evt = JSON.stringify({ data: { id: crypto.randomUUID(), event_type: 'call.hangup', record_type: 'event', payload: { call_control_id: 'v3:abc', connection_id: '3104801469388293832', from: '+13465550101', to: '+13203724031' } } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signEvt(evt, ts);
  const post = (body, h) => api.post('/webhooks/telnyx', body, { headers: { 'Content-Type': 'application/json', ...h }, transformRequest: [(d) => d] });

  await t('A12 a valid signed event is accepted', async () => {
    const r = await post(evt, { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': ts });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.deduplicated, false);
  });
  await t('A12 a forged signature is rejected', async () => {
    const bad = signEvt(evt.replace('call.hangup', 'call.answered'), ts);
    const r = await post(evt, { 'telnyx-signature-ed25519': bad, 'telnyx-timestamp': ts });
    assert.strictEqual(r.status, 401);
  });
  await t('A12 a stale timestamp is rejected', async () => {
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const r = await post(evt, { 'telnyx-signature-ed25519': signEvt(evt, old), 'telnyx-timestamp': old });
    assert.strictEqual(r.status, 401); assert.match(r.data.reason, /stale/);
  });
  await t('A12 an event for another account/connection is rejected', async () => {
    const other = evt.replace('3104801469388293832', '999999');
    const r = await post(other, { 'telnyx-signature-ed25519': signEvt(other, ts), 'telnyx-timestamp': ts });
    assert.strictEqual(r.status, 403);
  });
  await t('A12 a valid signed TeXML form callback is accepted (forged rejected)', async () => {
    const form = 'CallSid=v3%3Aform1&CallStatus=conversation_ended&ConnectionId=3104801469388293832&From=%2B13465550101&To=%2B13203724031';
    const postForm = (b, h) => api.post('/webhooks/telnyx', b, { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...h }, transformRequest: [(d) => d] });
    const ok = await postForm(form, { 'telnyx-signature-ed25519': signEvt(form, ts), 'telnyx-timestamp': ts, 'x-request-id': crypto.randomUUID() });
    assert.strictEqual(ok.status, 200); assert.strictEqual(ok.data.deduplicated, false);
    const bad = await postForm(form, { 'telnyx-signature-ed25519': signEvt(form.replace('conversation_ended', 'completed'), ts), 'telnyx-timestamp': ts });
    assert.strictEqual(bad.status, 401);
  });
  await t('A12 MCP without credentials is rejected; voice credentials cannot see Owner tools', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const hdr = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    const r = await api.post('/mcp', init, { headers: hdr });
    assert.strictEqual(r.status, 401);
    const v = await api.post('/mcp', init, { headers: { ...hdr, Authorization: 'Bearer tool-secret-123' } });
    const names = (v.data.result?.tools || []).map((x) => x.name);
    assert.ok(names.includes('create_booking'), JSON.stringify(v.data)); assert.ok(!names.includes('suspend'));
    const o = await api.post('/mcp', init, { headers: { ...hdr, Authorization: `Bearer ${o1b.token}` } });
    const on = (o.data.result?.tools || []).map((x) => x.name);
    ['get_status', 'advance_onboarding', 'create_instance', 'propose_revision', 'verify', 'activate', 'request_outbound', 'get_call_history', 'suspend'].forEach((n) => assert.ok(on.includes(n), n));
  });

  await t('A13 replaying the captured event through the authorized path changes nothing', async () => {
    const before = (await pg.query('SELECT COUNT(*)::int AS n FROM history_outbox')).rows[0].n;
    const r = await api.post(`/api/instances/${inst}/replay`, { raw_body: evt, signature: sig, timestamp: ts }, as(o1b.token));
    assert.strictEqual(r.data.deduplicated, true, JSON.stringify(r.data));
    const again = await post(evt, { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': ts });
    assert.strictEqual(again.data.deduplicated, true);
    assert.strictEqual((await pg.query('SELECT COUNT(*)::int AS n FROM history_outbox')).rows[0].n, before);
  });

  await t('A13/A14 History is append-only and minimized (no full phone numbers)', async () => {
    await assert.rejects(pg.query('DELETE FROM history_outbox'), /append-only/);
    await assert.rejects(pg.query(`UPDATE history_outbox SET event_type = 'x'`), /immutable/);
    await assert.rejects(pg.query('TRUNCATE history_outbox CASCADE'), /truncate forbidden/);
    const all = JSON.stringify((await pg.query('SELECT minimized_payload FROM history_outbox')).rows);
    assert.ok(!all.includes('+13465550101') && !all.includes('+13465550199'), 'no full phone numbers in History');
  });

  await t('A15 suspended: inbound gets no AI, tools refuse mutation, bookings remain', async () => {
    const s = await api.post(`/api/instances/${inst}/suspend`, { reason: 'test' }, as(o1b.token));
    assert.strictEqual(s.data.status, 'SUSPENDED');
    const x = await api.post('/texml/inbound', 'CallSid=CA1&From=%2B13465550101', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.ok(!/AIAssistant/.test(x.data) && /Hangup/.test(x.data));
    const b = await api.post('/tools/book', { name: 'Dan', phone: '+13465550104', start: '2026-12-08T15:30:00Z' }, tool);
    assert.strictEqual(b.status, 423);
    assert.strictEqual((await pg.query('SELECT COUNT(*)::int AS n FROM booking_links')).rows[0].n, 1);
  });

  await t('A15 resume needs a fresh verification and then routes to the AI again', async () => {
    llmMode = 'down';
    const bad = await api.post(`/api/instances/${inst}/resume`, {}, as(o1b.token));
    assert.strictEqual(bad.status, 409);
    llmMode = 'good';
    const ok = await api.post(`/api/instances/${inst}/resume`, {}, as(o1b.token));
    assert.strictEqual(ok.data.status, 'ACTIVE', JSON.stringify(ok.data));
    const x = await api.post('/texml/inbound', 'CallSid=CA2&From=%2B13465550101', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.match(x.data, /AIAssistant id="assistant-test-1"/);
  });

  await t('Security: a key typed into the Owner chat is blocked before any model call', async () => {
    const r = await api.post(`/api/instances/${inst}/chat`, { messages: [{ role: 'user', content: 'my key is KEY0123456789ABCDEFGHIJ' }] }, as(o1b.token));
    assert.strictEqual(r.data.security_blocked, true);
  });

  await t('A09-style revocation: a revoked Owner is signed out and cannot sign in', async () => {
    await run(['scripts/create-owner.js', '--revoke', 'other@test.local']);
    assert.strictEqual((await api.get('/api/me', as(o2.token))).status, 401);
    assert.strictEqual((await api.post('/api/auth/login', { email: 'other@test.local', password: 'correct-horse-2' })).status, 401);
  });

  await pg.end();
  svc2.kill('SIGTERM');
  telnyx.close(); n8n.close(); litellm.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log('\n--- service log (tail) ---\n', svcLog.split('\n').slice(-30).join('\n')); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
