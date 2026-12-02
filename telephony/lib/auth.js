'use strict';
/**
 * Owner authentication.
 *   - Passwords: scrypt (N=16384) with a random salt.
 *   - Session token: base64url(JSON{sub, ver, exp}) + "." + HMAC-SHA256.
 *     Signing out bumps owners.session_version, so every older token stops working
 *     immediately (A04: sign out -> re-authenticate). Revoked owners are refused.
 */
const crypto = require('crypto');
const { q } = require('./db');

const TOKEN_TTL_SECONDS = 12 * 3600;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

function checkPassword(password, stored) {
  const [alg, saltB64, keyB64] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const got = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, got);
}

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }

function sign(secret, payload) {
  const body = b64url(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifySignature(secret, token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}

async function createOwner(email, password, displayName = null) {
  if (!email || !password || String(password).length < 10) throw new Error('email and a password of at least 10 characters are required');
  const { rows } = await q(
    `INSERT INTO owners (email, display_name, password_hash) VALUES (lower($1), $2, $3)
     RETURNING owner_guid, email`,
    [email.trim(), displayName, hashPassword(password)]
  );
  return rows[0];
}

async function login(secret, email, password) {
  const { rows } = await q('SELECT owner_guid, email, password_hash, session_version, revoked_at FROM owners WHERE email = lower($1)', [String(email || '').trim()]);
  const o = rows[0];
  // Same work whether or not the owner exists (no account probing by timing)
  const ok = o ? checkPassword(password, o.password_hash) : (checkPassword(password, hashPassword('x'.repeat(12))) && false);
  if (!o || !ok || o.revoked_at) return null;
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  return { token: sign(secret, { sub: o.owner_guid, ver: o.session_version, exp }), owner_guid: o.owner_guid, email: o.email, expires_at: new Date(exp * 1000).toISOString() };
}

async function resolve(secret, token) {
  const p = verifySignature(secret, token);
  if (!p || typeof p.exp !== 'number' || p.exp < Date.now() / 1000) return null;
  const { rows } = await q('SELECT owner_guid, email, session_version, revoked_at FROM owners WHERE owner_guid = $1', [p.sub]);
  const o = rows[0];
  if (!o || o.revoked_at || o.session_version !== p.ver) return null;
  return { owner_guid: o.owner_guid, email: o.email };
}

async function logout(ownerGuid) {
  await q('UPDATE owners SET session_version = session_version + 1 WHERE owner_guid = $1', [ownerGuid]);
}

async function revoke(ownerGuid) {
  await q('UPDATE owners SET revoked_at = now(), session_version = session_version + 1 WHERE owner_guid = $1', [ownerGuid]);
}

function bearer(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)safi_owner=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

/** Express middleware: req.owner = { owner_guid, email } or 401. */
function requireOwner(secret) {
  return async (req, res, next) => {
    try {
      const owner = await resolve(secret, bearer(req));
      if (!owner) return res.status(401).json({ error: 'SIGN_IN_REQUIRED' });
      req.owner = owner;
      next();
    } catch (e) { next(e); }
  };
}

module.exports = { hashPassword, checkPassword, createOwner, login, resolve, logout, revoke, requireOwner, bearer, sign, verifySignature };
