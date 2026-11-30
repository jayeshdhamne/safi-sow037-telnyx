/**
 * SAFI SOW 037 §5.1 — Registry & Directed Binding Resolver
 * Resolves bindings of the form: TargetGUID/JSONPointer <- SourceGUID/JSONPointer
 * Rejects missing paths, cycles, conflicting targets, and secret values.
 */

const crypto = require('crypto');

function getByPointer(obj, pointer) {
  if (!pointer || pointer === '/') return obj;
  const parts = pointer.replace(/^\//, '').split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || !(part in cur)) {
      throw new Error(`Missing source JSONPointer path: ${pointer}`);
    }
    cur = cur[part];
  }
  return cur;
}

function setByPointer(obj, pointer, value) {
  const parts = pointer.replace(/^\//, '').split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] === undefined || typeof cur[parts[i]] !== 'object') {
      cur[parts[i]] = {};
    }
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function isSecretLike(val) {
  if (typeof val !== 'string') return false;
  return /KEY01[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9]{16,}|Bearer\s+/i.test(val);
}

/**
 * Resolve directed bindings against a context registry map { [guid]: object }.
 * @param {Array<{target: string, source: string}>} bindings
 * @param {Object} contexts
 */
function resolveDirectedBindings(bindings, contexts) {
  const seenTargets = new Set();
  const edges = new Map();
  const resolved = JSON.parse(JSON.stringify(contexts));

  for (const b of bindings) {
    const [targetGuid, ...tPtrParts] = b.target.split('/');
    const [sourceGuid, ...sPtrParts] = b.source.split('/');
    const targetPtr = '/' + tPtrParts.join('/');
    const sourcePtr = '/' + sPtrParts.join('/');

    if (!resolved[targetGuid]) throw new Error(`Unknown TargetGUID: ${targetGuid}`);
    if (!resolved[sourceGuid]) throw new Error(`Unknown SourceGUID: ${sourceGuid}`);

    // Reject conflicting bindings to the exact same target path
    if (seenTargets.has(b.target)) {
      throw new Error(`Conflicting binding target: ${b.target}`);
    }
    seenTargets.add(b.target);

    // Cycle detection across bindings
    if (b.target === b.source || (edges.get(b.source) === b.target)) {
      throw new Error(`Cycle detected in directed binding: ${b.target} <-> ${b.source}`);
    }
    edges.set(b.target, b.source);

    const val = getByPointer(resolved[sourceGuid], sourcePtr);
    if (isSecretLike(val)) {
      throw new Error(`Security violation: binding ${b.source} attempts to carry a secret`);
    }
    setByPointer(resolved[targetGuid], targetPtr, val);
  }

  return resolved;
}

function issueGuid() {
  return crypto.randomUUID();
}

module.exports = { resolveDirectedBindings, issueGuid, getByPointer, setByPointer };
