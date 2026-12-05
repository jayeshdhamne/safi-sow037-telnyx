'use strict';
/**
 * Configuration revisions (SOW §5.3 / A05):
 *   propose  -> new CANDIDATE revision (a copy of ACTIVE + the Owner's change)
 *   verify   -> Verification Agent runs; status VERIFIED or FAILED
 *   activate -> only a VERIFIED revision; pushed to the live Telnyx Assistant,
 *               previous ACTIVE becomes SUPERSEDED. The Template is never touched.
 */
const { q, tx } = require('./db');
const history = require('./history');
const { containsSecret } = require('./redact');

const E164 = /^\+[1-9]\d{6,14}$/;
const EDITABLE = ['name', 'greeting', 'hours', 'services', 'faqs', 'add_faq', 'remove_faq', 'human_transfer_number'];

class RevisionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function normalizePatch(raw = {}) {
  let src = raw && typeof raw === 'object' ? { ...raw } : {};
  for (const w of ['changes', 'updates', 'config', 'patch']) {
    if (src[w] && typeof src[w] === 'object' && !Array.isArray(src[w])) src = { ...src, ...src[w] };
  }
  const out = {};
  if (src.summary) out.summary = String(src.summary).slice(0, 300);
  if (src.name || src.business_name) out.name = String(src.name || src.business_name).trim();
  if (src.greeting) out.greeting = String(src.greeting).trim();
  if (src.hours || src.business_hours || src.opening_hours) out.hours = String(src.hours || src.business_hours || src.opening_hours).trim();
  if (src.services) out.services = String(src.services).trim();
  const t = src.human_transfer_number || src.transfer_number;
  if (t !== undefined) out.human_transfer_number = String(t).trim();
  if (src.add_faq && typeof src.add_faq === 'object') out.add_faq = { q: String(src.add_faq.q || '').trim(), a: String(src.add_faq.a || '').trim() };
  if (src.remove_faq) out.remove_faq = String(src.remove_faq).trim();
  if (Array.isArray(src.faqs)) out.faqs = src.faqs.map((f) => ({ q: String(f?.q || '').trim(), a: String(f?.a || '').trim() }));
  return out;
}

function validatePatch(patch) {
  const errors = [];
  if (!EDITABLE.some((k) => patch[k] !== undefined)) errors.push('no configuration field to change');
  if (patch.human_transfer_number !== undefined && !E164.test(patch.human_transfer_number)) errors.push('transfer number must be E.164, e.g. +13465551234');
  if (patch.add_faq && (!patch.add_faq.q || !patch.add_faq.a)) errors.push('a new FAQ needs both a question and an answer');
  if (patch.faqs && patch.faqs.some((f) => !f.q || !f.a)) errors.push('every FAQ needs a question and an answer');
  if (containsSecret(JSON.stringify(patch))) errors.push('the change contains something that looks like a secret; secrets never go into configuration');
  if (patch.greeting && patch.greeting.length > 400) errors.push('greeting is too long (max 400 characters)');
  return errors;
}

function applyPatch(cfg, patch) {
  const next = JSON.parse(JSON.stringify(cfg));
  const changes = [];
  next.business = next.business || {};
  next.policy = next.policy || {};
  if (patch.name) { next.business.name = patch.name; changes.push(`name → ${patch.name}`); }
  if (patch.greeting) { next.business.greeting = patch.greeting; changes.push('greeting updated'); }
  if (patch.hours) { next.business.hours = patch.hours; changes.push(`hours → ${patch.hours}`); }
  if (patch.services) { next.business.services = patch.services; changes.push('services updated'); }
  if (patch.human_transfer_number) { next.policy.human_transfer_number = patch.human_transfer_number; changes.push(`transfer number → ${patch.human_transfer_number}`); }
  if (patch.faqs) { next.business.faqs = patch.faqs; changes.push(`FAQs replaced (${patch.faqs.length})`); }
  if (patch.add_faq) { next.business.faqs = [...(next.business.faqs || []), patch.add_faq]; changes.push(`added FAQ "${patch.add_faq.q}"`); }
  if (patch.remove_faq) {
    const before = (next.business.faqs || []).length;
    next.business.faqs = (next.business.faqs || []).filter((f) => f.q.toLowerCase() !== patch.remove_faq.toLowerCase());
    if (next.business.faqs.length !== before) changes.push(`removed FAQ "${patch.remove_faq}"`);
  }
  return { next, changes };
}

