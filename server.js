import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateIdeas, NICHES } from './lib/ideas.js';
import { aiEnabled, activeProviders, polish } from './lib/ai.js';
import { sourceStatus } from './lib/sources.js';
import { apifyEnabled } from './lib/apify-trends.js';
import { writeGuide } from './lib/guide.js';
import { renderGuidePdf } from './lib/pdf.js';
import { initDb, getCache, setCache, checkLimit, bumpUsage, dbMode, run, get } from './lib/db.js';
import { registerWithKey, login, logout, userFromToken, mintKey, hasActiveAccess } from './lib/auth.js';
import { startJob, getJob, dropJob } from './lib/jobs.js';

const safeName = (s) => (s || 'guide').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'guide';

// Per-day caps per visitor (abuse + cost control). Generous defaults; 0 = unlimited.
// These become per-plan allowances once accounts + billing land.
const LIMITS = {
  search: Number(process.env.LIMIT_SEARCHES_PER_DAY ?? 100),
  deep: Number(process.env.LIMIT_DEEP_PER_DAY ?? 15),
  pdf: Number(process.env.LIMIT_PDF_PER_DAY ?? 20),
};
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_HOURS ?? 12) * 3600 * 1000;
const visitorId = (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Simple per-IP rate limit so a public deployment can't be used to hammer the data sources.
const hits = new Map();
function rateLimited(ip, limit = 12, windowMs = 60_000) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > limit;
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

// --- Cookie helpers (plain http; no framework) ---
const COOKIE = 'sid';
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
function sessionCookie(req, token, maxAgeSec) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  const age = maxAgeSec === 0 ? '; Max-Age=0' : `; Max-Age=${maxAgeSec}`;
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}${age}`;
}
async function currentUser(req) {
  return userFromToken(readCookie(req, COOKIE));
}

async function readBody(req, maxBytes = 10_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function serveStatic(req, res) {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = normalize(path === '/' ? 'index.html' : path.slice(1));
  if (rel.startsWith('..')) return sendJson(res, 400, { error: 'Bad path' });
  // Revalidate on every load so an updated app.js/css/html is never served stale.
  const noCache = { 'Cache-Control': 'no-cache, must-revalidate' };
  try {
    const data = await readFile(join(PUBLIC_DIR, rel));
    res.writeHead(200, { 'Content-Type': TYPES[extname(rel)] || 'application/octet-stream', ...noCache });
    res.end(data);
  } catch {
    // Single-page app: unknown paths fall back to the shell.
    const data = await readFile(join(PUBLIC_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': TYPES['.html'], ...noCache });
    res.end(data);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // Lightweight health check (no DB) — used by an uptime pinger to keep the
    // free Render instance warm and avoid cold-start delays.
    if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/api/health')) {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end('ok');
    }
    if (req.method === 'GET' && req.url === '/api/config') {
      return sendJson(res, 200, {
        niches: Object.keys(NICHES),
        ai: aiEnabled(),
        providers: activeProviders(),
        sources: sourceStatus(),
        apify: apifyEnabled(),
        limits: LIMITS,
        salesUrl: process.env.SALES_URL || '',
      });
    }

    // --- Auth ---
    if (req.method === 'GET' && req.url === '/api/auth/me') {
      const user = await currentUser(req);
      // active tells the UI whether to show the app or a "renew your subscription"
      // banner (a canceled/lapsed subscription revokes the key but keeps the login).
      const active = user ? await hasActiveAccess(user.id) : false;
      return sendJson(res, 200, { user, active });
    }
    if (req.method === 'POST' && req.url === '/api/auth/register') {
      if (rateLimited(visitorId(req), 8)) return sendJson(res, 429, { error: 'Too many attempts. Wait a minute.' });
      const body = await readBody(req);
      const { user, token } = await registerWithKey(body);
      return sendJson(res, 200, { user }, { 'Set-Cookie': sessionCookie(req, token, 30 * 24 * 3600) });
    }
    if (req.method === 'POST' && req.url === '/api/auth/login') {
      if (rateLimited(visitorId(req), 8)) return sendJson(res, 429, { error: 'Too many attempts. Wait a minute.' });
      const body = await readBody(req);
      const { user, token } = await login(body);
      const active = await hasActiveAccess(user.id);
      return sendJson(res, 200, { user, active }, { 'Set-Cookie': sessionCookie(req, token, 30 * 24 * 3600) });
    }
    if (req.method === 'POST' && req.url === '/api/auth/logout') {
      await logout(readCookie(req, COOKIE));
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }
    // Admin: mint a test license key (gate with ADMIN_TOKEN until the sales page exists).
    if (req.method === 'POST' && req.url === '/api/admin/mint-key') {
      if (!process.env.ADMIN_TOKEN || req.headers['x-admin-token'] !== process.env.ADMIN_TOKEN) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      const body = await readBody(req);
      return sendJson(res, 200, { key: await mintKey(body.note || 'admin') });
    }
    // Admin: delete a user and their license key(s)/sessions/purchase rows (for
    // support + removing test accounts). Gated by ADMIN_TOKEN.
    if (req.method === 'POST' && req.url === '/api/admin/delete-user') {
      if (!process.env.ADMIN_TOKEN || req.headers['x-admin-token'] !== process.env.ADMIN_TOKEN) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) return sendJson(res, 400, { error: 'email required' });
      const u = await get('SELECT id FROM users WHERE email = ?', [email]);
      if (!u) return sendJson(res, 404, { error: 'No such user', email });
      const keys = (await run('SELECT key FROM license_keys WHERE redeemed_by = ?', [u.id])).rows.map((r) => r.key);
      await run('DELETE FROM sessions WHERE user_id = ?', [u.id]);
      for (const k of keys) {
        try { await run('DELETE FROM purchases WHERE license_key = ?', [k]); } catch { /* purchases table may not exist */ }
      }
      await run('DELETE FROM license_keys WHERE redeemed_by = ?', [u.id]);
      await run('DELETE FROM users WHERE id = ?', [u.id]);
      return sendJson(res, 200, { deleted: email, keysRemoved: keys.length });
    }

    if (req.method === 'POST' && req.url === '/api/ideas') {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Please log in.' });
      if (!(await hasActiveAccess(user.id))) {
        return sendJson(res, 402, { error: 'Your subscription is inactive. Renew to keep using PDF Idea Finder.', code: 'subscription_inactive' });
      }
      const id = user.id;
      if (rateLimited(id)) return sendJson(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
      const body = await readBody(req);
      const useAi = Boolean(body.useAi) && aiEnabled();
      const deep = Boolean(body.deepTrends) && apifyEnabled();

      // Daily caps (the costly deep search has its own, smaller cap).
      const s = await checkLimit(id, 'search', LIMITS.search);
      if (!s.allowed) return sendJson(res, 429, { error: `Daily search limit reached (${s.limit}/day). Try again tomorrow.` });
      if (deep) {
        const d = await checkLimit(id, 'deep', LIMITS.deep);
        if (!d.allowed) return sendJson(res, 429, { error: `Daily deep-search limit reached (${d.limit}/day). You can still run normal searches.` });
      }

      // Result cache (shared across visitors — same inputs give the same data).
      const cacheKey = JSON.stringify({
        t: (body.topic || '').trim().toLowerCase(),
        n: body.niche || '',
        c: Number(body.count) || 10,
        ai: useAi ? activeProviders().join('+') : 'none',
        deep,
      });
      const cached = await getCache(cacheKey);
      if (cached) {
        await bumpUsage(id, 'search');
        return sendJson(res, 200, { ...cached, cached: true });
      }

      // Not cached → run the (slow) search as a background job and return a jobId
      // the client polls, so the request can't be timed out by a proxy.
      const jobId = startJob(id, 'ideas', async () => {
        const result = await generateIdeas({
          topic: body.topic,
          niche: body.niche,
          count: body.count,
          polish: useAi ? polish : null,
          deepTrends: deep,
        });
        await setCache(cacheKey, result, CACHE_TTL_MS);
        await bumpUsage(id, 'search');
        if (deep) await bumpUsage(id, 'deep');
        return result;
      });
      return sendJson(res, 202, { jobId });
    }
    if (req.method === 'POST' && req.url === '/api/guide') {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Please log in.' });
      if (!(await hasActiveAccess(user.id))) {
        return sendJson(res, 402, { error: 'Your subscription is inactive. Renew to keep using PDF Idea Finder.', code: 'subscription_inactive' });
      }
      const id = user.id;
      if (rateLimited(id, 6)) return sendJson(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
      const body = await readBody(req, 60_000);
      if (!body.idea?.title) return sendJson(res, 400, { error: 'Missing idea.' });

      const p = await checkLimit(id, 'pdf', LIMITS.pdf);
      if (!p.allowed) return sendJson(res, 429, { error: `Daily guide limit reached (${p.limit}/day). Try again tomorrow.` });

      // Writing + rendering the guide is slow → run as a background job. The job
      // result holds the finished PDF bytes; the client polls, then downloads it
      // from /api/guide/result/:id.
      const jobId = startJob(id, 'guide', async () => {
        const guideKey = 'guide:' + (body.idea.title || '').trim().toLowerCase();
        let guide = await getCache(guideKey);
        let model = 'cache';
        if (!guide) {
          const written = await writeGuide(body.idea);
          guide = written.guide;
          model = written.model;
          await setCache(guideKey, guide, CACHE_TTL_MS);
          await bumpUsage(id, 'pdf'); // only count when we actually generated (cost incurred)
        }
        const pdf = await renderGuidePdf(guide);
        return { pdf, filename: `${safeName(guide.title)}.pdf`, model };
      });
      return sendJson(res, 202, { jobId });
    }

    // Poll a background job's status/result. Scoped to the owning user.
    if (req.method === 'GET' && req.url.startsWith('/api/jobs/')) {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Please log in.' });
      const jobId = decodeURIComponent(req.url.slice('/api/jobs/'.length).split('?')[0]);
      const job = getJob(jobId, user.id);
      if (!job) return sendJson(res, 404, { error: 'Job not found.' });
      if (job.status === 'running') return sendJson(res, 200, { status: 'running' });
      if (job.status === 'error') return sendJson(res, job.statusCode || 500, { status: 'error', error: job.error });
      // done
      if (job.type === 'guide') {
        return sendJson(res, 200, { status: 'done', download: `/api/guide/result/${job.id}`, model: job.result.model });
      }
      return sendJson(res, 200, { status: 'done', result: job.result });
    }

    // Stream a finished guide PDF (one-shot: dropped after download).
    if (req.method === 'GET' && req.url.startsWith('/api/guide/result/')) {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Please log in.' });
      const jobId = decodeURIComponent(req.url.slice('/api/guide/result/'.length).split('?')[0]);
      const job = getJob(jobId, user.id);
      if (!job || job.type !== 'guide' || job.status !== 'done') return sendJson(res, 404, { error: 'Guide not ready.' });
      const { pdf, filename, model } = job.result;
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-Guide-Model': model,
        'Cache-Control': 'no-store',
      });
      res.end(pdf);
      dropJob(job.id);
      return;
    }
    if (req.method === 'GET') return serveStatic(req, res);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    const status = err.status || (err instanceof SyntaxError ? 400 : 500);
    if (status >= 500) console.error(err);
    sendJson(res, status, { error: err.message || 'Server error' });
  }
});

initDb().catch((e) => console.error('DB init failed (continuing; cache/limits degraded):', e.message));

server.listen(PORT, () => {
  console.log(`PDF Idea Finder on http://localhost:${PORT} | AI: ${aiEnabled() ? 'on' : 'off'} | storage: ${dbMode()}`);
});
