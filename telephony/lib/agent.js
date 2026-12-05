'use strict';
/**
 * Owner chat agent (Onboarding + Configuration Agent) behind assistant-ui.
 * The model can only PROPOSE. Anything that changes the live system comes back
 * to the UI as a card the Owner must press (activate revision, dial, suspend).
 * Secrets typed into chat are blocked before they reach any model or log.
 */
const { containsSecret } = require('./redact');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'propose_config_change',
      description: 'Prepare a change to greeting, hours, services, business name, FAQs or the human transfer number. Creates a candidate revision that is verified automatically; the Owner then approves it.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'One-line description of the change' },
          greeting: { type: 'string', description: 'New greeting; must say it is an AI assistant' },
          hours: { type: 'string' },
          services: { type: 'string' },
          name: { type: 'string', description: 'Business name' },
          human_transfer_number: { type: 'string', description: 'E.164, e.g. +13465551234' },
          add_faq: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } }, required: ['q', 'a'] },
          remove_faq: { type: 'string', description: 'Exact question text of an FAQ to remove' },
        },
        required: ['summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'record_consent',
      description: 'Prepare a consent record for a person who agreed to receive an AI call. The Owner confirms it on a card.',
      parameters: {
        type: 'object',
        properties: { phone: { type: 'string' }, purpose: { type: 'string' }, evidence: { type: 'string', description: 'How and when consent was given' } },
        required: ['phone', 'purpose', 'evidence'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_outbound_call',
      description: 'Prepare one outbound AI call to a consenting person. The Owner approves it on a card before anything is dialled.',
      parameters: { type: 'object', properties: { to: { type: 'string' }, purpose: { type: 'string' } }, required: ['to', 'purpose'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_status_change',
      description: 'Prepare suspending or resuming the receptionist. The Owner confirms on a card.',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['SUSPEND', 'RESUME'] }, reason: { type: 'string' } }, required: ['action'] },
    },
  },
  {
    type: 'function',
    function: { name: 'get_status', description: 'Read the live status, onboarding stage and active configuration.', parameters: { type: 'object', properties: {} } },
  },
];

function systemPrompt(status, feesText) {
  const ob = status.onboarding || {};
  return `You are the SAFI Office assistant for a non-technical business Owner. You help them onboard and run their AI phone receptionist.

LIVE STATE (from the server, trust only this):
- Receptionist: ${status.status}; phone ${status.phone_number}
- Onboarding: ${ob.stage} (next step: ${ob.pending_step || 'none'})
- Active configuration revision: ${status.active_revision ? status.active_revision.revision : 'none'}
- Business: ${JSON.stringify(status.business || {})}
- Transfer number: ${status.transfer_number}
- Outbound calls used: ${status.outbound.used}/${status.outbound.max_total}

FEES AND CONSENT (explain when asked or during onboarding):
${feesText}

RULES:
1. Never ask for, accept or repeat API keys, passwords or tokens. Credentials are entered only in the protected credential screen (n8n credentials / the server's .env), never in chat.
2. You cannot change anything yourself. For configuration changes call propose_config_change; for calls call propose_outbound_call (consent must be recorded first with record_consent); for suspend/resume call propose_status_change. Then tell the Owner to review the card.
3. Never claim something happened unless the server state above shows it.
4. Onboarding steps are advanced with the "Continue onboarding" button in the side panel, not by you.
5. Be brief, friendly and plain. Refuse unrelated requests politely.`;
}

