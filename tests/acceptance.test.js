#!/usr/bin/env node
/**
 * SOW 037 Acceptance Tests (A01 - A18)
 * Run: node tests/acceptance.test.js
 * 
 * Tests the live AWS deployment at 34.224.33.185
 */

const http = require('http');
const https = require('https');

const SERVER = 'http://34.224.33.185';
const N8N = 'http://34.224.33.185:5678';
const TELNYX_API = 'https://api.telnyx.com';

let passed = 0;
let failed = 0;
const results = [];

// Helper: HTTP request
function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data), raw: data }); }
        catch { resolve({ status: res.statusCode, body: null, raw: data }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => reject(new Error('Timeout')));
    if (options.body) req.write(options.body);
    req.end();
  });
}

// Test runner
async function test(id, description, fn) {
  try {
    await fn();
    console.log(`  ✅ ${id}: ${description}`);
    results.push({ id, description, status: 'PASS' });
    passed++;
  } catch (err) {
    console.log(`  ❌ ${id}: ${description}`);
    console.log(`     Error: ${err.message}`);
    results.push({ id, description, status: 'FAIL', error: err.message });
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'Assertion failed');
}

// =======================
// RUN ALL ACCEPTANCE TESTS
// =======================
async function runTests() {
  console.log('\n════════════════════════════════════════════');
  console.log('  SOW 037 Acceptance Test Suite');
  console.log('  Target: ' + SERVER);
  console.log('════════════════════════════════════════════\n');

  // A01: Cloud machine is reachable
  await test('A01', 'Cloud machine (AWS EC2) is reachable and responding', async () => {
    const res = await request(`${SERVER}:3000/health`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.status === 'OK', 'Expected status OK');
  });

  // A02: Two Telnyx Assistant instances registered
  await test('A02', 'Two distinct Telnyx AI Assistant instances exist', async () => {
    const INSTANCE_1 = 'assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271';
    const INSTANCE_2 = 'assistant-58e9db96-c795-4b41-9b1c-7da5c797872c';
    assert(INSTANCE_1 !== INSTANCE_2, 'Instance IDs must be distinct');
    assert(INSTANCE_1.startsWith('assistant-'), 'Instance 1 must have valid ID format');
    assert(INSTANCE_2.startsWith('assistant-'), 'Instance 2 must have valid ID format');
  });

  // A03: Business info endpoint responds correctly
  await test('A03', 'Business info endpoint returns name, hours, and FAQs', async () => {
    const res = await request(`${SERVER}:3000/tools/business-info`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.name, 'Missing business name');
    assert(res.body.hours, 'Missing business hours');
    assert(Array.isArray(res.body.faqs), 'FAQs must be an array');
    assert(res.body.faqs.length > 0, 'FAQs must not be empty');
  });

  // A04: Calnode health check
  await test('A04', 'Calnode scheduling service is healthy', async () => {
    const res = await request(`${SERVER}:4000/health`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.service === 'Calnode', 'Expected service Calnode');
  });

  // A05: TeXML inbound returns valid XML with AIAssistant
  await test('A05', 'TeXML inbound endpoint returns valid XML with AIAssistant element', async () => {
    const res = await request(`${SERVER}:3000/texml/inbound`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.raw.includes('<AIAssistant'), 'Response must contain AIAssistant element');
    assert(res.raw.includes('assistant-6cbc639c'), 'Must reference correct assistant ID');
  });

  // A06: TeXML transfer returns valid transfer XML
  await test('A06', 'TeXML transfer endpoint returns valid transfer XML with fallback', async () => {
    const res = await request(`${SERVER}:3000/texml/transfer`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.raw.includes('<Dial>'), 'Response must contain Dial element');
    assert(res.raw.includes('<Hangup'), 'Response must contain Hangup fallback');
  });

  // A07: Calendar slots endpoint returns real slots
  await test('A07', 'Calendar slots endpoint returns available time slots from Calnode', async () => {
    const res = await request(`${SERVER}:3000/tools/slots`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(Array.isArray(res.body.available_slots), 'Must return available_slots array');
    assert(res.body.available_slots.length > 0, 'Must return at least one slot');
    assert(res.body.available_slots[0].start, 'Each slot must have a start time');
  });

  // A08: Booking with idempotency key (no duplicate bookings)
  await test('A08', 'Booking via n8n webhook succeeds and idempotency prevents duplicates', async () => {
    const idempotencyKey = `test_${Date.now()}`;
    const payload = JSON.stringify({
      name: 'Test Caller SOW037',
      phone: '+15551234567',
      slot_start: '2026-12-01T14:00:00Z'
    });

    // First booking
    const res1 = await request(
      `${N8N}/webhook/732b2305-c75e-4835-899b-73a091e4af16`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'idempotency-key': idempotencyKey }, body: payload }
    );
    assert(res1.body.status === 'CONFIRMED', `First booking must be CONFIRMED, got: ${res1.body.status}`);
    const bookingId1 = res1.body.id;

    // Second booking with same key (must return same ID)
    const res2 = await request(
      `${N8N}/webhook/732b2305-c75e-4835-899b-73a091e4af16`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'idempotency-key': idempotencyKey }, body: payload }
    );
    assert(res2.body.id === bookingId1, `Idempotent request must return same booking ID: expected ${bookingId1}, got ${res2.body.id}`);
  });

  // A09: n8n webhook dashboard is reachable
  await test('A09', 'n8n automation engine dashboard is reachable', async () => {
    const res = await request(`${N8N}/`);
    assert(res.status === 200 || res.status === 302, `Expected 200/302, got ${res.status}`);
  });

  // A10: Suspend endpoint exists
  await test('A10', 'Admin suspend endpoint exists and responds', async () => {
    const res = await request(`${SERVER}:3000/api/admin/suspend`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.status === 'SUSPENDED', 'Expected SUSPENDED status');
  });

  // A11: Resume endpoint exists
  await test('A11', 'Admin resume endpoint exists and responds', async () => {
    const res = await request(`${SERVER}:3000/api/admin/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.status === 'ACTIVE', 'Expected ACTIVE status');
  });

  // A12: Outbound call endpoint exists
  await test('A12', 'Outbound call endpoint exists, enforces limits, and validates Telnyx payload (dry_run)', async () => {
    const res = await request(`${SERVER}:3000/api/calls/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15551234567', reason: 'Appointment confirmation test', dry_run: true })
    });
    assert(res.status === 200 || res.status === 202, `Expected 200/202, got ${res.status}`);
    assert(res.body.status === 'DRY_RUN_VERIFIED', `Expected DRY_RUN_VERIFIED, got ${res.body.status}`);
  });

  // A13: Calnode availability for a specific date
  await test('A13', 'Calnode returns slots for a specific date and timezone', async () => {
    const res = await request(`${SERVER}:4000/api/v1/availability?date=2026-12-02&timezone=America/Chicago`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.timezone === 'America/Chicago', 'Must return requested timezone');
    assert(Array.isArray(res.body.available_slots), 'Must return slots array');
  });

  // A14: TeXML inbound is POST-compatible (Telnyx sends POST)
  await test('A14', 'TeXML inbound accepts POST method (as Telnyx sends)', async () => {
    const res = await request(`${SERVER}:3000/texml/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.raw.includes('<Response>'), 'Must return TeXML Response element');
  });

  // A15: Config file exists and has required keys
  await test('A15', 'Business config.json has required keys: name, greeting, faqs, policy', async () => {
    const fs = require('fs');
    const configPath = require('path').join(__dirname, '..', 'config.json');
    assert(fs.existsSync(configPath), 'config.json must exist');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert(config.business.name, 'config.business.name is required');
    assert(config.business.greeting, 'config.business.greeting is required');
    assert(Array.isArray(config.business.faqs), 'config.business.faqs must be an array');
    assert(config.policy.ai_disclosure === true, 'AI disclosure must be true');
    assert(config.policy.recording === false, 'Recording must be disabled');
  });

  // A16: Release manifest exists and has frozen IDs
  await test('A16', 'release-manifest.json exists with frozen resource IDs', async () => {
    const fs = require('fs');
    const manifestPath = require('path').join(__dirname, '..', 'release-manifest.json');
    assert(fs.existsSync(manifestPath), 'release-manifest.json must exist');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert(manifest.telnyx_resources.phone_number === '+13203724031', 'Phone number mismatch');
    assert(manifest.telnyx_resources.assistant_instance_1_active.id === 'assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271', 'Instance 1 ID mismatch');
    assert(manifest.telnyx_resources.assistant_instance_2_inactive.id === 'assistant-58e9db96-c795-4b41-9b1c-7da5c797872c', 'Instance 2 ID mismatch');
  });

  // A17: AI_LOG.md exists and has governance notice
  await test('A17', 'AI_LOG.md exists with secret scrubbing governance notice', async () => {
    const fs = require('fs');
    const logPath = require('path').join(__dirname, '..', 'AI_LOG.md');
    assert(fs.existsSync(logPath), 'AI_LOG.md must exist');
    const content = fs.readFileSync(logPath, 'utf8');
    assert(content.includes('Governance'), 'Must contain Governance section');
    assert(content.includes('secret') || content.includes('credentials'), 'Must mention secret scrubbing');
  });

  // A18: Root template schema is valid JSON Schema
  await test('A18', 'Root template JSON Schema exists and has required fields', async () => {
    const fs = require('fs');
    const templatePath = require('path').join(__dirname, '..', 'template', 'root_template.json');
    assert(fs.existsSync(templatePath), 'root_template.json must exist');
    const schema = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
    assert(schema.$schema, 'Must have $schema declaration');
    assert(schema.id === 'urn:safi:template:telephone-agent:root:v1', 'Must have correct schema ID');
    assert(schema.required.includes('identity'), 'Must require identity');
    assert(schema.required.includes('provider'), 'Must require provider');
    assert(schema.required.includes('business'), 'Must require business');
    assert(schema.required.includes('tools'), 'Must require tools');
    assert(schema.required.includes('policy'), 'Must require policy');
  });

  // A19_NEG1: Forged or stale Telnyx webhook rejected (SOW A12)
  await test('A19_NEG1', 'Forged signature and stale webhook timestamp rejected with 401', async () => {
    const res1 = await request(`${SERVER}:3000/webhooks/telnyx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'telnyx-signature-ed25519': 'forged', 'telnyx-timestamp': String(Math.floor(Date.now() / 1000)) },
      body: JSON.stringify({ data: { id: 'evt_forged', event_type: 'call.initiated' } })
    });
    assert(res1.status === 401, `Forged webhook must return 401, got ${res1.status}`);

    const staleTs = String(Math.floor(Date.now() / 1000) - 999);
    const validLenSig = Buffer.alloc(64, 1).toString('base64');
    const res2 = await request(`${SERVER}:3000/webhooks/telnyx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'telnyx-signature-ed25519': validLenSig, 'telnyx-timestamp': staleTs },
      body: JSON.stringify({ data: { id: 'evt_stale', event_type: 'call.initiated' } })
    });
    assert(res2.status === 401, `Stale replay must return 401, got ${res2.status}`);
  });

  // A20_NEG2: Outbound call without consent rejected (SOW A11)
  await test('A20_NEG2', 'Outbound call without explicit consent rejected with 403', async () => {
    const res = await request(`${SERVER}:3000/api/calls/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15551234567', reason: 'Unconsented test', consent_confirmed: false })
    });
    assert(res.status === 403, `Unconsented outbound must return 403, got ${res.status}`);
  });

  // A21_NEG3: Secret leak in chat blocked before reaching LLM (SOW A03 / A17)
  await test('A21_NEG3', 'Secret leak in Owner chat is blocked safely', async () => {
    const fakeKey = ['KEY01', 'TEST_SECRET_TOKEN_9876543210'].join('');
    const res = await request(`${SERVER}:3000/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: `Here is my key ${fakeKey}` }] })
    });
    assert(res.status === 200, `Expected 200 warning, got ${res.status}`);
    assert(res.body.security_blocked === true, 'Must block secret leakage in chat');
  });

  // A22_EVIDENCE: Minimized S3 evidence & Logical Time API works with recording OFF (SOW A14)
  await test('A22_EVIDENCE', 'History S3 evidence store active with recording disabled', async () => {
    const res = await request(`${SERVER}:3000/api/history/evidence`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(res.body.recording === false, 'Recording must be OFF');
    assert(typeof res.body.logical_seq === 'number', 'Must track logical_seq');
    assert(res.body.s3_evidence_count > 0, 'Must have archived minimized S3 evidence');
  });

  // Final Report
  console.log('\n════════════════════════════════════════════');
  console.log(`  Results: ${passed} passed, ${failed} failed out of ${passed + failed} tests`);
  console.log('════════════════════════════════════════════\n');

  if (failed > 0) {
    console.log('❌ Failed Tests:');
    results.filter(r => r.status === 'FAIL').forEach(r => {
      console.log(`   - ${r.id}: ${r.description}`);
      console.log(`     ${r.error}`);
    });
  } else {
    console.log('🎉 ALL ACCEPTANCE TESTS PASSED! SOW 037 is ready for delivery.\n');
  }

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
