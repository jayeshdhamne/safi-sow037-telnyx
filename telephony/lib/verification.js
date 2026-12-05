'use strict';
/**
 * Verification Agent (SOW §5.3, A05). Runs BEFORE a revision can go live.
 *
 *  1. Rule checks (no model): AI disclosure in the greeting, E.164 transfer number
 *     matching the provider Transfer tool target, complete FAQs, no secrets.
 *  2. Behaviour checks (model, through LiteLLM): the candidate instructions are
 *     given to the model playing the receptionist; it is asked the FAQ questions
 *     that changed (or the hours question) and each answer must carry the approved
 *     answer's key words. A model or gateway failure = FAILED, never "pass".
 */
const { buildInstructions, E164 } = require('./revisions');
const { containsSecret } = require('./redact');

const STOP = new Set('the a an and or of to in on at for is are we our you your it with by from be this that i can will as us'.split(' '));

function keyWords(text) {
  return [...new Set(String(text || '').toLowerCase().replace(/[^a-z0-9: ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))];
}

function overlap(expected, actual) {
  const want = keyWords(expected);
  if (!want.length) return 1;
  const got = new Set(keyWords(actual));
  return want.filter((w) => got.has(w)).length / want.length;
}

function changedFaqs(candidate, base) {
  const before = new Map(((base?.business?.faqs) || []).map((f) => [f.q.toLowerCase(), f.a]));
  return ((candidate.business?.faqs) || []).filter((f) => before.get(f.q.toLowerCase()) !== f.a);
}

async function verify({ candidate, base, llm, humanPhone }) {
  const checks = [];
  const b = candidate.business || {};
  const p = candidate.policy || {};

  checks.push({ id: 'ai_disclosure', passed: /\b(AI|artificial intelligence|virtual assistant)\b/i.test(b.greeting || ''), detail: 'greeting must say the caller is talking to an AI' });
  checks.push({ id: 'transfer_number_format', passed: E164.test(p.human_transfer_number || ''), detail: 'transfer number must be E.164' });
  if (humanPhone) {
    checks.push({ id: 'transfer_number_matches_provider', passed: (p.human_transfer_number || '') === humanPhone, detail: `must equal the Telnyx Transfer tool target (${humanPhone}); change both together` });
  }
  checks.push({ id: 'faqs_complete', passed: (b.faqs || []).every((f) => f.q && f.a), detail: 'every FAQ needs a question and an answer' });
  checks.push({ id: 'no_secrets', passed: !containsSecret(JSON.stringify(candidate)), detail: 'configuration must not contain secrets' });
  checks.push({ id: 'recording_off', passed: p.recording === false, detail: 'call recording must stay off (no raw audio is stored)' });

  const probes = changedFaqs(candidate, base).slice(0, 3).map((f) => ({ question: f.q, expected: f.a }));
  if (!probes.length && b.hours) probes.push({ question: 'What are your opening hours?', expected: b.hours });

  const instructions = buildInstructions(candidate);
  for (const probe of probes) {
    try {
      const msg = await llm.chat([
        { role: 'system', content: `${instructions}\n\n(This is a text test of your knowledge. Answer the caller in one or two sentences.)` },
        { role: 'user', content: probe.question },
      ], { temperature: 0, maxTokens: 1000 });
      const answer = String(msg.content || '');
      const score = overlap(probe.expected, answer);
      checks.push({ id: `answers:${probe.question}`, passed: score >= 0.5, detail: `key-word match ${(score * 100).toFixed(0)}%`, answer: answer.slice(0, 300) });
    } catch (e) {
      checks.push({ id: `answers:${probe.question}`, passed: false, detail: `model gateway error: ${e.message}` });
    }
  }

  return { passed: checks.every((c) => c.passed), checks, verified_at: new Date().toISOString(), model: llm.model };
}

module.exports = { verify, overlap, keyWords };
