'use strict';
/**
 * Minimization helpers: History, NATS and S3 never see secrets, full phone
 * numbers, emails or raw transcripts.
 */
const crypto = require('crypto');

const SECRET_PATTERNS = [
  /KEY0[0-9A-Za-z_]{10,}/g,           // Telnyx API keys
  /ghp_[A-Za-z0-9]{10,}/g,            // GitHub tokens
  /sk-[A-Za-z0-9_-]{16,}/g,           // OpenAI-style / LiteLLM keys
  /sb_secret_[A-Za-z0-9_-]{8,}/g,     // Supabase secret keys
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // JWTs
  /AKIA[0-9A-Z]{12,}/g,               // AWS access keys
  /github_pat_[A-Za-z0-9_]{16,}/g,    // GitHub fine-grained PATs
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s]+/gi, // Postgres URIs with credentials
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, // PEM private keys
];

function containsSecret(text) {
  const s = String(text || '');
  return SECRET_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(s); });
}

function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length < 5) return s ? '***' : '';
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function hashPhone(phone) {
  return crypto.createHash('sha256').update(String(phone || '')).digest('hex').slice(0, 16);
}

/** Redact a free-text transcript line: secrets, emails, long digit runs (phones, cards). */
function redactText(text) {
  let s = String(text || '');
  for (const re of SECRET_PATTERNS) s = s.replace(re, '[secret]');
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  s = s.replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]');
  return s;
}

module.exports = { containsSecret, maskPhone, hashPhone, redactText };
