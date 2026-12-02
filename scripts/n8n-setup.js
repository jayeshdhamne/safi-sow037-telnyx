#!/usr/bin/env node
'use strict';
/**
 * Imports the three SAFI workflows into n8n, binds their credentials and publishes them.
 *
 *   node scripts/n8n-setup.js            -> runs n8n CLI inside the safi-n8n container (server)
 *   node scripts/n8n-setup.js --local    -> runs a local `n8n` binary (used by the tests)
 *
 * Credentials:
 *   "SAFI webhook secret" (id safiWebhookSecret1)  X-Webhook-Secret = N8N_WEBHOOK_SECRET from .env
 *   "Telnyx API"          (id safiTelnyxApi0001)   created ONCE as an empty placeholder; the Owner
 *        then opens n8n -> Credentials -> "Telnyx API" and types the key there (n8n's protected
 *        credential screen). Re-running this script never overwrites it.
 * Secret files exist only for the few seconds of the import and are then deleted.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const local = process.argv.includes('--local');
require(path.join(ROOT, 'telephony', 'node_modules', 'dotenv')).config({ path: path.join(ROOT, '.env') });

const WEBHOOK_CRED = { id: 'safiWebhookSecret1', name: 'SAFI webhook secret' };
const TELNYX_CRED = { id: 'safiTelnyxApi0001', name: 'Telnyx API' };
const WORKFLOWS = [
  { file: 'safi_slots.json', telnyx: false },
  { file: 'safi_book.json', telnyx: false },
  { file: 'safi_outbound.json', telnyx: true },
];

function n8n(args, { allowFail = false } = {}) {
  const cmd = local ? (process.env.N8N_BIN || 'n8n') : 'docker';
  const full = local ? args : ['exec', 'safi-n8n', 'n8n', ...args];
  try {
    return execFileSync(cmd, full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`n8n ${args[0]} failed: ${(e.stderr || e.stdout || e.message).toString().split('\n').slice(-5).join(' ')}`);
  }
}

function stage(name, obj) {
  const hostFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'safi-n8n-')), name);
  fs.writeFileSync(hostFile, JSON.stringify(obj), { mode: 0o600 });
  if (local) return { inN8n: hostFile, cleanup: () => fs.rmSync(path.dirname(hostFile), { recursive: true, force: true }) };
  const inContainer = `/tmp/${name}`;
  execFileSync('docker', ['cp', hostFile, `safi-n8n:${inContainer}`]);
  return {
    inN8n: inContainer,
    cleanup: () => {
      fs.rmSync(path.dirname(hostFile), { recursive: true, force: true });
      try { execFileSync('docker', ['exec', '-u', 'root', 'safi-n8n', 'rm', '-f', inContainer]); } catch { /* already gone */ }
    },
  };
}

(function main() {
  const secret = (process.env.N8N_WEBHOOK_SECRET || '').trim();
  if (secret.length < 24) throw new Error('N8N_WEBHOOK_SECRET missing or too short in .env');

  const creds = [{ ...WEBHOOK_CRED, type: 'httpHeaderAuth', data: { name: 'X-Webhook-Secret', value: secret } }];
  const telnyxExists = n8n(['export:credentials', `--id=${TELNYX_CRED.id}`], { allowFail: true }) !== null;
  if (!telnyxExists) creds.push({ ...TELNYX_CRED, type: 'httpHeaderAuth', data: { name: 'Authorization', value: 'Bearer PASTE_TELNYX_API_KEY_IN_N8N' } });

  const c = stage('safi-creds.json', creds);
  try { n8n(['import:credentials', `--input=${c.inN8n}`]); } finally { c.cleanup(); }
  console.log(`credentials: "${WEBHOOK_CRED.name}" set from .env; "${TELNYX_CRED.name}" ${telnyxExists ? 'kept (already exists)' : 'created as placeholder — enter the Telnyx key in n8n'}`);

  for (const w of WORKFLOWS) {
    const wf = JSON.parse(fs.readFileSync(path.join(process.env.SAFI_N8N_DIR || path.join(ROOT, 'n8n'), w.file), 'utf8'));
    for (const node of wf.nodes) {
      if (node.type === 'n8n-nodes-base.webhook') node.credentials = { httpHeaderAuth: WEBHOOK_CRED };
      if (w.telnyx && node.type === 'n8n-nodes-base.httpRequest') node.credentials = { httpHeaderAuth: TELNYX_CRED };
    }
    const s = stage(w.file, wf);
    try { n8n(['import:workflow', `--input=${s.inN8n}`]); } finally { s.cleanup(); }
    n8n(['publish:workflow', `--id=${wf.id}`]);
    console.log(`workflow "${wf.name}" imported and published (id ${wf.id})`);
  }
  if (!local) {
    execFileSync('docker', ['restart', 'safi-n8n'], { stdio: 'ignore' });
    console.log('n8n restarted so the published webhooks are live.');
  }
})();
