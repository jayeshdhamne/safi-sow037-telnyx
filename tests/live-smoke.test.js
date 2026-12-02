#!/usr/bin/env node
'use strict';
/**
 * npm run test:live — quick checks against the LIVE Office (PUBLIC_BASE_URL, HTTPS).
 * These are smoke checks of the public surface, NOT the SOW A01–A19 acceptance drill
 * (that needs real phone calls; see acceptance/SAFI_DRILL.md).
 */
const settings = require('../telephony/lib/settings').load({ strict: false });
const axios = require('../telephony/node_modules/axios');

const base = settings.publicBaseUrl.replace(/\/+$/, '');
const http = axios.create({ baseURL: base, timeout: 15000, validateStatus: () => true });
let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  PASS ${name}`); passed++; } catch (e) { console.log(`  FAIL ${name}: ${e.message}`); failed++; }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

(async () => {
  console.log(`\nLive smoke checks against ${base}\n`);
  await t('HTTPS /health reports every dependency OK', async () => {
    const r = await http.get('/health');
    expect(r.status === 200 && r.data.status === 'OK', `got ${r.status} ${JSON.stringify(r.data)}`);
  });
  await t('Owner pages are not public', async () => {
    const r = await http.get('/api/me');
    expect(r.status === 401, `expected 401 (Caddy password or Owner sign-in), got ${r.status}`);
  });
  await t('voice tools refuse calls without the tool secret', async () => {
    const r = await http.post('/tools/book', { name: 'x', start: '2030-01-01T10:00:00Z' });
    expect(r.status === 401, `expected 401, got ${r.status}`);
  });
  await t('unsigned Telnyx events are rejected', async () => {
    const r = await http.post('/webhooks/telnyx', { data: { id: 'x', event_type: 'call.hangup', payload: {} } });
    expect(r.status === 401, `expected 401, got ${r.status}`);
  });
  await t('MCP refuses requests without credentials', async () => {
    const r = await http.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { headers: { Accept: 'application/json, text/event-stream' } });
    expect(r.status === 401, `expected 401, got ${r.status}`);
  });
  await t('voice tool with the secret returns business info', async () => {
    const r = await http.post('/tools/business-info', {}, { headers: { 'X-Tool-Secret': settings.toolSecret } });
    expect(r.status === 200 && r.data.name, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  });
  await t('admin ports are closed to the internet', async () => {
    const host = new URL(base).hostname;
    for (const port of [3000, 4000, 4100, 5678, 8000, 8025, 5432, 4222]) {
      const r = await axios.get(`http://${host}:${port}/`, { timeout: 4000, validateStatus: () => true }).catch((e) => e);
      expect(!(r && r.status), `port ${port} answered from outside`);
    }
  });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exitCode = failed ? 1 : 0;
})();
