'use strict';
/**
 * Office service: every Owner operation and every Voice operation lives here,
 * so the HTTP API, the Owner chat agent and the MCP adapter all enforce the
 * SAME rules (ownership, suspension, consent, limits, idempotency).
 */
const crypto = require('crypto');
const { q, tx } = require('./db');
const history = require('./history');
const registry = require('./registry');
const onboarding = require('./onboarding');
const revisions = require('./revisions');
const verification = require('./verification');
const { maskPhone, hashPhone, redactText } = require('./redact');

class OfficeError extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); this.code = code; this.status = status; Object.assign(this, extra); }
}

const E164 = revisions.E164;

const FEES_TEXT = `Fees are charged by Telnyx to YOUR Telnyx account (check telnyx.com/pricing for current rates):
- the US phone number: about $1 per month;
- AI voice minutes (inbound or outbound): roughly $0.05–0.10 per minute including the call leg;
- transfers to a person add a second call leg while connected.
Consent: outbound calls may only go to people who agreed to be called for the stated purpose, and anyone who opts out is never called again.`;

function create({ settings, telnyx, n8n, llm }) {
  // ─── helpers ──────────────────────────────────────────────────────────────
  async function ownedInstance(ownerGuid, instanceGuid) {
    try {
      return await registry.assertOwner(instanceGuid, ownerGuid);
    } catch (e) {
      if (e.code === 'CROSS_OWNER_DENIED') throw new OfficeError(e.code, e.message, 403);
      if (e.code === 'UNKNOWN_INSTANCE') throw new OfficeError(e.code, e.message, 404);
      throw e;
    }
  }

  async function voiceInstance() {
    const inst = await registry.instanceByAssistant(settings.telnyx.assistantId);
    if (!inst) throw new OfficeError('NO_INSTANCE', 'no registered instance for this assistant', 503);
    return inst;
  }

  function ensureActive(inst, what) {
    if (inst.status !== 'ACTIVE') throw new OfficeError('SUSPENDED', `${what} refused: the receptionist is ${inst.status}`, 423);
  }

  async function admitSimple(instanceGuid, eventType, payload, { actorGuid = null, idempotencyKey = null } = {}) {
    return tx((c) => history.admit(c, { instanceGuid, eventType, payload, actorGuid, idempotencyKey }));
  }

  // ─── Owner: status ────────────────────────────────────────────────────────
  async function getStatus(ownerGuid, instanceGuid) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    const cp = await onboarding.get(instanceGuid);
    const act = await revisions.active(instanceGuid);
    const attempts = await outboundCounts(instanceGuid);
    return {
      instance_guid: inst.instance_guid,
      status: inst.status,
      assistant_id: inst.provider_assistant_id,
      phone_number: inst.assigned_number,
      active_revision: act ? { revision: act.revision, status: act.status, summary: act.summary } : null,
      business: act?.config_json?.business || null,
      transfer_number: act?.config_json?.policy?.human_transfer_number || null,
      onboarding: onboarding.describe(cp),
      outbound: { used: attempts.total, today: attempts.today, max_total: settings.outbound.maxAttempts, max_per_day: settings.outbound.maxPerDay },
    };
  }

  // ─── Owner: onboarding (A03 / A04) ───────────────────────────────────────
  async function runStep(step, inst, { acknowledge }) {
    switch (step) {
      case 'connect_telnyx': {
        const r = await telnyx.checkAccount();
        return r.ok ? { ok: true, note: `Telnyx account reachable (balance ${r.balance} ${r.currency})` }
          : { ok: false, waitFor: 'AWAITING_OWNER', reason: `Telnyx key not working: ${r.error}. Enter it in the protected credential screen, then continue.` };
      }
      case 'fees_and_consent':
        return acknowledge === true ? { ok: true, note: 'Fees and consent rules acknowledged' }
          : { ok: false, waitFor: 'AWAITING_OWNER', reason: 'Please read the fees and consent rules and confirm.', fees: FEES_TEXT };
      case 'verify_number': {
        const r = await telnyx.checkNumber(inst.assigned_number, inst.provider_texml_app_id);
        return r.ok ? { ok: true, note: `${maskPhone(inst.assigned_number)} verified (${r.status})` }
          : { ok: false, waitFor: 'AWAITING_PROVIDER', reason: r.error };
      }
      case 'verify_profile': {
        const r = await telnyx.checkTexmlApp(inst.provider_texml_app_id);
        return r.ok ? { ok: true, note: 'Routing profile verified (outbound voice profile present)' }
          : { ok: false, waitFor: 'AWAITING_PROVIDER', reason: r.error };
      }
      default:
        return { ok: false, waitFor: 'AWAITING_OWNER', reason: `unknown step ${step}` };
    }
  }

  async function advanceOnboarding(ownerGuid, instanceGuid, { expectedRevision, acknowledge } = {}) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    let cp = await onboarding.get(instanceGuid);
    if (expectedRevision === undefined || expectedRevision === null) {
      throw new OfficeError('REVISION_REQUIRED', 'send the onboarding revision you are looking at (expectedRevision)', 400);
    }
    const move = async (args) => {
      try {
        cp = await onboarding.transition({ instanceGuid, ownerGuid, ...args });
      } catch (e) {
        if (e.code === 'STALE_REVISION') throw new OfficeError(e.code, e.message, 409);
        if (e.code === 'CROSS_OWNER_DENIED') throw new OfficeError(e.code, e.message, 403);
        if (e.code === 'ILLEGAL_TRANSITION') throw new OfficeError(e.code, e.message, 409);
        throw e;
      }
      return cp;
    };

    if (cp.stage === 'NOT_STARTED') {
      await move({ expectedRevision, to: 'IN_PROGRESS', pendingStep: 'connect_telnyx', reason: 'onboarding started' });
      return { result: 'STARTED', onboarding: onboarding.describe(cp), fees: FEES_TEXT };
    }
    if (['READY', 'ACTIVE', 'SUSPENDED'].includes(cp.stage)) {
      if (Number(expectedRevision) !== cp.revision) throw new OfficeError('STALE_REVISION', 'onboarding changed since you loaded it; reload', 409);
      return { result: cp.stage === 'READY' ? 'READY_TO_ACTIVATE' : 'NOTHING_TO_DO', onboarding: onboarding.describe(cp) };
    }

    const step = cp.pending_step;
    if (step === 'verify_configuration') {
      if (cp.stage !== 'AWAITING_VERIFICATION') await move({ expectedRevision, to: 'AWAITING_VERIFICATION', pendingStep: step, reason: 'verifying configuration' });
      else if (Number(expectedRevision) !== cp.revision) throw new OfficeError('STALE_REVISION', 'onboarding changed since you loaded it; reload', 409);
      const latest = (await q('SELECT revision, status FROM config_revisions WHERE instance_guid = $1 ORDER BY revision DESC LIMIT 1', [instanceGuid])).rows[0];
      const v = latest.status === 'VERIFIED' ? { status: 'VERIFIED' } : await verifyRevision(ownerGuid, instanceGuid, latest.revision);
      if (v.status === 'VERIFIED') {
        await move({ expectedRevision: cp.revision, to: 'READY', completeStep: step, pendingStep: null, reason: `revision ${latest.revision} verified` });
        return { result: 'READY_TO_ACTIVATE', revision: latest.revision, onboarding: onboarding.describe(cp) };
      }
      await move({ expectedRevision: cp.revision, to: 'AWAITING_OWNER', pendingStep: step, reason: 'verification failed; fix the configuration' });
      return { result: 'VERIFICATION_FAILED', verification: v.verification, onboarding: onboarding.describe(cp) };
    }

    if (Number(expectedRevision) !== cp.revision) throw new OfficeError('STALE_REVISION', `onboarding changed since you loaded it (you had ${expectedRevision}, now ${cp.revision}); reload`, 409);
    const r = await runStep(step, inst, { acknowledge });
    if (r.ok) {
      const nextStage = cp.stage === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'IN_PROGRESS';
      await move({ expectedRevision: cp.revision, to: nextStage, completeStep: step, reason: r.note });
      return { result: 'STEP_DONE', step, note: r.note, onboarding: onboarding.describe(cp) };
    }
    await move({ expectedRevision: cp.revision, to: r.waitFor, pendingStep: step, reason: r.reason });
    return { result: r.waitFor, step, reason: r.reason, fees: r.fees, onboarding: onboarding.describe(cp) };
  }

  async function activateInstance(ownerGuid, instanceGuid, { expectedRevision } = {}) {
    await ownedInstance(ownerGuid, instanceGuid);
    const cp = await onboarding.get(instanceGuid);
    if (cp.stage !== 'READY') throw new OfficeError('NOT_READY', `onboarding is ${cp.stage}; it must be READY`, 409);
    if (Number(expectedRevision) !== cp.revision) throw new OfficeError('STALE_REVISION', 'onboarding changed since you loaded it; reload', 409);
    const verified = (await q(`SELECT revision FROM config_revisions WHERE instance_guid = $1 AND status = 'VERIFIED' ORDER BY revision DESC LIMIT 1`, [instanceGuid])).rows[0];
    if (verified) await activateRevision(ownerGuid, instanceGuid, verified.revision);
    await tx(async (c) => {
      await onboarding.transition({ instanceGuid, ownerGuid, expectedRevision: cp.revision, to: 'ACTIVE', pendingStep: null, reason: 'activated by Owner' }, c);
      await c.query(`UPDATE agent_instances SET status = 'ACTIVE', updated_at = now() WHERE instance_guid = $1`, [instanceGuid]);
    });
    return getStatus(ownerGuid, instanceGuid);
  }

  // ─── Owner: configuration revisions (A05) ────────────────────────────────
  async function proposeRevision(ownerGuid, instanceGuid, patch) {
    await ownedInstance(ownerGuid, instanceGuid);
    try {
      const p = await revisions.propose(instanceGuid, ownerGuid, patch);
      const v = await verifyRevision(ownerGuid, instanceGuid, p.revision);
      return { ...p, verification: v.verification, status: v.status };
    } catch (e) {
      if (e instanceof revisions.RevisionError) throw new OfficeError(e.code, e.message, 400);
      throw e;
    }
  }

  async function verifyRevision(ownerGuid, instanceGuid, revision) {
    await ownedInstance(ownerGuid, instanceGuid);
    const cand = await revisions.get(instanceGuid, revision);
    if (!cand) throw new OfficeError('UNKNOWN_REVISION', 'revision not found', 404);
    const base = await revisions.active(instanceGuid);
    const result = await verification.verify({
      candidate: cand.config_json,
      base: base && base.revision !== cand.revision ? base.config_json : null,
      llm,
      humanPhone: settings.telnyx.humanPhone,
    });
    try {
      const r = await revisions.recordVerification(instanceGuid, revision, result, ownerGuid);
      return { ...r, verification: result };
    } catch (e) {
      if (e instanceof revisions.RevisionError) throw new OfficeError(e.code, e.message, 409);
      throw e;
    }
  }

  async function activateRevision(ownerGuid, instanceGuid, revision) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    const r = await revisions.get(instanceGuid, revision);
    if (!r) throw new OfficeError('UNKNOWN_REVISION', 'revision not found', 404);
    if (r.status !== 'VERIFIED') throw new OfficeError('NOT_VERIFIED', `revision ${revision} is ${r.status}; only a VERIFIED revision can go live`, 409);
    const push = await telnyx.updateAssistant(inst.provider_assistant_id, {
      greeting: r.config_json.business.greeting,
      instructions: revisions.buildInstructions(r.config_json),
    });
    if (!push.ok) throw new OfficeError('PROVIDER_SYNC_FAILED', `Telnyx did not accept the update: ${push.error}. Nothing was changed.`, 502);
    try {
      return await revisions.markActive(instanceGuid, revision, ownerGuid, push);
    } catch (e) {
      if (e instanceof revisions.RevisionError) throw new OfficeError(e.code, e.message, 409);
      throw e;
    }
  }

  async function rejectRevision(ownerGuid, instanceGuid, revision) {
    await ownedInstance(ownerGuid, instanceGuid);
    try { return await revisions.reject(instanceGuid, revision, ownerGuid); } catch (e) {
      if (e instanceof revisions.RevisionError) throw new OfficeError(e.code, e.message, 409);
      throw e;
    }
  }

  // ─── Owner: suspend / resume (A15) ───────────────────────────────────────
  async function suspend(ownerGuid, instanceGuid, reason = 'Owner request') {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    if (inst.status === 'SUSPENDED') return getStatus(ownerGuid, instanceGuid);
    await tx(async (c) => {
      const cp = (await c.query('SELECT revision, stage FROM onboarding_checkpoints WHERE instance_guid = $1 FOR UPDATE', [instanceGuid])).rows[0];
      if (cp.stage === 'ACTIVE') await onboarding.transition({ instanceGuid, ownerGuid, expectedRevision: cp.revision, to: 'SUSPENDED', pendingStep: null, reason }, c);
      await c.query(`UPDATE agent_instances SET status = 'SUSPENDED', updated_at = now() WHERE instance_guid = $1`, [instanceGuid]);
      await history.admit(c, { instanceGuid, eventType: 'receptionist_suspended', actorGuid: ownerGuid, payload: { reason } });
    });
    return getStatus(ownerGuid, instanceGuid);
  }

  async function resume(ownerGuid, instanceGuid) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    if (inst.status !== 'SUSPENDED') throw new OfficeError('NOT_SUSPENDED', `receptionist is ${inst.status}`, 409);
    const act = await revisions.active(instanceGuid);
    // Fresh verification of the live configuration before anything reaches callers again
    const result = await verification.verify({ candidate: act.config_json, base: null, llm, humanPhone: settings.telnyx.humanPhone });
    await admitSimple(instanceGuid, 'resume_verification', { revision: act.revision, passed: result.passed, checks: result.checks.map((x) => ({ id: x.id, passed: x.passed })) }, { actorGuid: ownerGuid });
    if (!result.passed) throw new OfficeError('VERIFICATION_FAILED', 'fresh verification failed; the receptionist stays suspended', 409, { verification: result });
    await tx(async (c) => {
      const cp = (await c.query('SELECT revision, stage FROM onboarding_checkpoints WHERE instance_guid = $1 FOR UPDATE', [instanceGuid])).rows[0];
      if (cp.stage === 'SUSPENDED') await onboarding.transition({ instanceGuid, ownerGuid, expectedRevision: cp.revision, to: 'ACTIVE', pendingStep: null, reason: 'resumed after fresh verification' }, c);
      await c.query(`UPDATE agent_instances SET status = 'ACTIVE', updated_at = now() WHERE instance_guid = $1`, [instanceGuid]);
      await history.admit(c, { instanceGuid, eventType: 'receptionist_resumed', actorGuid: ownerGuid, payload: { revision: act.revision } });
    });
    return getStatus(ownerGuid, instanceGuid);
  }

  // ─── Owner: consent, approvals, opt-outs (A10 / A11) ─────────────────────
  async function outboundCounts(instanceGuid) {
    const { rows } = await q(
      `SELECT COUNT(*) FILTER (WHERE status IN ('DIALING','USED','FAILED')) AS total,
              COUNT(*) FILTER (WHERE status IN ('DIALING','USED','FAILED') AND updated_at > now() - interval '24 hours') AS today,
              COUNT(*) FILTER (WHERE status = 'DIALING' AND updated_at > now() - interval '10 minutes') AS dialing
         FROM outbound_approvals WHERE instance_guid = $1`,
      [instanceGuid]
    );
    return { total: Number(rows[0].total), today: Number(rows[0].today), dialing: Number(rows[0].dialing) };
  }

  async function recordConsent(ownerGuid, instanceGuid, { phone, purpose, evidence }) {
    await ownedInstance(ownerGuid, instanceGuid);
    if (!E164.test(String(phone || ''))) throw new OfficeError('INVALID_NUMBER', 'phone must be E.164, e.g. +13465551234');
    if (!purpose || !evidence) throw new OfficeError('CONSENT_INCOMPLETE', 'consent needs a purpose and how it was given');
    return tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO consents (instance_guid, phone, purpose, evidence, recorded_by) VALUES ($1,$2,$3,$4,$5) RETURNING consent_guid, recorded_at`,
        [instanceGuid, phone, String(purpose).slice(0, 200), String(evidence).slice(0, 300), ownerGuid]
      );
      await history.admit(c, { instanceGuid, eventType: 'consent_recorded', actorGuid: ownerGuid, payload: { consent_guid: rows[0].consent_guid, phone: maskPhone(phone), purpose } });
      return rows[0];
    });
  }

  async function revokeConsent(ownerGuid, instanceGuid, consentGuid) {
    await ownedInstance(ownerGuid, instanceGuid);
    return tx(async (c) => {
      const u = await c.query(`UPDATE consents SET revoked_at = now() WHERE consent_guid = $1 AND instance_guid = $2 AND revoked_at IS NULL RETURNING consent_guid`, [consentGuid, instanceGuid]);
      if (!u.rowCount) throw new OfficeError('UNKNOWN_CONSENT', 'consent not found or already revoked', 404);
      await history.admit(c, { instanceGuid, eventType: 'consent_revoked', actorGuid: ownerGuid, payload: { consent_guid: consentGuid } });
      return { consent_guid: consentGuid, revoked: true };
    });
  }

  async function optOut(instanceGuid, phone, source, actorGuid = null) {
    if (!E164.test(String(phone || ''))) throw new OfficeError('INVALID_NUMBER', 'phone must be E.164');
    return tx(async (c) => {
      await c.query(`INSERT INTO opt_outs (instance_guid, phone, source) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [instanceGuid, phone, source]);
      await c.query(`UPDATE outbound_approvals SET status = 'REVOKED', denial_reason = 'opted out', updated_at = now()
                      WHERE instance_guid = $1 AND to_number = $2 AND status IN ('PROPOSED','APPROVED')`, [instanceGuid, phone]);
      await history.admit(c, { instanceGuid, eventType: 'opt_out_recorded', actorGuid, payload: { phone: maskPhone(phone), source }, idempotencyKey: `optout:${instanceGuid}:${hashPhone(phone)}` });
      return { opted_out: true };
    });
  }

  /** Every rule an outbound call must pass. Returns null if allowed, else the denial reason. */
  async function outboundDenial(c, inst, toNumber, consentGuid) {
    if (inst.status !== 'ACTIVE') return `receptionist is ${inst.status}`;
    const oo = await c.query('SELECT 1 FROM opt_outs WHERE instance_guid = $1 AND phone = $2', [inst.instance_guid, toNumber]);
    if (oo.rowCount) return 'number has opted out';
    const consent = consentGuid
      ? await c.query('SELECT consent_guid FROM consents WHERE consent_guid = $1 AND instance_guid = $2 AND phone = $3 AND revoked_at IS NULL', [consentGuid, inst.instance_guid, toNumber])
      : await c.query('SELECT consent_guid FROM consents WHERE instance_guid = $1 AND phone = $2 AND revoked_at IS NULL ORDER BY recorded_at DESC LIMIT 1', [inst.instance_guid, toNumber]);
    if (!consent.rowCount) return 'no recorded consent for this number';
    const counts = await outboundCounts(inst.instance_guid);
    if (counts.total >= settings.outbound.maxAttempts) return `test limit reached (${counts.total}/${settings.outbound.maxAttempts})`;
    if (counts.today >= settings.outbound.maxPerDay) return `daily limit reached (${counts.today}/${settings.outbound.maxPerDay})`;
    if (counts.dialing > 0) return 'another outbound call is in progress (one at a time)';
    return null;
  }

  async function requestOutbound(ownerGuid, instanceGuid, { to, purpose }) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    if (!E164.test(String(to || ''))) throw new OfficeError('INVALID_NUMBER', 'destination must be E.164, e.g. +13465551234');
    if (!purpose) throw new OfficeError('PURPOSE_REQUIRED', 'state the purpose of the call');
    return tx(async (c) => {
      const consent = (await c.query('SELECT consent_guid FROM consents WHERE instance_guid = $1 AND phone = $2 AND revoked_at IS NULL ORDER BY recorded_at DESC LIMIT 1', [instanceGuid, to])).rows[0];
      const denial = await outboundDenial(c, inst, to, consent?.consent_guid);
      const status = denial ? 'DENIED' : 'PROPOSED';
      const { rows } = await c.query(
        `INSERT INTO outbound_approvals (instance_guid, owner_guid, to_number, purpose, consent_guid, status, expires_at, denial_reason)
         VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' minutes')::interval, $8)
         RETURNING approval_guid, status, expires_at, denial_reason`,
        [instanceGuid, ownerGuid, to, String(purpose).slice(0, 200), consent?.consent_guid || null, status, String(settings.outbound.approvalTtlMinutes), denial]
      );
      await history.admit(c, { instanceGuid, eventType: denial ? 'outbound_denied' : 'outbound_proposed', actorGuid: ownerGuid, payload: { approval_guid: rows[0].approval_guid, to: maskPhone(to), purpose, reason: denial } });
      return { ...rows[0], to: maskPhone(to), purpose };
    });
  }

  async function revokeOutbound(ownerGuid, instanceGuid, approvalGuid) {
    await ownedInstance(ownerGuid, instanceGuid);
    return tx(async (c) => {
      const u = await c.query(`UPDATE outbound_approvals SET status = 'REVOKED', updated_at = now() WHERE approval_guid = $1 AND instance_guid = $2 AND status IN ('PROPOSED','APPROVED') RETURNING approval_guid`, [approvalGuid, instanceGuid]);
      if (!u.rowCount) throw new OfficeError('NOT_REVOCABLE', 'approval not found or already used', 409);
      await history.admit(c, { instanceGuid, eventType: 'outbound_revoked', actorGuid: ownerGuid, payload: { approval_guid: approvalGuid } });
      return { approval_guid: approvalGuid, status: 'REVOKED' };
    });
  }

  /** Owner presses Approve & Dial. Single use, re-checks every rule, one call at a time. */
  async function approveOutbound(ownerGuid, instanceGuid, approvalGuid) {
    const inst = await ownedInstance(ownerGuid, instanceGuid);
    const claimed = await tx(async (c) => {
      await c.query('SELECT 1 FROM agent_instances WHERE instance_guid = $1 FOR UPDATE', [instanceGuid]); // serialise dials per instance
      const a = (await c.query('SELECT * FROM outbound_approvals WHERE approval_guid = $1 AND instance_guid = $2 FOR UPDATE', [approvalGuid, instanceGuid])).rows[0];
      if (!a) throw new OfficeError('UNKNOWN_APPROVAL', 'approval not found', 404);
      if (a.owner_guid !== ownerGuid) throw new OfficeError('CROSS_OWNER_DENIED', 'approval belongs to another Owner', 403);
      let denial = null;
      if (a.status !== 'PROPOSED') denial = `approval is ${a.status}`;
      else if (new Date(a.expires_at) < new Date()) denial = 'approval expired';
      else denial = await outboundDenial(c, inst, a.to_number, a.consent_guid);
      if (denial) {
        if (a.status === 'PROPOSED') await c.query(`UPDATE outbound_approvals SET status = 'DENIED', denial_reason = $2, updated_at = now() WHERE approval_guid = $1`, [approvalGuid, denial]);
        await history.admit(c, { instanceGuid, eventType: 'outbound_denied', actorGuid: ownerGuid, payload: { approval_guid: approvalGuid, reason: denial } });
        return { denied: denial };
      }
      await c.query(`UPDATE outbound_approvals SET status = 'DIALING', updated_at = now() WHERE approval_guid = $1`, [approvalGuid]);
      await history.admit(c, { instanceGuid, eventType: 'outbound_approved', actorGuid: ownerGuid, payload: { approval_guid: approvalGuid, to: maskPhone(a.to_number), purpose: a.purpose } });
      return { approval: a };
    });
    if (claimed.denied) throw new OfficeError('OUTBOUND_DENIED', `Not dialled: ${claimed.denied}`, 403);

    const a = claimed.approval;
    let result;
    try {
      result = await n8n.dial({
        approval_guid: a.approval_guid,
        from: inst.assigned_number,
        to: a.to_number,
        texml_app_id: inst.provider_texml_app_id,
        assistant_id: inst.provider_assistant_id,
      });
    } catch (e) {
      await tx(async (c) => {
        await c.query(`UPDATE outbound_approvals SET status = 'FAILED', denial_reason = $2, updated_at = now() WHERE approval_guid = $1`, [a.approval_guid, String(e.message).slice(0, 200)]);
        await history.admit(c, { instanceGuid, eventType: 'outbound_failed', actorGuid: ownerGuid, payload: { approval_guid: a.approval_guid, error: String(e.message).slice(0, 200) } });
      });
      throw new OfficeError('DIAL_FAILED', `Telnyx did not start the call: ${e.message}`, 502);
    }
    const callId = result?.provider_call_id || result?.call_sid || result?.data?.call_sid || null;
    await tx(async (c) => {
      await c.query(`UPDATE outbound_approvals SET status = 'USED', provider_call_id = $2, updated_at = now() WHERE approval_guid = $1`, [a.approval_guid, callId]);
      await history.admit(c, { instanceGuid, eventType: 'outbound_dialed', actorGuid: ownerGuid, payload: { approval_guid: a.approval_guid, provider_call_id: callId, to: maskPhone(a.to_number) } });
    });
    return { approval_guid: a.approval_guid, status: 'DIALED', provider_call_id: callId };
  }

  async function listOutbound(ownerGuid, instanceGuid) {
    await ownedInstance(ownerGuid, instanceGuid);
    const ap = await q(`SELECT approval_guid, to_number, purpose, status, expires_at, denial_reason, provider_call_id, created_at
                          FROM outbound_approvals WHERE instance_guid = $1 ORDER BY created_at DESC LIMIT 30`, [instanceGuid]);
    const cs = await q(`SELECT consent_guid, phone, purpose, evidence, recorded_at, revoked_at FROM consents WHERE instance_guid = $1 ORDER BY recorded_at DESC LIMIT 30`, [instanceGuid]);
    const oo = await q('SELECT phone, source, recorded_at FROM opt_outs WHERE instance_guid = $1 ORDER BY recorded_at DESC', [instanceGuid]);
    return {
      approvals: ap.rows.map((r) => ({ ...r, to_number: maskPhone(r.to_number) })),
      consents: cs.rows.map((r) => ({ ...r, phone: maskPhone(r.phone) })),
      opt_outs: oo.rows.map((r) => ({ ...r, phone: maskPhone(r.phone) })),
    };
  }

  async function callHistory(ownerGuid, instanceGuid, limit = 50) {
    await ownedInstance(ownerGuid, instanceGuid);
    const events = await history.recent(instanceGuid, limit);
    const bookings = await q(`SELECT booking_id, start_at, contact_name, history_seq, created_at FROM booking_links WHERE instance_guid = $1 ORDER BY created_at DESC LIMIT 30`, [instanceGuid]);
    return { events, bookings: bookings.rows };
  }

  // ─── Voice operations (called by the Telnyx Assistant) ───────────────────
  async function businessInfo() {
    const inst = await voiceInstance();
    ensureActive(inst, 'tool call');
    const b = inst.config_json.business || {};
    return { name: b.name, hours: b.hours, timezone: b.timezone, services: b.services, faqs: b.faqs || [] };
  }

  function slotLabel(iso, tz) {
    try {
      return new Date(iso).toLocaleString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { return iso; }
  }

  async function availableSlots({ date } = {}) {
    const inst = await voiceInstance();
    ensureActive(inst, 'tool call');
    const tz = inst.config_json.business?.timezone || 'America/New_York';
    const today = new Date().toISOString().slice(0, 10);
    let from = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : today;
    if (Number(from.slice(0, 4)) < Number(today.slice(0, 4))) from = `${today.slice(0, 4)}${from.slice(4)}`;
    if (from < today) from = today;
    const toD = new Date(`${from}T00:00:00Z`); toD.setUTCDate(toD.getUTCDate() + 2);
    const r = await n8n.slots({ event_slug: settings.calnode.eventSlug, from, to: toD.toISOString().slice(0, 10), tz });
    const slots = (r.slots || []).filter((s) => !s.taken).slice(0, 6).map((s) => ({ start: s.start, label: slotLabel(s.start, tz) }));
    return { timezone: tz, slots, note: slots.length ? 'Offer two or three of these times.' : 'No free times in this range; offer another day or a transfer.' };
  }

  function bookingKey(instanceGuid, start, phone) {
    return crypto.createHash('sha256').update(`${instanceGuid}|${settings.calnode.eventSlug}|${new Date(start).toISOString()}|${String(phone || '').replace(/\D/g, '')}`).digest('hex').slice(0, 40);
  }

  async function createBooking({ name, phone, start }) {
    const inst = await voiceInstance();
    ensureActive(inst, 'booking');
    if (!name || !start || Number.isNaN(Date.parse(start))) throw new OfficeError('BOOKING_INCOMPLETE', 'need the caller name and the exact slot start time');
    const startIso = new Date(start).toISOString().replace('.000Z', 'Z');
    const key = bookingKey(inst.instance_guid, startIso, phone);

    const prior = await q('SELECT booking_id, start_at FROM booking_links WHERE idempotency_key = $1', [key]);
    if (prior.rowCount) return { status: 'CONFIRMED', booking_id: prior.rows[0].booking_id, start: new Date(prior.rows[0].start_at).toISOString().replace('.000Z', 'Z'), duplicate: true };

    const digits = String(phone || '').replace(/\D/g, '') || 'unknown';
    let res;
    try {
      res = await n8n.book({
        event_type_slug: settings.calnode.eventSlug,
        start_at: startIso,
        name: String(name).slice(0, 100),
        email: `caller-${digits}@phone.invalid`,
        phone: '', // Calnode 0.14.0 rejects phone when allow_phone_call=false; real phone saved in booking_links
        timezone: inst.config_json.business?.timezone || 'America/New_York',
      }, key);
    } catch (e) {
      if (e.status === 409 || /no longer available/i.test(e.message)) {
        await admitSimple(inst.instance_guid, 'booking_unavailable', { start: startIso });
        let alternatives = [];
        try { alternatives = (await availableSlots({ date: startIso.slice(0, 10) })).slots.filter((x) => Date.parse(x.start) !== Date.parse(startIso)).slice(0, 3); } catch {}
        return { status: 'UNAVAILABLE', message: 'That time was just taken. Offer one of the alternatives.', alternatives };
      }
      await admitSimple(inst.instance_guid, 'booking_failed', { start: startIso, error: String(e.message).slice(0, 200) });
      return { status: 'FAILED', message: 'The booking could not be confirmed. Do NOT say it is booked; offer another time or a transfer.' };
    }
    const booking = res.booking || res;
    if (!booking?.id) {
      await admitSimple(inst.instance_guid, 'booking_failed', { start: startIso, error: 'no booking id returned' });
      return { status: 'FAILED', message: 'The booking could not be confirmed. Do NOT say it is booked.' };
    }
    await tx(async (c) => {
      const h = await history.admit(c, {
        instanceGuid: inst.instance_guid,
        eventType: 'booking_created',
        payload: { booking_id: booking.id, start: booking.start_at || startIso, contact: maskPhone(phone), event_type: settings.calnode.eventSlug, replayed: Boolean(res.replayed) },
        idempotencyKey: `booking:${key}`,
      });
      await c.query(
        `INSERT INTO booking_links (booking_id, instance_guid, start_at, contact_name, contact_phone, idempotency_key, history_seq)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [booking.id, inst.instance_guid, booking.start_at || startIso, String(name).slice(0, 100), phone || null, key, h.logical_seq]
      );
    });
    return { status: 'CONFIRMED', booking_id: booking.id, start: booking.start_at || startIso, label: slotLabel(booking.start_at || startIso, inst.config_json.business?.timezone || 'America/New_York') };
  }

  async function voiceOptOut({ phone }) {
    const inst = await voiceInstance();
    await optOut(inst.instance_guid, phone, 'caller request on a call');
    return { status: 'OPTED_OUT', message: 'Tell the caller they will not be called again.' };
  }

  // ─── Inbound call routing + provider events (A06, A12, A13, A14) ─────────
  async function inboundDecision({ callSid, from }) {
    const inst = await voiceInstance();
    const allowed = inst.status === 'ACTIVE';
    await admitSimple(inst.instance_guid, allowed ? 'inbound_call' : 'inbound_call_refused', { caller: maskPhone(from), call: callSid || null, status: inst.status },
      { idempotencyKey: callSid ? `inbound:${callSid}` : null });
    return { allowed, assistantId: inst.provider_assistant_id };
  }

  async function processProviderEvent(event, { replay = false, eventId: headerEventId } = {}) {
    const inst = await voiceInstance();
    let eventId, eventType, payload;
    if (event?.data) {
      const data = event.data;
      eventId = data.id;
      eventType = data.event_type || 'unknown';
      payload = data.payload || {};
    } else if (event && (event.CallSid || event.CallControlId || event.CallStatus)) {
      const status = String(event.CallStatus || 'callback').toLowerCase();
      const ccid = event.CallControlId || event.CallSid || null;
      eventId = headerEventId || (ccid ? `texml:${ccid}:${status}${event.SequenceNumber ? ':' + event.SequenceNumber : ''}` : null);
      eventType = status;
      payload = { call_control_id: ccid, from: event.From || null, to: event.To || null, state: status, conversation_id: event.ConversationId || null };
    } else {
      eventId = null;
    }
    if (!eventId) throw new OfficeError('NO_EVENT_ID', 'event has no id', 400);
    const outcome = await tx(async (c) => {
      const ins = await c.query(
        `INSERT INTO verified_event_inbox (office_guid, provider_account, provider_event_id, event_type, signature_verified)
         VALUES ($1, 'telnyx', $2, $3, true) ON CONFLICT DO NOTHING RETURNING provider_event_id`,
        [inst.office_guid, eventId, eventType]
      );
      if (!ins.rowCount) return { deduplicated: true };
      const h = await history.admit(c, {
        instanceGuid: inst.instance_guid,
        eventType: `telnyx.${eventType}`,
        payload: { event_id: eventId, call_control_id: payload.call_control_id || null, from: maskPhone(payload.from), to: maskPhone(payload.to), state: payload.state || null, replay },
        idempotencyKey: `telnyx:${eventId}`,
      });
      return { deduplicated: false, logical_seq: h.logical_seq };
    });
    if (!outcome.deduplicated && /hangup|conversation[._]ended|call\.ended|completed/.test(eventType) && payload.call_control_id) {
      setTimeout(() => captureTranscript(inst, payload.call_control_id).catch((e) => console.warn('[transcript]', e.message)), 20000).unref();
    }
    return { event_id: eventId, event_type: eventType, ...outcome };
  }

  async function captureTranscript(inst, callControlId) {
    const r = await telnyx.conversationMessagesForCall(callControlId);
    if (!r.ok) {
      await admitSimple(inst.instance_guid, 'conversation_evidence_unavailable', { call_control_id: callControlId, reason: String(r.error).slice(0, 200) }, { idempotencyKey: `transcript-miss:${callControlId}` });
      return;
    }
    const lines = (r.messages || []).slice(0, 80).map((m) => ({ role: m.role, text: redactText(m.text || m.content || '').slice(0, 300) })).filter((l) => l.text);
    await admitSimple(inst.instance_guid, 'conversation_evidence', { call_control_id: callControlId, conversation_id: r.conversation_id, lines }, { idempotencyKey: `transcript:${callControlId}` });
  }

  // ─── Health (A01) ─────────────────────────────────────────────────────────
  async function health(delivery) {
    const out = {};
    try { await q('SELECT 1'); out.supabase = true; } catch { out.supabase = false; }
    out.n8n = await n8n.healthy();
    out.litellm = await llm.healthy();
    out.nats = delivery ? await delivery.natsHealthy() : false;
    try {
      const r = await q(`SELECT COUNT(*) FILTER (WHERE s3_archived) AS a, COUNT(*) AS n FROM history_outbox WHERE created_at > now() - interval '1 day'`);
      out.s3_history = Number(r.rows[0].n) === 0 ? 'no events today' : `${r.rows[0].a}/${r.rows[0].n} archived`;
    } catch { out.s3_history = 'unknown'; }
    try {
      const axios = require('axios');
      const c = await axios.get(`${settings.calnode.url}/healthz`, { timeout: 3000 });
      out.calnode = c.status === 200;
    } catch { out.calnode = false; }
    return out;
  }

  // ─── Owner: create an Instance from the registered Template (A02) ────────
  function seedConfig() {
    const fs = require('fs');
    const path = require('path');
    return JSON.parse(fs.readFileSync(path.join(settings.repoRoot, 'config.json'), 'utf8'));
  }

  async function createInstanceFor(ownerGuid, a) {
    const seed = seedConfig();
    try {
      const r = await registry.createInstance({
        ownerGuid,
        officeGuid: a.office_guid,
        templateGuid: a.template_guid,
        parentGuid: a.parent_guid || null,
        provider: { assistant_id: a.assistant_id, texml_app_id: a.texml_app_id, phone_number: a.phone_number },
        business: {
          hours: seed.business.hours, services: seed.business.services, greeting: seed.business.greeting, faqs: seed.business.faqs,
          ...(a.business || {}),
        },
        policy: { ...seed.policy, human_transfer_number: settings.telnyx.humanPhone, ...(a.policy || {}) },
        tools: [
          { name: 'get_business_info', type: 'webhook', endpoint: `${settings.publicBaseUrl}/tools/business-info` },
          { name: 'get_available_slots', type: 'webhook', endpoint: `${settings.publicBaseUrl}/tools/slots` },
          { name: 'create_booking', type: 'webhook', endpoint: `${settings.publicBaseUrl}/tools/book` },
          { name: 'record_opt_out', type: 'webhook', endpoint: `${settings.publicBaseUrl}/tools/opt-out` },
          { name: 'transfer', type: 'native' },
        ],
        bindings: a.bindings,
        status: 'INACTIVE',
      });
      await admitSimple(r.instance_guid, 'instance_registered', { template_guid: a.template_guid, office_guid: a.office_guid, assistant_id: a.assistant_id }, { actorGuid: ownerGuid });
      return { instance_guid: r.instance_guid, status: 'INACTIVE' };
    } catch (e) {
      if (e instanceof registry.RegistryError) throw new OfficeError(e.code, e.message, e.code === 'CROSS_OWNER_DENIED' ? 403 : e.code === 'DUPLICATE_REGISTRATION' ? 409 : 400);
      throw e;
    }
  }

  return {
    FEES_TEXT,
    createInstanceFor,
    getStatus, advanceOnboarding, activateInstance,
    proposeRevision, verifyRevision, activateRevision, rejectRevision,
    suspend, resume,
    recordConsent, revokeConsent, requestOutbound, approveOutbound, revokeOutbound, listOutbound,
    optOutByOwner: async (ownerGuid, instanceGuid, phone) => { await ownedInstance(ownerGuid, instanceGuid); return optOut(instanceGuid, phone, 'owner request', ownerGuid); },
    callHistory,
    businessInfo, availableSlots, createBooking, voiceOptOut,
    inboundDecision, processProviderEvent, captureTranscript,
    health,
  };
}

module.exports = { create, OfficeError };
