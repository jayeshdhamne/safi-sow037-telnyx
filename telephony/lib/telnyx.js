'use strict';
/**
 * Telnyx API calls made by the Office (the Owner's own Telnyx account).
 * Outbound dialling is NOT here: it goes through the n8n workflow, so the dial
 * uses the credential the Owner entered in n8n's protected credential screen.
 */
const crypto = require('crypto');
const axios = require('axios');

const API = process.env.TELNYX_API_BASE || 'https://api.telnyx.com/v2'; // override only for local tests

function create(settings) {
  const http = axios.create({
    baseURL: API,
    timeout: 10000,
    headers: { Authorization: `Bearer ${settings.telnyx.apiKey}`, 'Content-Type': 'application/json' },
  });

  function detail(err) {
    return err.response?.data?.errors?.[0]?.detail || err.response?.data?.detail || err.message;
  }

  return {
    /** Account reachable with this key (onboarding: connect_telnyx). */
    async checkAccount() {
      try {
        const r = await http.get('/balance');
        return { ok: true, currency: r.data?.data?.currency, balance: r.data?.data?.balance };
      } catch (e) { return { ok: false, error: detail(e) }; }
    },

    /** Number exists on this account and is routed to our TeXML app (verify_number). */
    async checkNumber(phone, texmlAppId) {
      try {
        const r = await http.get('/phone_numbers', { params: { 'filter[phone_number]': phone } });
        const n = r.data?.data?.[0];
        if (!n) return { ok: false, error: `${phone} is not on this Telnyx account` };
        const routed = !texmlAppId || String(n.connection_id || '') === String(texmlAppId);
        return { ok: routed, status: n.status, connection_id: n.connection_id, error: routed ? undefined : 'number is not routed to this office\'s TeXML application' };
      } catch (e) { return { ok: false, error: detail(e) }; }
    },

    /** TeXML app exists and has an outbound voice profile (verify_profile). */
    async checkTexmlApp(texmlAppId) {
      try {
        const r = await http.get(`/texml_applications/${texmlAppId}`);
        const app = r.data?.data || {};
        const profile = app.outbound?.outbound_voice_profile_id || null;
        return { ok: Boolean(profile), voice_url: app.voice_url, outbound_voice_profile_id: profile, error: profile ? undefined : 'no outbound voice profile on the TeXML application' };
      } catch (e) { return { ok: false, error: detail(e) }; }
    },

    async getAssistant(assistantId) {
      const r = await http.get(`/ai/assistants/${assistantId}`);
      return r.data?.data || r.data;
    },

    /** Push an ACTIVE revision to the live Assistant (greeting + instructions only; tools untouched). */
    async updateAssistant(assistantId, { greeting, instructions }) {
      try {
        await http.post(`/ai/assistants/${assistantId}`, { greeting, instructions });
        return { ok: true };
      } catch (e) { return { ok: false, error: detail(e) }; }
    },

    /** Conversations recorded by Telnyx for a call (used for the redacted transcript, A14). */
    async conversationMessagesForCall(callControlId) {
      try {
        const list = await http.get('/ai/conversations', { params: { 'metadata->call_control_id': `eq.${callControlId}` } });
        const conv = list.data?.data?.[0];
        if (!conv) return { ok: false, error: 'no conversation found for this call yet' };
        const msgs = await http.get(`/ai/conversations/${conv.id}/messages`);
        return { ok: true, conversation_id: conv.id, messages: msgs.data?.data || [] };
      } catch (e) { return { ok: false, error: detail(e) }; }
    },
  };
}

/**
 * Telnyx signs webhooks with Ed25519 over "<timestamp>|<raw body>".
 * Fails CLOSED: no public key configured = every event is rejected.
 * maxAgeSeconds = null skips the freshness check (only for the authorized replay path).
 */
function verifyWebhook(publicKeyB64, rawBody, signatureB64, timestampStr, maxAgeSeconds = 300) {
  if (!publicKeyB64) return { ok: false, reason: 'TELNYX_PUBLIC_KEY not configured' };
  if (!signatureB64 || !timestampStr) return { ok: false, reason: 'missing signature headers' };
  const ts = Number(timestampStr);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'invalid timestamp' };
  if (maxAgeSeconds !== null && Math.abs(Math.floor(Date.now() / 1000) - ts) > maxAgeSeconds) {
    return { ok: false, reason: 'stale timestamp (outside 300 s window)' };
  }
  let sig;
  try { sig = Buffer.from(signatureB64, 'base64'); } catch { return { ok: false, reason: 'signature is not base64' }; }
  if (sig.length !== 64) return { ok: false, reason: 'forged signature (wrong length)' };
  try {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyB64, 'base64')]);
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const signed = Buffer.concat([Buffer.from(`${timestampStr}|`, 'utf8'), rawBody || Buffer.alloc(0)]);
    return crypto.verify(null, signed, key, sig) ? { ok: true } : { ok: false, reason: 'forged signature (verification failed)' };
  } catch (e) {
    return { ok: false, reason: `public key error: ${e.message}` };
  }
}

module.exports = { create, verifyWebhook };
