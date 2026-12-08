// GET /healthz: the process is up and has a database connection. True on every replica, leader or not, so rolling
// updates, ECS health checks and compose all behave normally; leadership is not health.
//
// Only with the health token (endpoint-tokens.mjs: the process makes it at start and writes it to a file its health
// command reads): without it, or with a wrong one, the answer is 401 unauthorized, the same in every state, before
// anything is checked.
//
// The check is one `SELECT 1` with a time limit, given to the driver as the query's own timeout: a query that does not
// answer in time fails, and the pool destroys its connection instead of reusing it, so a database that stopped
// answering cannot hold the pool's connections once it answers again. /healthz is on the service listener too, which
// machines reach over the internet, so the answer says nothing about why it failed, and a flood of probes is one query
// at a time whose answer is reused for cacheMs.
//
// The pool it is given is its own (server.mjs start: one connection, the same URL, TLS and time limits as the work
// pool's), never the pool the service's work uses: with every work connection busy, the wait for a free one would
// count against the time limit, and a healthy replica that is busy would answer 503 and be taken out of service.
import { sendJson } from './http.mjs';

/** The probe's time limit and how long its answer is reused. */
export const HEALTH_DEFAULTS = Object.freeze({ timeoutMs: 2_000, cacheMs: 1_000 });

/**
 * @param {{ pool: { query(text: string): Promise<unknown> }, timeoutMs?: number, cacheMs?: number }} options pool: the
 *   health check's own pool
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

/**
 * The route handler for GET and HEAD /healthz.
 * @param {{ check: Function }} health createHealth
 * @param {(req: any, res: any, ctx?: any) => boolean} gate the health token's check (endpoint-tokens.mjs tokenGate): false when
 *   it has answered 401
 */
export function healthRoute(health, gate) {
  if (typeof gate !== 'function') throw new TypeError('/healthz needs the check of its token');
  return async (req, res, ctx) => {
    if (!gate(req, res, ctx)) return;
    const { ok } = await health.check();
    if (ok) sendJson(res, 200, { status: 'ok' });
    else sendJson(res, 503, { status: 'unavailable' }, { 'Retry-After': '5' });
  };
}