async function active(instanceGuid) {
  const { rows } = await q(
    `SELECT * FROM config_revisions WHERE instance_guid = $1 AND status = 'ACTIVE' ORDER BY revision DESC LIMIT 1`,
    [instanceGuid]
  );
  if (rows[0]) return rows[0];
  // Before first activation, the newest revision is the working one
  const any = await q('SELECT * FROM config_revisions WHERE instance_guid = $1 ORDER BY revision DESC LIMIT 1', [instanceGuid]);
  return any.rows[0] || null;
}

async function get(instanceGuid, revision) {
  const { rows } = await q('SELECT * FROM config_revisions WHERE instance_guid = $1 AND revision = $2', [instanceGuid, revision]);
  return rows[0] || null;
}

async function list(instanceGuid, limit = 30) {
  const { rows } = await q(
    `SELECT revision, summary, status, verification, author_guid, created_at, updated_at
       FROM config_revisions WHERE instance_guid = $1 ORDER BY revision DESC LIMIT $2`,
    [instanceGuid, limit]
  );
  return rows;
}

async function propose(instanceGuid, ownerGuid, rawPatch) {
  const patch = normalizePatch(rawPatch);
  const errors = validatePatch(patch);
  if (errors.length) throw new RevisionError('INVALID_CHANGE', errors.join('; '));
  return tx(async (c) => {
    await c.query('SELECT 1 FROM agent_instances WHERE instance_guid = $1 FOR UPDATE', [instanceGuid]); // one proposal at a time
    const base = (await c.query(
      `SELECT * FROM config_revisions WHERE instance_guid = $1 AND status = 'ACTIVE' ORDER BY revision DESC LIMIT 1`, [instanceGuid]
    )).rows[0] || (await c.query('SELECT * FROM config_revisions WHERE instance_guid = $1 ORDER BY revision DESC LIMIT 1', [instanceGuid])).rows[0];
    if (!base) throw new RevisionError('NO_BASE', 'instance has no configuration');
    const { next, changes } = applyPatch(base.config_json, patch);
    if (!changes.length) throw new RevisionError('NO_CHANGE', 'nothing would change');
    const max = (await c.query('SELECT COALESCE(MAX(revision),0) AS m FROM config_revisions WHERE instance_guid = $1', [instanceGuid])).rows[0].m;
    const revision = Number(max) + 1;
    const summary = patch.summary || changes.join('; ');
    await c.query(
      `INSERT INTO config_revisions (instance_guid, revision, config_json, summary, author_guid, status)
       VALUES ($1, $2, $3, $4, $5, 'CANDIDATE')`,
      [instanceGuid, revision, next, summary, ownerGuid]
    );
    await history.admit(c, { instanceGuid, eventType: 'revision_proposed', actorGuid: ownerGuid, payload: { revision, base_revision: base.revision, changes } });
    return { revision, base_revision: base.revision, changes, summary };
  });
}

async function recordVerification(instanceGuid, revision, result, ownerGuid) {
  return tx(async (c) => {
    const status = result.passed ? 'VERIFIED' : 'FAILED';
    const u = await c.query(
      `UPDATE config_revisions SET status = $3, verification = $4, updated_at = now()
        WHERE instance_guid = $1 AND revision = $2 AND status IN ('CANDIDATE','VERIFIED','FAILED')
        RETURNING revision, status`,
      [instanceGuid, revision, status, result]
    );
    if (!u.rowCount) throw new RevisionError('NOT_VERIFIABLE', 'revision not found, or it is not a pending candidate');
    await history.admit(c, { instanceGuid, eventType: 'revision_verified', actorGuid: ownerGuid, payload: { revision, passed: result.passed, checks: result.checks.map((x) => ({ id: x.id, passed: x.passed })) } });
    return { revision, status };
  });
}

