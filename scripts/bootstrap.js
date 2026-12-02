#!/usr/bin/env node
'use strict';
/**
 * One-time Registry bootstrap (A02):
 *   1. registers template/root_template.json (immutable, with its SHA-256)
 *   2. creates the Office for the given Owner (context = source of directed bindings)
 *   3. creates Instance 1 (TELNYX_ASSISTANT_ID) and, if set, Instance 2
 *      (TELNYX_BACKUP_ASSISTANT_ID) from the same Template — two separate identities.
 * Safe to run again: existing rows are reused, never overwritten.
 *
 *   node scripts/bootstrap.js owner@example.com
 */
const fs = require('fs');
const path = require('path');
const settingsMod = require('../telephony/lib/settings');
const db = require('../telephony/lib/db');
const registry = require('../telephony/lib/registry');
const { create: createOffice } = require('../telephony/lib/office');

(async () => {
  const settings = settingsMod.load({ strict: false });
  const email = process.argv[2];
  if (!email) throw new Error('usage: node scripts/bootstrap.js <owner email>');
  db.connect(settings.dbUrl);

  const own = await db.q('SELECT owner_guid FROM owners WHERE email = lower($1)', [email]);
  if (!own.rowCount) throw new Error(`no owner ${email}; run scripts/create-owner.js first`);
  const ownerGuid = own.rows[0].owner_guid;

  const { schema, hash } = registry.loadRootTemplate(settings.repoRoot);
  const tpl = await registry.registerTemplate(schema, hash);
  console.log(`Template ${tpl.template_id}  guid=${tpl.template_guid}  sha256=${hash.slice(0, 16)}…  ${tpl.created ? '(registered now)' : '(already registered, unchanged)'}`);

  const seed = JSON.parse(fs.readFileSync(path.join(settings.repoRoot, 'config.json'), 'utf8'));
  const office = await registry.ensureOffice(ownerGuid, seed.business.name, {
    Business: { Name: seed.business.name, TimeZone: seed.business.timezone || 'America/New_York' },
  });
  if (office.owner_guid !== ownerGuid) throw new Error('an Office with this name belongs to another Owner');
  console.log(`Office "${seed.business.name}"  guid=${office.office_guid}`);

  const svc = createOffice({ settings, telnyx: null, n8n: null, llm: null });
  const targets = [
    { label: 'Instance 1 (live)', assistant: settings.telnyx.assistantId },
    { label: 'Instance 2 (second identity)', assistant: (process.env.TELNYX_BACKUP_ASSISTANT_ID || '').trim() },
  ].filter((t) => t.assistant);

  for (const t of targets) {
    const existing = await registry.instanceByAssistant(t.assistant);
    if (existing) { console.log(`${t.label}: already registered  instance_guid=${existing.instance_guid}  status=${existing.status}`); continue; }
    const r = await svc.createInstanceFor(ownerGuid, {
      office_guid: office.office_guid, template_guid: tpl.template_guid,
      assistant_id: t.assistant, texml_app_id: settings.telnyx.texmlAppId, phone_number: settings.telnyx.phoneNumber,
    });
    console.log(`${t.label}: created  instance_guid=${r.instance_guid}  status=${r.status}`);
  }
  console.log('\nNext: sign in to the Owner app and press "Continue onboarding" for Instance 1.');
})().catch((e) => { console.error('Bootstrap failed:', e.code ? `${e.code}: ${e.message}` : e.message); process.exitCode = 1; }).finally(() => db.close());
