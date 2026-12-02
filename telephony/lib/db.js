'use strict';
/**
 * PostgreSQL (Supabase) access. A direct database connection is used instead of
 * the REST API so that "write History + mark inbox + create booking link" can
 * happen in ONE transaction (no half-applied state after a crash).
 */
const { Pool } = require('pg');

let pool = null;

function connect(dbUrl) {
  if (pool) return pool;
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
  pool = new Pool({
    connectionString: dbUrl,
    max: 8,
    idleTimeoutMillis: 30000,
    ssl: local ? false : { rejectUnauthorized: false },
  });
  pool.on('error', (e) => console.error('[db] idle client error', e.message));
  return pool;
}

function q(text, params) {
  if (!pool) throw new Error('database not connected');
  return pool.query(text, params);
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

async function close() {
  if (pool) { await pool.end(); pool = null; }
}

module.exports = { connect, q, tx, close };