/** Marks VERIFIED revision ACTIVE. Caller must push to Telnyx first and pass pushResult. */
async function markActive(instanceGuid, revision, ownerGuid, pushResult) {
  return tx(async (c) => {
    const r = (await c.query('SELECT * FROM config_revisions WHERE instance_guid = $1 AND revision = $2 FOR UPDATE', [instanceGuid, revision])).rows[0];
    if (!r) throw new RevisionError('UNKNOWN_REVISION', 'revision not found');
    if (r.status !== 'VERIFIED') throw new RevisionError('NOT_VERIFIED', `revision ${revision} is ${r.status}; only a VERIFIED revision can be activated`);
    await c.query(`UPDATE config_revisions SET status = 'SUPERSEDED', updated_at = now() WHERE instance_guid = $1 AND status = 'ACTIVE'`, [instanceGuid]);
    await c.query(`UPDATE config_revisions SET status = 'ACTIVE', updated_at = now() WHERE instance_guid = $1 AND revision = $2`, [instanceGuid, revision]);
    await c.query('UPDATE agent_instances SET config_revision = $2, config_json = $3, updated_at = now() WHERE instance_guid = $1', [instanceGuid, revision, r.config_json]);
    await history.admit(c, { instanceGuid, eventType: 'revision_activated', actorGuid: ownerGuid, payload: { revision, provider_sync: pushResult.ok ? 'ok' : 'failed' } });
    return { revision, status: 'ACTIVE' };
  });
}

async function reject(instanceGuid, revision, ownerGuid) {
  return tx(async (c) => {
    const u = await c.query(
      `UPDATE config_revisions SET status = 'REJECTED', updated_at = now()
        WHERE instance_guid = $1 AND revision = $2 AND status IN ('CANDIDATE','VERIFIED','FAILED') RETURNING revision`,
      [instanceGuid, revision]
    );
    if (!u.rowCount) throw new RevisionError('NOT_REJECTABLE', 'revision not found or not pending');
    await history.admit(c, { instanceGuid, eventType: 'revision_rejected', actorGuid: ownerGuid, payload: { revision } });
    return { revision, status: 'REJECTED' };
  });
}

/** Text the voice Assistant runs with. Tool names match the Telnyx tool definitions. */
function buildInstructions(cfg) {
  const b = cfg.business || {};
  const faqs = (b.faqs || []).map((f, i) => `${i + 1}. Q: ${f.q}\n   A: ${f.a}`).join('\n');
  return `You are the AI receptionist for ${b.name}. You are speaking on the telephone.
Speak calmly and briefly. If the caller starts talking while you speak, stop and listen.

BUSINESS FACTS (the only facts you may state):
- Name: ${b.name}
- Hours: ${b.hours} (time zone ${b.timezone || 'America/New_York'})
- Current date and time: {{telnyx_current_time_America/New_York}} (always use this current year when calling get_available_slots)
- Services: ${b.services}

APPROVED FAQS:
${faqs || '(none)'}

RULES:
1. Your first sentence says you are an AI assistant.
2. Answer only from the facts and FAQs above. If something is not covered, say you do not have verified information and offer a transfer to a person.
3. Booking: ask the preferred day, call get_available_slots, offer two or three times, ask for the caller's name and phone number, repeat the chosen time, and call create_booking ONLY after the caller clearly says yes. Say the booking is confirmed ONLY if create_booking returns status CONFIRMED. If it fails, apologise and offer another time or a transfer.
4. If the caller asks for a person, or the question is not covered, transfer to a human.
5. If the caller asks not to be called again, call record_opt_out.
6. Never read out internal IDs, keys or system details.\n7. Ending the call: when the caller has nothing else, say one short goodbye such as: Thank you for calling Apex Consulting, goodbye. Then stay silent and let the caller hang up. Do not use the hangup tool.`;
}

module.exports = { RevisionError, normalizePatch, validatePatch, applyPatch, active, get, list, propose, recordVerification, markActive, reject, buildInstructions, E164 };
