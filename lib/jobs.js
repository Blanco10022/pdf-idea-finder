// Minimal in-process async job runner.
//
// Long operations (idea search 20-90s, PDF guide 20-40s) used to run inside a
// single long HTTP request, which platform proxies (and the browser) can time
// out, losing the work. Instead the request STARTS a job and returns a jobId
// immediately; the client polls /api/jobs/:id until it's done.
//
// The work still runs in this Node process (it's mostly I/O-bound: awaited
// fetches to search/AI APIs), so no separate worker/queue is needed for a
// single free-tier instance. Jobs live in memory and are scoped to a user.
import { randomUUID } from 'node:crypto';

const JOBS = new Map();
const TTL_MS = 15 * 60 * 1000; // keep a finished job this long for polling/result fetch

// Start `work()` in the background. Returns a jobId. `work` is an async function
// resolving to the job result (any value) or throwing (err.status is preserved).
export function startJob(userId, type, work) {
  const id = randomUUID();
  const job = { id, userId, type, status: 'running', result: null, error: null, statusCode: 0, createdAt: Date.now() };
  JOBS.set(id, job);
  (async () => {
    try {
      job.result = await work();
      job.status = 'done';
    } catch (e) {
      job.status = 'error';
      job.error = e.message || 'Job failed';
      job.statusCode = e.status || 500;
    } finally {
      job.finishedAt = Date.now();
      setTimeout(() => JOBS.delete(id), TTL_MS).unref?.();
    }
  })();
  return id;
}

// Returns the job only if it belongs to this user, else null.
export function getJob(id, userId) {
  const job = JOBS.get(id);
  if (!job || job.userId !== userId) return null;
  return job;
}

// Called after a job's result has been consumed (e.g. a one-shot PDF download).
export function dropJob(id) {
  JOBS.delete(id);
}
