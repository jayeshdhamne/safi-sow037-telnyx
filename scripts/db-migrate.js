#!/usr/bin/env node
'use strict';
/** Applies db/schema.sql to SUPABASE_DB_URL. Safe to run again (idempotent). */
const fs = require('fs');
const path = require('path');
const settings = require('../telephony/lib/settings').load({ strict: false });
const { Client } = require('../telephony/node_modules/pg');

(async () => {
  if (!settings.dbUrl) { console.error('SUPABASE_DB_URL is empty in .env'); process.exit(1); }
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(settings.dbUrl);
  const c = new Client({ connectionString: settings.dbUrl, ssl: local ? false : { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query(sql);
    const { rows } = await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`);
    console.log('Schema applied. Tables:', rows.map((r) => r.table_name).join(', '));
  } finally {
    await c.end();
  }
})().catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
