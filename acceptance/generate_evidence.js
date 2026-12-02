#!/usr/bin/env node
/**
 * SOW 037 Redacted Evidence & Manifest Hash Generator (`npm run evidence`)
 * Generates acceptance/evidence_summary.json with file SHA-256 hashes and secret-scrubbing verification.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const FILES_TO_HASH = [
  'template/root_template.json',
  'schemas/directed_binding.schema.json',
  'schemas/booking_request.schema.json',
  'contracts/telephony_api.openapi.yaml',
  'docker-compose.yml',
  'deploy/litellm/config.yaml',
  'deploy/Caddyfile',
  'n8n/safi_slots.json',
  'n8n/safi_book.json',
  'n8n/safi_outbound.json',
  'windmill/qualify_office.ts',
  'windmill/qualify_office.js',
  'registry/binding_resolver.js',
  'telephony/index.js',
  'telephony/package-lock.json',
  'owner-ui/package-lock.json',
  'db/schema.sql',
  'release-manifest.json',
  'AI_LOG.md',
  'DECISIONS.md'
];

const secretPattern = /KEY0[0-9A-Za-z_]{10,}|ghp_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{20,}|sb_secret_[A-Za-z0-9_-]{8,}|eyJhbGci[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{12,}/g;
let secretsDetected = [];

const fileHashes = {};
for (const rel of FILES_TO_HASH) {
  const full = path.join(ROOT, rel);
  if (fs.existsSync(full)) {
    const content = fs.readFileSync(full, 'utf8');
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    fileHashes[rel] = hash;
    if (secretPattern.test(content)) {
      secretsDetected.push(rel);
    }
  }
}

const summary = {
  project: 'SAFI SOW 037',
  generated_at: new Date().toISOString(),
  secret_scan_status: secretsDetected.length === 0 ? 'CLEAN_ZERO_SECRETS' : `ALERT_FOUND_IN_${secretsDetected.join(',')}`,
  file_sha256_hashes: fileHashes
};

const outPath = path.join(__dirname, 'evidence_summary.json');
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
console.log(`\n✅ Generated redacted evidence manifest: ${outPath}`);
console.log(`   Secret scan: ${summary.secret_scan_status}`);
console.log(`   Files hashed: ${Object.keys(fileHashes).length}\n`);
if (secretsDetected.length > 0) process.exit(1);
