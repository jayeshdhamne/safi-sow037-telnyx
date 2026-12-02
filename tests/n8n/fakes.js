// Stand-in Calnode (behaviour copied from calnode v0.14.0 booking_handler.go) + Telnyx.
const http = require('http');
const json = (res, code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
const idem = new Map(); const taken = new Set(); let n = 0; const seen = [];
http.createServer(async (req, res) => {
  const raw = await body(req);
  seen.push({ m: req.method, u: req.url, idem: req.headers['idempotency-key'] || null });
  if (req.url === '/_seen') return json(res, 200, seen);
  if (req.method === 'GET' && req.url.startsWith('/v1/event-types/intro-call/slots')) {
    const u = new URL(req.url, 'http://x'); return json(res, 200, { slots: [{ start: `${u.searchParams.get('from')}T15:00:00Z`, end: `${u.searchParams.get('from')}T15:30:00Z` }], hosts: {}, tz: u.searchParams.get('tz') });
  }
  if (req.method === 'POST' && req.url === '/v1/bookings') {
    const b = JSON.parse(raw); const k = req.headers['idempotency-key'];
    if (!b.event_type_slug || !b.start_at || !b.name || !b.email) return json(res, 400, { error: 'event_type_slug, start_at, name, and email are required' });
    if (k && idem.has(k)) { const p = idem.get(k); if (p.raw !== raw) return json(res, 422, { error: 'Idempotency-Key was already used with a different request body' }); return json(res, 200, p.resp, { 'Idempotency-Replayed': 'true' }); }
    if (taken.has(b.start_at)) return json(res, 409, { error: 'this slot is no longer available' });
    taken.add(b.start_at); const resp = { id: `bk_${++n}`, start_at: b.start_at, status: 'confirmed', event_type_slug: b.event_type_slug };
    if (k) idem.set(k, { raw, resp }); return json(res, 201, resp);
  }
  json(res, 404, { error: 'not found' });
}).listen(47100, '127.0.0.1');
http.createServer(async (req, res) => {
  const raw = await body(req);
  if (req.headers.authorization !== 'Bearer KEY_TEST_TELNYX') return json(res, 401, { errors: [{ detail: 'Authentication failed' }] });
  const b = JSON.parse(raw);
  if (req.url === '/v2/texml/ai_calls/3104801469388293832' && b.To && b.From && b.AIAssistantId) return json(res, 200, { call_sid: 'v3:test-call-1', status: 'queued' });
  json(res, 422, { errors: [{ detail: 'bad request' }] });
}).listen(47101, '127.0.0.1');
console.log('fakes up');
