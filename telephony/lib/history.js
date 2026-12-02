'use strict';
/**
 * History = append-only record of every admitted event (SOW §5.6).
 *
 *   admit()      -> one INSERT inside the caller's transaction. Logical Time is
 *                   the row's logical_seq. An idempotency key makes a replayed
 *                   event a no-op (returns the original row, duplicate: true).
 *   dispatcher   -> AFTER commit, publishes the minimized event to NATS JetStream
 *                   and archives it in S3, then sets the two delivery flags.
 *                   Crash between commit and delivery = it is retried later
 *                   (outbox pattern), never lost and never double-admitted.
 */
const { q } = require('./db');

let deliver = null;          // set by startDispatcher
let timer = null;
let running = false;

async function admit(client, { instanceGuid, eventType, payload, idempotencyKey = null, actorGuid = null }) {
  const ins = await client.query(
    `INSERT INTO history_outbox (instance_guid, event_type, minimized_payload, idempotency_key, actor_guid)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING logical_seq, event_guid, created_at`,
    [instanceGuid, eventType, payload, idempotencyKey, actorGuid]
  );
  if (ins.rowCount === 1) {
    setImmediate(kick);
    return { ...ins.rows[0], duplicate: false };
  }
  const existing = await client.query(
    'SELECT logical_seq, event_guid, created_at FROM history_outbox WHERE idempotency_key = $1',
    [idempotencyKey]
  );
  return { ...existing.rows[0], duplicate: true };
}

async function deliverPending() {
  if (!deliver || running) return;
  running = true;
  try {
    const { rows } = await q(
      `SELECT logical_seq, event_guid, instance_guid, event_type, minimized_payload, created_at,
              nats_published, s3_archived
         FROM history_outbox
        WHERE NOT (nats_published AND s3_archived)
        ORDER BY logical_seq LIMIT 50`
    );
    for (const row of rows) {
      const record = {
        logical_seq: Number(row.logical_seq),
        event_guid: row.event_guid,
        instance_guid: row.instance_guid,
        event_type: row.event_type,
        occurred_at: row.created_at.toISOString(),
        payload: row.minimized_payload,
      };
      let nats = row.nats_published;
      let s3Key = null;
      if (!nats) {
        try { await deliver.nats(record); nats = true; } catch (e) { console.warn('[history] NATS publish failed', record.logical_seq, e.message); }
      }
      let s3 = row.s3_archived;
      if (!s3) {
        try { s3Key = await deliver.s3(record); s3 = true; } catch (e) { console.warn('[history] S3 archive failed', record.logical_seq, e.message); }
      }
      if (nats !== row.nats_published || s3 !== row.s3_archived) {
        await q(
          `UPDATE history_outbox SET nats_published = $2, s3_archived = $3, s3_key = COALESCE($4, s3_key)
            WHERE logical_seq = $1`,
          [row.logical_seq, nats, s3, s3Key]
        );
      }
    }
  } catch (e) {
    console.warn('[history] dispatcher error', e.message);
  } finally {
    running = false;
  }
}

function kick() { deliverPending().catch(() => {}); }

function startDispatcher(delivery, intervalMs = 15000) {
  deliver = delivery;
  kick();
  timer = setInterval(kick, intervalMs);
  timer.unref();
}

function stopDispatcher() { if (timer) clearInterval(timer); timer = null; }

async function recent(instanceGuid, limit = 50) {
  const { rows } = await q(
    `SELECT logical_seq, event_type, minimized_payload, nats_published, s3_archived, s3_key, created_at
       FROM history_outbox WHERE instance_guid = $1 ORDER BY logical_seq DESC LIMIT $2`,
    [instanceGuid, limit]
  );
  return rows.map((r) => ({ ...r, logical_seq: Number(r.logical_seq) }));
}

module.exports = { admit, startDispatcher, stopDispatcher, deliverPending, recent };
