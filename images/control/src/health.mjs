// GET /healthz: the process is up and has a database connection. True on every replica, leader or not, so rolling
// updates, ECS health checks and compose all behave normally; leadership is not health.
//
// The check is one `SELECT 1` with a time limit, given to the driver as the query's own timeout: a query that does not
// answer in time fails, and the pool destroys its connection instead of reusing it, so a database that stopped
// answering cannot hold the pool's connections once it answers again. /healthz is on the service listener too, which
// machines reach over the internet, so the answer says nothing about why it failed, and a flood of probes is one query
// at a time whose answer is reused for cacheMs.
import { sendJson } from './http.mjs';

/** The probe's time limit and how long its answer is reused. */
export const HEALTH_DEFAULTS = Object.freeze({ timeoutMs: 2_000, cacheMs: 1_000 });

/**
 * @param {{ pool: { query(text: string): Promise<unknown> }, timeoutMs?: number, cacheMs?: number }} options
 * @returns {{ check(): Promise<{ ok: boolean, database: boolean, stopping: boolean }>, stopping(): void }}
 */
export function createHealth({ pool, timeoutMs = HEALTH_DEFAULTS.timeoutMs, cacheMs = HEALTH_DEFAULTS.cacheMs }) {
  let isStopping = false;
  let last; // { database, at }
  let inFlight;

  function probe() {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const query = pool.query({ text: 'SELECT 1', query_timeout: timeoutMs }).then(
      () => true,
      () => false,
    );
    return Promise.race([query, timeout]).finally(() => clearTimeout(timer));
  }

  async function database() {
    if (last && Date.now() - last.at < cacheMs) return last.database;
    inFlight ??= probe().then((ok) => {
      last = { database: ok, at: Date.now() };
      inFlight = undefined;
      return ok;
    });
    return inFlight;
  }

  return {
    async check() {
      const db = await database();
      return { ok: db && !isStopping, database: db, stopping: isStopping };
    },
    /** From now on /healthz fails: the process is shutting down. */
    stopping() {
      isStopping = true;
    },
  };
}

/** The route handler for GET and HEAD /healthz. */
export function healthRoute(health) {
  return async (req, res) => {
    const { ok } = await health.check();
    if (ok) sendJson(res, 200, { status: 'ok' });
    else sendJson(res, 503, { status: 'unavailable' }, { 'Retry-After': '5' });
  };
}
