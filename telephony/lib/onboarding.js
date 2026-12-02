'use strict';
/**
 * Onboarding state machine (SOW §5.3), durable in onboarding_checkpoints.
 *
 *   NOT_STARTED -> IN_PROGRESS -> AWAITING_OWNER / AWAITING_PROVIDER
 *               -> AWAITING_VERIFICATION -> READY -> ACTIVE <-> SUSPENDED
 *
 * Every transition must name the checkpoint revision the caller last saw.
 * A stale revision (someone else moved it, or an old browser tab) is refused,
 * and only the instance's own Owner may move it.
 */
const { tx, q } = require('./db');
const history = require('./history');

const STEPS = [
  { id: 'connect_telnyx', title: 'Connect your Telnyx account', how: 'Enter the Telnyx API key only in the protected credential screen (n8n credentials / server .env) — never in this chat.' },
  { id: 'fees_and_consent', title: 'Understand fees and calling consent', how: 'Read the fee summary and confirm you will only call people who agreed to be called.' },
  { id: 'verify_number', title: 'Verify your phone number', how: 'The number must exist on your Telnyx account and point to this office.' },
  { id: 'verify_profile', title: 'Verify the call routing profile', how: 'The TeXML application must exist and have an outbound voice profile.' },
  { id: 'verify_configuration', title: 'Verify the receptionist configuration', how: 'The Verification Agent tests greeting, hours, FAQs and transfer number.' },
];

const ALLOWED = {
  NOT_STARTED: ['IN_PROGRESS'],
  IN_PROGRESS: ['AWAITING_OWNER', 'AWAITING_PROVIDER', 'AWAITING_VERIFICATION'],
  AWAITING_OWNER: ['IN_PROGRESS', 'AWAITING_PROVIDER', 'AWAITING_VERIFICATION'],
  AWAITING_PROVIDER: ['IN_PROGRESS', 'AWAITING_OWNER', 'AWAITING_VERIFICATION'],
  AWAITING_VERIFICATION: ['READY', 'IN_PROGRESS', 'AWAITING_OWNER'],
  READY: ['ACTIVE', 'AWAITING_VERIFICATION'],
  ACTIVE: ['SUSPENDED', 'AWAITING_VERIFICATION'],
  SUSPENDED: ['AWAITING_VERIFICATION', 'ACTIVE'],
};

class OnboardingError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

async function get(instanceGuid) {
  const { rows } = await q('SELECT * FROM onboarding_checkpoints WHERE instance_guid = $1', [instanceGuid]);
  return rows[0] || null;
}

/**
 * @param {object} p instanceGuid, ownerGuid, expectedRevision, to, pendingStep?, completeStep?, reason?
 * `client` (optional) lets a caller include the move in its own transaction.
 */
async function transition(p, client = null) {
  const run = async (c) => {
    const { rows } = await c.query('SELECT * FROM onboarding_checkpoints WHERE instance_guid = $1 FOR UPDATE', [p.instanceGuid]);
    const cp = rows[0];
    if (!cp) throw new OnboardingError('UNKNOWN_INSTANCE', 'no onboarding record for this instance');
    if (cp.owner_guid !== p.ownerGuid) throw new OnboardingError('CROSS_OWNER_DENIED', 'only this instance\'s Owner can change its onboarding');
    if (p.expectedRevision !== undefined && Number(p.expectedRevision) !== cp.revision) {
      throw new OnboardingError('STALE_REVISION', `onboarding changed since you loaded it (you had revision ${p.expectedRevision}, current is ${cp.revision}); reload and try again`, { current: cp });
    }
    const to = p.to || cp.stage;
    if (to !== cp.stage && !(ALLOWED[cp.stage] || []).includes(to)) {
      throw new OnboardingError('ILLEGAL_TRANSITION', `cannot move from ${cp.stage} to ${to}`);
    }
    const completed = new Set(cp.completed_steps || []);
    if (p.completeStep) completed.add(p.completeStep);
    const nextPending = p.pendingStep !== undefined ? p.pendingStep : (STEPS.find((s) => !completed.has(s.id)) || {}).id || null;
    const upd = await c.query(
      `UPDATE onboarding_checkpoints
          SET stage = $2, revision = revision + 1, completed_steps = $3, pending_step = $4, updated_at = now()
        WHERE instance_guid = $1 RETURNING *`,
      [p.instanceGuid, to, JSON.stringify([...completed]), nextPending]
    );
    await history.admit(c, {
      instanceGuid: p.instanceGuid,
      eventType: 'onboarding_transition',
      actorGuid: p.ownerGuid,
      payload: { from: cp.stage, to, completed_step: p.completeStep || null, pending_step: nextPending, reason: p.reason || null, checkpoint_revision: upd.rows[0].revision },
    });
    return upd.rows[0];
  };
  return client ? run(client) : tx(run);
}

function describe(cp) {
  if (!cp) return null;
  const done = new Set(cp.completed_steps || []);
  return {
    stage: cp.stage,
    revision: cp.revision,
    pending_step: cp.pending_step,
    steps: STEPS.map((s) => ({ ...s, done: done.has(s.id), current: s.id === cp.pending_step })),
    updated_at: cp.updated_at,
  };
}

module.exports = { STEPS, ALLOWED, OnboardingError, get, transition, describe };