function create({ office, llm }) {
  const pending = new Map(); // short-lived cards for consent/status (revisions + approvals are stored in the database)

  function card(kind, title, details, actions, extra = {}) {
    const id = `${kind}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const c = { id, kind, title, details, actions, ...extra };
    if (['consent', 'status_change'].includes(kind)) {
      if (pending.size > 200) { const cutoff = Date.now() - 30 * 60 * 1000; for (const [k, v] of pending) if (v.created < cutoff) pending.delete(k); }
      pending.set(id, { ...c, created: Date.now() });
    }
    return c;
  }

  async function chat(owner, instanceGuid, messages) {
    const last = String(messages[messages.length - 1]?.content || '');
    if (containsSecret(last)) {
      return {
        reply: 'I blocked that message: it looks like it contains a key or password, so it was not sent to the AI model or saved. Enter credentials only in the protected credential screen.',
        cards: [],
        security_blocked: true,
      };
    }
    const status = await office.getStatus(owner.owner_guid, instanceGuid);
    const history = messages.slice(-12).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 4000) }));
    const msg = await llm.chat([{ role: 'system', content: systemPrompt(status, office.FEES_TEXT) }, ...history], { tools: TOOLS });
    let reply = msg.content || '';
    const cards = [];

    for (const tc of (msg.tool_calls || []).slice(0, 2)) {
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
      const name = tc.function?.name;
      try {
        if (name === 'propose_config_change') {
          const r = await office.proposeRevision(owner.owner_guid, instanceGuid, args);
          cards.push(card('revision', `Revision ${r.revision}: ${r.summary}`, {
            changes: r.changes, verification: r.verification?.checks?.map((c) => ({ check: c.id, passed: c.passed, detail: c.detail })), status: r.status,
          }, r.status === 'VERIFIED' ? ['activate', 'reject'] : ['reject'], { revision: r.revision }));
          if (!reply) reply = r.status === 'VERIFIED'
            ? 'I prepared and verified the change. Review it below and press **Activate** to put it live.'
            : 'I prepared the change, but verification failed. See the failed checks below.';
        } else if (name === 'record_consent') {
          cards.push(card('consent', `Record consent for ${args.phone}`, args, ['confirm', 'dismiss'], { payload: args, ownerGuid: owner.owner_guid, instanceGuid }));
          if (!reply) reply = 'Please confirm this consent record below.';
        } else if (name === 'propose_outbound_call') {
          const a = await office.requestOutbound(owner.owner_guid, instanceGuid, args);
          if (a.status === 'DENIED') {
            cards.push(card('outbound', `Call to ${a.to} was refused`, { reason: a.denial_reason, purpose: a.purpose }, [], { approval_guid: a.approval_guid }));
            if (!reply) reply = `I could not prepare that call: ${a.denial_reason}.`;
          } else {
            cards.push(card('outbound', `Outbound AI call to ${a.to}`, { purpose: a.purpose, expires_at: a.expires_at }, ['dial', 'revoke'], { approval_guid: a.approval_guid }));
            if (!reply) reply = 'Review the call below. Nothing is dialled until you press **Approve & dial**.';
          }
        } else if (name === 'propose_status_change') {
          cards.push(card('status_change', args.action === 'SUSPEND' ? 'Suspend the receptionist' : 'Resume the receptionist', args, ['confirm', 'dismiss'], { payload: args, ownerGuid: owner.owner_guid, instanceGuid }));
          if (!reply) reply = 'Please confirm below.';
        } else if (name === 'get_status') {
          reply = reply || `Receptionist is **${status.status}**, onboarding is **${status.onboarding?.stage}**, live configuration is revision ${status.active_revision?.revision ?? 'none'}.`;
        }
      } catch (e) {
        reply = `${reply ? `${reply}\n\n` : ''}I could not prepare that: ${e.message}`;
      }
    }
    return { reply: reply || 'OK.', cards, model: llm.model };
  }

  async function act(owner, instanceGuid, { card_id: cardId, kind, action, revision, approval_guid: approvalGuid }) {
    if (kind === 'revision') {
      if (action === 'activate') return office.activateRevision(owner.owner_guid, instanceGuid, Number(revision));
      if (action === 'reject') return office.rejectRevision(owner.owner_guid, instanceGuid, Number(revision));
    }
    if (kind === 'outbound') {
      if (action === 'dial') return office.approveOutbound(owner.owner_guid, instanceGuid, approvalGuid);
      if (action === 'revoke') return office.revokeOutbound(owner.owner_guid, instanceGuid, approvalGuid);
    }
    const c = pending.get(cardId);
    if (!c || Date.now() - c.created > 30 * 60 * 1000) throw Object.assign(new Error('this card expired; ask again'), { status: 410 });
    if (c.ownerGuid !== owner.owner_guid || c.instanceGuid !== instanceGuid) throw Object.assign(new Error('card does not belong to this owner or instance'), { status: 403 });
    pending.delete(cardId);
    if (action === 'dismiss') return { dismissed: true };
    if (c.kind === 'consent' && action === 'confirm') return office.recordConsent(owner.owner_guid, instanceGuid, c.payload);
    if (c.kind === 'status_change' && action === 'confirm') {
      return c.payload.action === 'SUSPEND' ? office.suspend(owner.owner_guid, instanceGuid, c.payload.reason) : office.resume(owner.owner_guid, instanceGuid);
    }
    throw Object.assign(new Error('unknown action'), { status: 400 });
  }

  return { chat, act, TOOLS };
}

module.exports = { create };
