'use strict';
/**
 * Registry (SOW §5.1): Offices, immutable Templates and Agent Instances.
 *
 *  registerTemplate  -> stores template/root_template.json with its SHA-256.
 *                       Same id + same hash = returns the existing row.
 *                       Same id + different hash = REJECTED (templates are immutable).
 *  createInstance    -> builds the instance document, applies directed bindings from
 *                       the Office context, validates it against the template schema,
 *                       and refuses: bad schema, missing binding, another Owner's
 *                       Office, or a provider Assistant already registered.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');
const { q, tx } = require('./db');
const { resolveDirectedBindings } = require('../../registry/binding_resolver');

class RegistryError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function canonical(obj) {
  if (Array.isArray(obj)) return `[${obj.map(canonical).join(',')}]`;
  if (obj && typeof obj === 'object') {
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(obj);
}

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

function loadRootTemplate(repoRoot) {
  const file = path.join(repoRoot, 'template', 'root_template.json');
  const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { schema, hash: sha256(canonical(schema)) };
}

function validator(schema) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  // The template names itself with the older "id" keyword; Draft 2020-12 validators expect "$id".
  const { id, ...rest } = schema;
  return ajv.compile(id && !rest.$id ? { ...rest, $id: id } : rest);
}

async function registerTemplate(schema, hash) {
  const templateId = schema.id || schema.$id;
  if (!templateId) throw new RegistryError('BAD_TEMPLATE', 'template has no id');
  try { validator(schema); } catch (e) { throw new RegistryError('BAD_TEMPLATE', `template is not a valid JSON Schema: ${e.message}`); }
  const existing = await q('SELECT template_guid, source_hash FROM registered_templates WHERE template_id = $1', [templateId]);
  if (existing.rowCount) {
    if (existing.rows[0].source_hash !== hash) {
      throw new RegistryError('TEMPLATE_IMMUTABLE', `template ${templateId} is already registered with a different hash; publish a new version id instead`);
    }
    return { template_guid: existing.rows[0].template_guid, template_id: templateId, source_hash: hash, created: false };
  }
  const { rows } = await q(
    `INSERT INTO registered_templates (template_id, version, schema_json, source_hash)
     VALUES ($1, $2, $3, $4) RETURNING template_guid`,
    [templateId, String(schema.version || '1'), schema, hash]
  );
  return { template_guid: rows[0].template_guid, template_id: templateId, source_hash: hash, created: true };
}

async function ensureOffice(ownerGuid, name, context) {
  const found = await q('SELECT office_guid, owner_guid FROM offices WHERE name = $1', [name]);
  if (found.rowCount) return found.rows[0];
  const { rows } = await q(
    'INSERT INTO offices (owner_guid, name, context_json) VALUES ($1, $2, $3) RETURNING office_guid, owner_guid',
    [ownerGuid, name, context]
  );
  return rows[0];
}

// Bindings every Instance needs from its Office (TargetGUID/JSONPointer <- SourceGUID/JSONPointer)
const REQUIRED_BINDINGS = [
  { target: '/business/timezone', source: '/Business/TimeZone' },
  { target: '/business/name', source: '/Business/Name' },
];

/**
 * @param {object} p
 *   ownerGuid, officeGuid, templateGuid, parentGuid?, provider {assistant_id, texml_app_id, phone_number, outbound_profile_id?},
 *   business {hours, services, greeting, faqs}, policy {...}, tools [...]
 */
