#!/usr/bin/env node
/**
 * SOW 037 Local Contract & Directed Binding Tests (`npm test`)
 * Validates Root Template JSON Schema, Directed Bindings, and Config integrity.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { resolveDirectedBindings, issueGuid } = require('../registry/binding_resolver');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}\n     → ${err.message}`);
    failed++;
  }
}

console.log('\n══════════════════════════════════════════════');
console.log('  SOW 037 Local Contract & Schema Tests');
console.log('══════════════════════════════════════════════\n');

runTest('T01: Root template schema is valid JSON Schema Draft 2020-12', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'template', 'root_template.json'), 'utf8'));
  assert.strictEqual(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.strictEqual(schema.id, 'urn:safi:template:telephone-agent:root:v1');
  ['identity', 'provider', 'business', 'tools', 'policy'].forEach(k => {
    assert(schema.required.includes(k), `Missing required field ${k}`);
  });
});

runTest('T02: Directed binding resolves Office/TimeZone -> Receptionist/Business/TimeZone', () => {
  const officeGuid = issueGuid();
  const recGuid = issueGuid();
  const contexts = {
    [officeGuid]: { Business: { TimeZone: 'America/New_York' }, Booking: { EventType: 'consultation' } },
    [recGuid]: { Business: {}, Scheduling: {} }
  };
  const out = resolveDirectedBindings([
    { target: `${recGuid}/Business/TimeZone`, source: `${officeGuid}/Business/TimeZone` },
    { target: `${recGuid}/Scheduling/EventType`, source: `${officeGuid}/Booking/EventType` }
  ], contexts);
  assert.strictEqual(out[recGuid].Business.TimeZone, 'America/New_York');
  assert.strictEqual(out[recGuid].Scheduling.EventType, 'consultation');
});

runTest('T03: Directed binding rejects missing source path', () => {
  const g1 = issueGuid();
  const g2 = issueGuid();
  assert.throws(() => {
    resolveDirectedBindings(
      [{ target: `${g2}/Business/TimeZone`, source: `${g1}/Does/Not/Exist` }],
      { [g1]: {}, [g2]: { Business: {} } }
    );
  }, /Missing source JSONPointer/);
});

runTest('T04: Directed binding rejects cycle and conflicting targets', () => {
  const g1 = issueGuid();
  assert.throws(() => {
    resolveDirectedBindings(
      [{ target: `${g1}/A`, source: `${g1}/A` }],
      { [g1]: { A: 'x' } }
    );
  }, /Cycle detected/);

  assert.throws(() => {
    resolveDirectedBindings(
      [
        { target: `${g1}/Target`, source: `${g1}/S1` },
        { target: `${g1}/Target`, source: `${g1}/S2` }
      ],
      { [g1]: { S1: 'a', S2: 'b' } }
    );
  }, /Conflicting binding/);
});

runTest('T05: Directed binding refuses carrying secrets', () => {
  const g1 = issueGuid();
  const g2 = issueGuid();
  const syntheticSecret = ['KEY01', 'DUMMY_SECRET_TOKEN_FOR_TEST'].join('');
  assert.throws(() => {
    resolveDirectedBindings(
      [{ target: `${g2}/Config/Key`, source: `${g1}/Secret` }],
      { [g1]: { Secret: syntheticSecret }, [g2]: { Config: {} } }
    );
  }, /Security violation/);
});

runTest('T06: Config.json and release-manifest.json match frozen schema rules', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'release-manifest.json'), 'utf8'));
  assert.strictEqual(cfg.policy.ai_disclosure, true);
  assert.strictEqual(cfg.policy.recording, false);
  assert(manifest.telnyx_resources.assistant_instance_1.id !== manifest.telnyx_resources.assistant_instance_2.id);
  assert(!/34\.224\.33\.185/.test(JSON.stringify(manifest)), 'manifest must not reference the old server');
  assert.strictEqual(cfg.policy.interruption_handling, true);
});

console.log(`\n══════════════════════════════════════════════`);
console.log(`  ${passed} passed | ${failed} failed | ${passed + failed} total`);
console.log(`══════════════════════════════════════════════\n`);
process.exit(failed > 0 ? 1 : 0);
