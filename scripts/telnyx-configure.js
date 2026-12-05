#!/usr/bin/env node
'use strict';
/**
 * Points Telnyx at this Office and installs the four voice tools on the Assistant.
 *   node scripts/telnyx-configure.js            -> shows what would change (no changes)
 *   node scripts/telnyx-configure.js --apply    -> applies it
 *
 * - TeXML app: voice_url + status_callback -> PUBLIC_BASE_URL (HTTPS)
 * - Assistant: replaces ONLY the webhook tools with get_business_info,
 *   get_available_slots, create_booking, record_opt_out (each sends X-Tool-Secret).
 *   Other tools (Transfer, hang-up, ...) are kept exactly as they are.
 */
const axios = require('../telephony/node_modules/axios');
const settings = require('../telephony/lib/settings').load({ strict: false });

const apply = process.argv.includes('--apply');
const base = settings.publicBaseUrl.replace(/\/+$/, '');
const http = axios.create({ baseURL: 'https://api.telnyx.com/v2', timeout: 15000, headers: { Authorization: `Bearer ${settings.telnyx.apiKey}`, 'Content-Type': 'application/json' } });
const secretHeader = [{ name: 'X-Tool-Secret', value: settings.toolSecret }];

const webhookTools = [
  {
    type: 'webhook',
    webhook: {
      name: 'get_business_info', description: 'Get the approved business facts and FAQs.',
      url: `${base}/tools/business-info`, method: 'POST', headers: secretHeader,
      body_parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'webhook',
    webhook: {
      name: 'get_available_slots', description: 'Get free appointment times starting on a date (YYYY-MM-DD).',
      url: `${base}/tools/slots`, method: 'POST', headers: secretHeader,
      body_parameters: { type: 'object', properties: { date: { type: 'string', description: 'First day to search, YYYY-MM-DD' } }, required: [] },
    },
  },
  {
    type: 'webhook',
    webhook: {
      name: 'create_booking', description: 'Book the slot the caller confirmed. Call only after the caller clearly says yes.',
      url: `${base}/tools/book`, method: 'POST', headers: secretHeader,
      body_parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "Caller's name" },
          phone: { type: 'string', description: "Caller's phone number in E.164, e.g. +13465551234" },
          start: { type: 'string', description: 'Exact slot start time as returned by get_available_slots (ISO 8601)' },
        },
        required: ['name', 'start'],
      },
    },
  },
  {
    type: 'webhook',
    webhook: {
      name: 'record_opt_out', description: 'Record that the caller does not want to be called again.',
      url: `${base}/tools/opt-out`, method: 'POST', headers: secretHeader,
      body_parameters: { type: 'object', properties: { phone: { type: 'string', description: 'Caller phone number, E.164' } }, required: ['phone'] },
    },
  },
];

const mask = (t) => JSON.parse(JSON.stringify(t).replace(settings.toolSecret, '***'));

(async () => {
  if (!base.startsWith('https://')) throw new Error('PUBLIC_BASE_URL must be https://');
  const a = (await http.get(`/ai/assistants/${settings.telnyx.assistantId}`)).data;
  const assistant = a.data || a;
  const keep = (assistant.tools || []).filter((t) => t.type !== 'webhook' && !t.shared);
  const tools = [...keep, ...webhookTools];
  console.log(`Assistant ${assistant.name || settings.telnyx.assistantId}`);
  console.log(`  keeping ${keep.length} non-webhook tool(s): ${keep.map((t) => t.type).join(', ') || 'none'}`);
  console.log(`  setting webhook tools: ${webhookTools.map((t) => t.webhook.name).join(', ')}`);
  console.log(`  model: ${assistant.model}   voice: ${assistant.voice_settings?.voice || '(see portal)'}`);
  const inboundUrl = settings.texmlSecret ? `${base}/texml/inbound?token=${encodeURIComponent(settings.texmlSecret)}` : `${base}/texml/inbound`;
  const texml = { voice_url: inboundUrl, voice_method: 'post', status_callback: `${base}/webhooks/telnyx`, status_callback_method: 'post' };
  const maskedTexml = { ...texml, voice_url: texml.voice_url.replace(/token=[^&]+/, "token=***") };
  console.log(`TeXML app ${settings.telnyx.texmlAppId}: ${JSON.stringify(maskedTexml)}`);
  if (!apply) { console.log('\nDry run only. Re-run with --apply to change Telnyx.'); console.log(JSON.stringify(mask(webhookTools), null, 2)); return; }
  await http.post(`/ai/assistants/${settings.telnyx.assistantId}`, { tools });
  await http.patch(`/texml_applications/${settings.telnyx.texmlAppId}`, texml);
  console.log('\nApplied. Make a test call and watch: pm2 logs telephony');
})().catch((e) => {
  console.error('Failed:', e.response?.data?.errors?.[0]?.detail || e.response?.data?.detail || e.message);
  process.exitCode = 1;
});
