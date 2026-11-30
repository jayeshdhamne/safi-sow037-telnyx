#!/usr/bin/env node
/**
 * Windmill / SAFI Office Qualification Workflow (SOW 037 §4 & §7)
 * Usage: npm run deploy:office
 * Verifies Telephony, Calnode, n8n, NATS JetStream (if running), and Template Registry.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const SERVER = process.env.OFFICE_HOST || 'http://34.224.33.185';

function checkHttp(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ ok: res.statusCode < 400, status: res.statusCode, body }));
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

async function qualify() {
  console.log('\n══════════════════════════════════════════════════');
  console.log('  SAFI SOW 037 — Office Qualification Check');
  console.log('══════════════════════════════════════════════════\n');

  const checks = [
    { name: 'Telephony & Owner Console (:3000)', url: `${SERVER}:3000/health` },
    { name: 'Calnode Scheduling Engine (:4000)', url: `${SERVER}:4000/health` },
    { name: 'n8n Workflow Engine (:5678)', url: `${SERVER}:5678/` },
    { name: 'NATS JetStream Monitor (:8222)', url: 'http://127.0.0.1:8222/varz', optional: true }
  ];

  let mandatoryFailed = 0;
  for (const c of checks) {
    const r = await checkHttp(c.url);
    if (r.ok) {
      console.log(`  ✅ ${c.name} — HEALTHY (HTTP ${r.status})`);
    } else if (c.optional) {
      console.log(`  ⚠️  ${c.name} — Not reachable locally (${r.error}) [optional if on EC2]`);
    } else {
      console.log(`  ❌ ${c.name} — FAILED (${r.error || r.status})`);
      mandatoryFailed++;
    }
  }

  // Check Root Template & Manifest integrity
  const manifestPath = path.join(__dirname, '..', 'release-manifest.json');
  const templatePath = path.join(__dirname, '..', 'template', 'root_template.json');
  if (fs.existsSync(manifestPath) && fs.existsSync(templatePath)) {
    console.log('  ✅ Release Manifest & Root Template present');
  } else {
    console.log('  ❌ Missing release-manifest.json or root_template.json');
    mandatoryFailed++;
  }

  console.log('\n══════════════════════════════════════════════════');
  console.log(`  Qualification Result: ${mandatoryFailed === 0 ? 'READY' : 'BLOCKED'}`);
  console.log('══════════════════════════════════════════════════\n');
  process.exit(mandatoryFailed > 0 ? 1 : 0);
}

qualify();