async function createInstance(p) {
  const tpl = await q('SELECT template_guid, schema_json FROM registered_templates WHERE template_guid = $1', [p.templateGuid]);
  if (!tpl.rowCount) throw new RegistryError('UNKNOWN_TEMPLATE', 'template not registered');
  const office = await q('SELECT office_guid, owner_guid, context_json FROM offices WHERE office_guid = $1', [p.officeGuid]);
  if (!office.rowCount) throw new RegistryError('UNKNOWN_OFFICE', 'office not found');
  if (office.rows[0].owner_guid !== p.ownerGuid) {
    throw new RegistryError('CROSS_OWNER_DENIED', 'this Office belongs to a different Owner');
  }

  const instanceGuid = crypto.randomUUID();
  const doc = {
    identity: { template_guid: p.templateGuid, instance_guid: instanceGuid, owner_guid: p.ownerGuid, office_guid: p.officeGuid },
    provider: { ...p.provider },
    business: { ...p.business },
    tools: p.tools || [],
    policy: { ...p.policy },
  };

  // Directed bindings: Office context -> this Instance
  let resolved;
  try {
    resolved = resolveDirectedBindings(
      (p.bindings || REQUIRED_BINDINGS).map((b) => ({ target: `${instanceGuid}${b.target}`, source: `${p.officeGuid}${b.source}` })),
      { [p.officeGuid]: office.rows[0].context_json, [instanceGuid]: doc }
    );
  } catch (e) {
    throw new RegistryError('BINDING_REJECTED', e.message);
  }
  const finalDoc = resolved[instanceGuid];

  const validate = validator(tpl.rows[0].schema_json);
  if (!validate(finalDoc)) {
    const msg = validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
    throw new RegistryError('SCHEMA_REJECTED', msg);
  }

  try {
    return await tx(async (c) => {
      await c.query(
        `INSERT INTO agent_instances (instance_guid, template_guid, owner_guid, office_guid, parent_guid,
                                      provider_assistant_id, provider_texml_app_id, assigned_number, status, config_revision, config_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10)`,
        [instanceGuid, p.templateGuid, p.ownerGuid, p.officeGuid, p.parentGuid || null,
          finalDoc.provider.assistant_id, finalDoc.provider.texml_app_id || null, finalDoc.provider.phone_number || null,
          p.status || 'INACTIVE', finalDoc]
      );
      await c.query(
        `INSERT INTO config_revisions (instance_guid, revision, config_json, summary, author_guid, status)
         VALUES ($1, 1, $2, 'Initial configuration from template', $3, 'CANDIDATE')`,
        [instanceGuid, finalDoc, p.ownerGuid]
      );
      await c.query(
        `INSERT INTO onboarding_checkpoints (instance_guid, owner_guid, stage, pending_step)
         VALUES ($1, $2, 'NOT_STARTED', 'connect_telnyx')`,
        [instanceGuid, p.ownerGuid]
      );
      return { instance_guid: instanceGuid, config: finalDoc };
    });
  } catch (e) {
    if (e.code === '23505') throw new RegistryError('DUPLICATE_REGISTRATION', `provider assistant ${finalDoc.provider.assistant_id} is already registered`);
    throw e;
  }
}

async function getInstance(instanceGuid) {
  const { rows } = await q('SELECT * FROM agent_instances WHERE instance_guid = $1', [instanceGuid]);
  return rows[0] || null;
}

async function instanceByAssistant(assistantId) {
  const { rows } = await q('SELECT * FROM agent_instances WHERE provider_assistant_id = $1', [assistantId]);
  return rows[0] || null;
}

async function instancesForOwner(ownerGuid) {
  const { rows } = await q(
    'SELECT instance_guid, provider_assistant_id, assigned_number, status, config_revision, office_guid FROM agent_instances WHERE owner_guid = $1 ORDER BY created_at',
    [ownerGuid]
  );
  return rows;
}

/** Throws unless ownerGuid owns the instance. */
async function assertOwner(instanceGuid, ownerGuid) {
  const inst = await getInstance(instanceGuid);
  if (!inst) throw new RegistryError('UNKNOWN_INSTANCE', 'instance not found');
  if (inst.owner_guid !== ownerGuid) throw new RegistryError('CROSS_OWNER_DENIED', 'this instance belongs to a different Owner');
  return inst;
}

module.exports = {
  RegistryError, canonical, sha256, loadRootTemplate, registerTemplate, ensureOffice, createInstance,
  getInstance, instanceByAssistant, instancesForOwner, assertOwner, REQUIRED_BINDINGS,
};
