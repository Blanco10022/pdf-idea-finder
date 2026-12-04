// Accounts + license-key redemption + sessions.
// Password hashing: bcryptjs. Sessions: random token (sha256-stored) in the DB.
import bcrypt from 'bcryptjs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { run, get } from './db.js';

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
const hashToken = (t) => createHash('sha256').update(t).digest('hex');
const now = () => Date.now();
const normEmail = (e) => String(e || '').trim().toLowerCase();
const publicUser = (u) => (u ? { id: u.id, email: u.email } : null);

function validEmail(e) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
}

// --- License keys ---
// Format: PDF-XXXX-XXXX-XXXX (readable, unambiguous alphabet).
export function generateKeyString() {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () => Array.from(randomBytes(4)).map((b) => alpha[b % alpha.length]).join('');
  return `PDF-${block()}-${block()}-${block()}`;
}

export async function mintKey(note = '') {
  const key = generateKeyString();
  await run('INSERT INTO license_keys (key, created_at, note) VALUES (?, ?, ?)', [key, now(), note]);
  return key;
}

async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  await run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [
    hashToken(token),
    userId,
    now(),
    now() + SESSION_TTL_MS,
  ]);
  return token;
}

export async function registerWithKey({ email, password, key }) {
  email = normEmail(email);
  if (!validEmail(email)) throw Object.assign(new Error('Enter a valid email.'), { status: 400 });
  if (!password || password.length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), { status: 400 });

  const lic = await get('SELECT key, redeemed_by FROM license_keys WHERE key = ?', [String(key || '').trim().toUpperCase()]);
  if (!lic) throw Object.assign(new Error('Invalid license key.'), { status: 400 });
  if (lic.redeemed_by) throw Object.assign(new Error('This key has already been used.'), { status: 400 });

  if (await get('SELECT id FROM users WHERE email = ?', [email])) {
    throw Object.assign(new Error('An account with this email already exists — log in instead.'), { status: 409 });
  }

  const id = randomUUID();
  const passwordHash = await bcrypt.hash(password, 12);
  await run('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)', [id, email, passwordHash, now()]);
  await run('UPDATE license_keys SET redeemed_by = ?, redeemed_at = ? WHERE key = ?', [id, now(), lic.key]);

  const token = await createSession(id);
  return { user: { id, email }, token };
}

export async function login({ email, password }) {
  email = normEmail(email);
  const u = await get('SELECT id, email, password_hash FROM users WHERE email = ?', [email]);
  // Constant-ish: always run a compare to reduce user-enumeration timing.
  const ok = u ? await bcrypt.compare(String(password || ''), u.password_hash) : await bcrypt.compare('x', '$2a$12$0000000000000000000000000000000000000000000000000000x');
  if (!u || !ok) throw Object.assign(new Error('Wrong email or password.'), { status: 401 });
  const token = await createSession(u.id);
  return { user: publicUser(u), token };
}

export async function logout(token) {
  if (token) await run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
}

export async function userFromToken(token) {
  if (!token) return null;
  const s = await get('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?', [hashToken(token)]);
  if (!s || Number(s.expires_at) < now()) return null;
  const u = await get('SELECT id, email FROM users WHERE id = ?', [s.user_id]);
  return publicUser(u);
}

// Whether a user's access is active. A user is active when they hold at least one
// redeemed license key that has NOT been revoked (revoked_at IS NULL). The sales
// page's Stripe webhook sets revoked_at when a subscription is canceled or lapses.
// Keys with no subscription (e.g. admin-minted test keys) are never revoked, so
// they stay active — backward compatible with accounts created before billing.
export async function hasActiveAccess(userId) {
  if (!userId) return false;
  const row = await get(
    'SELECT 1 AS ok FROM license_keys WHERE redeemed_by = ? AND revoked_at IS NULL LIMIT 1',
    [userId],
  );
  return Boolean(row);
}
