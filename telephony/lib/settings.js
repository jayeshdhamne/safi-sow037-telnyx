'use strict';
/**
 * One place for every setting. Values come from the single repo-root .env
 * (telephony/.env is a symlink to it). Missing required values stop the
 * process at start-up instead of failing half-way through a call.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const REPO_ROOT = path.join(__dirname, '..', '..');

function req(name) {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`Missing required setting ${name} in .env`);
  return v;
}
function opt(name, fallback = '') {
  const v = (process.env[name] || '').trim();
  return v || fallback;
}

function load({ strict = true } = {}) {
  const get = strict ? req : (n) => opt(n);
  return {
    repoRoot: REPO_ROOT,
    port: Number(opt('PORT', '3000')),
    publicBaseUrl: opt('PUBLIC_BASE_URL', 'http://127.0.0.1:3000'),

    dbUrl: get('SUPABASE_DB_URL'),
    sessionSecret: get('SESSION_SECRET'),
    toolSecret: get('VOICE_TOOL_SECRET'),
    texmlSecret: opt('TEXML_SECRET', ''),

    telnyx: {
      apiKey: get('TELNYX_API_KEY'),
      publicKey: get('TELNYX_PUBLIC_KEY'),
      assistantId: get('TELNYX_ASSISTANT_ID'),
      texmlAppId: get('TELNYX_TEXML_APP_ID'),
      phoneNumber: get('TELNYX_PHONE_NUMBER'),
      humanPhone: get('HUMAN_PHONE'),
    },

    calnode: {
      url: opt('CALNODE_URL', 'http://127.0.0.1:4000'),
      apiKey: opt('CALNODE_API_KEY'),
      eventSlug: opt('CALNODE_EVENT_SLUG', 'intro-call'),
    },

    n8n: {
      baseUrl: opt('N8N_BASE_URL', 'http://127.0.0.1:5678'),
      secret: get('N8N_WEBHOOK_SECRET'),
    },

    litellm: {
      url: opt('LITELLM_URL', 'http://127.0.0.1:4100'),
      appKey: get('LITELLM_APP_KEY'),
      model: opt('CHAT_LLM_MODEL', 'owner-agent'),
    },

    nats: { url: opt('NATS_URL', 'nats://127.0.0.1:4222'), stream: 'SAFI_TELEPHONY', subjectPrefix: 'safi.telephony' },
    s3: { bucket: get('S3_BUCKET'), region: opt('AWS_REGION', 'ap-southeast-2') },

    outbound: {
      maxAttempts: Number(opt('OUTBOUND_MAX_ATTEMPTS', '10')),
      approvalTtlMinutes: Number(opt('OUTBOUND_APPROVAL_TTL_MINUTES', '30')),
      maxPerDay: Number(opt('OUTBOUND_MAX_PER_DAY', '5')),
    },
  };
}

module.exports = { load, REPO_ROOT };
