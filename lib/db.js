// Storage layer: result caching + cost metering.
// Uses libSQL — a LOCAL SQLite file by default (file:./data/app.db), or Turso
// automatically when TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN) are set. Same code
// either way, so it works locally now and is production-ready for deploy.
import { createClient } from '@libsql/client';
import { mkdirSync } from 'node:fs';

let client = null;

function db() {
  if (client) return client;
  const url = process.env.TURSO_DATABASE_URL || 'file:./data/app.db';
  if (url.startsWith('file:')) {
    try {
      mkdirSync('./data', { recursive: true });
    } catch {
      /* ignore */
    }
  }
  client = createClient(url.startsWith('file:') ? { url } : { url, authToken: process.env.TURSO_AUTH_TOKEN });
  return client;
}

let ready = null;
export function initDb() {
  ready ??= (async () => {
    const c = db();
    await c.execute(`CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
    await c.execute(`CREATE TABLE IF NOT EXISTS usage (id TEXT NOT NULL, day TEXT NOT NULL, action TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, day, action))`);
    await c.execute(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    await c.execute(`CREATE TABLE IF NOT EXISTS license_keys (key TEXT PRIMARY KEY, created_at INTEGER NOT NULL, note TEXT, redeemed_by TEXT, redeemed_at INTEGER)`);
    await c.execute(`CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
    // Subscription lifecycle: the sales-page webhook sets revoked_at when a sub is
    // canceled or lapses. A non-null value suspends the account. Add it if missing
    // (SQLite has no ADD COLUMN IF NOT EXISTS), so old DBs upgrade in place.
    const cols = await c.execute(`PRAGMA table_info(license_keys)`);
    if (!cols.rows.some((r) => r.name === 'revoked_at')) {
      await c.execute(`ALTER TABLE license_keys ADD COLUMN revoked_at INTEGER`);
    }
  })();
  return ready;
}

export const dbMode = () => (process.env.TURSO_DATABASE_URL ? 'turso' : 'local-sqlite');

// ---- Result cache ----
export async function getCache(key) {
  try {
    await initDb();
    const r = await db().execute({ sql: 'SELECT value, expires_at FROM cache WHERE key = ?', args: [key] });
    const row = r.rows[0];
    if (!row || Number(row.expires_at) < Date.now()) return null;
    return JSON.parse(row.value);
  } catch {
    return null; // cache is best-effort — never block a search on it
  }
}

export async function setCache(key, value, ttlMs) {
  try {
    await initDb();
    await db().execute({
      sql: 'INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
      args: [key, JSON.stringify(value), Date.now() + ttlMs],
    });
  } catch {
    /* best-effort */
  }
}

// ---- Usage metering ----
const today = () => new Date().toISOString().slice(0, 10);

export async function getUsage(id, action) {
  try {
    await initDb();
    const r = await db().execute({ sql: 'SELECT count FROM usage WHERE id = ? AND day = ? AND action = ?', args: [id, today(), action] });
    return Number(r.rows[0]?.count || 0);
  } catch {
    return 0;
  }
}

export async function bumpUsage(id, action) {
  try {
    await initDb();
    await db().execute({
      sql: 'INSERT INTO usage (id, day, action, count) VALUES (?, ?, ?, 1) ON CONFLICT(id, day, action) DO UPDATE SET count = count + 1',
      args: [id, today(), action],
    });
  } catch {
    /* best-effort */
  }
}

// Returns { allowed, count, limit }. limit <= 0 means unlimited.
export async function checkLimit(id, action, limit) {
  if (!limit || limit <= 0) return { allowed: true, count: 0, limit: 0 };
  const count = await getUsage(id, action);
  return { allowed: count < limit, count, limit };
}

// ---- Generic query helpers for the auth layer ----
export async function run(sql, args = []) {
  await initDb();
  return db().execute({ sql, args });
}
export async function get(sql, args = []) {
  const r = await run(sql, args);
  return r.rows[0] || null;
}
