#!/usr/bin/env node
'use strict';
/**
 * Creates an Owner login.   node scripts/create-owner.js you@example.com "Your Name"
 * The password is typed at the prompt (not shown, not stored in shell history).
 * Also: --revoke <email>  (A09-style revocation test: that Owner can no longer sign in)
 */
const readline = require('readline');
const settings = require('../telephony/lib/settings').load({ strict: false });
const db = require('../telephony/lib/db');
const auth = require('../telephony/lib/auth');

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = true;
    rl._writeToOutput = function write(s) { if (!rl.stdoutMuted || s.includes(question)) rl.output.write(s); };
    rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

(async () => {
  db.connect(settings.dbUrl);
  const [first, second, third] = process.argv.slice(2);
  if (first === '--revoke') {
    const { rows } = await db.q('SELECT owner_guid FROM owners WHERE email = lower($1)', [second]);
    if (!rows[0]) throw new Error('no such owner');
    await auth.revoke(rows[0].owner_guid);
    console.log(`Revoked ${second}: existing sessions ended, sign-in refused.`);
    return;
  }
  if (!first) throw new Error('usage: node scripts/create-owner.js <email> ["Display Name"]');
  const p1 = process.env.OWNER_PASSWORD || await askHidden('Password (min 10 characters): ');
  const p2 = process.env.OWNER_PASSWORD || await askHidden('Repeat password: ');
  if (p1 !== p2) throw new Error('passwords do not match');
  const o = await auth.createOwner(first, p1, second || null);
  console.log(`Owner created: ${o.email}  owner_guid=${o.owner_guid}`);
  void third;
})().catch((e) => { console.error('Failed:', e.message); process.exitCode = 1; }).finally(() => db.close());
