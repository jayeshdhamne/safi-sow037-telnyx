'use strict';
/**
 * Calls the n8n workflows (n8n/*.json). Every webhook is protected by the
 * X-Webhook-Secret header (n8n "Header Auth" credential). n8n then talks to
 * Calnode and to Telnyx with credentials stored in n8n, not in this service.
 */
const axios = require('axios');

function create(settings) {
  const http = axios.create({
    baseURL: `${settings.n8n.baseUrl}/webhook`,
    timeout: 15000,
    headers: { 'X-Webhook-Secret': settings.n8n.secret, 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });

  async function call(path, body) {
    const r = await http.post(path, body);
    if (r.status >= 200 && r.status < 300) return r.data;
    const err = new Error(r.data?.error || r.data?.message || `n8n ${path} returned ${r.status}`);
    err.status = r.status;
    err.body = r.data;
    throw err;
  }

  return {
    /** -> { slots: [{start, end}], hosts } */
    slots: (q) => call('safi-slots', q),
    /** -> { ok, status, booking } ; status 409 = slot taken */
    book: (b, idempotencyKey) => call('safi-book', { ...b, idempotency_key: idempotencyKey }),
    /** -> { ok, provider_call_id } */
    dial: (d) => call('safi-outbound', d),
    async healthy() {
      try {
        const r = await axios.get(`${settings.n8n.baseUrl}/healthz`, { timeout: 3000 });
        return r.status === 200;
      } catch { return false; }
    },
  };
}

module.exports = { create };
