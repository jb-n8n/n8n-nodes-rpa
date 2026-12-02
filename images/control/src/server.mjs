// RPA Control: the process. `node --disable-sigusr1 src/server.mjs` reads the settings (config.mjs), checks the
// database schema as the runtime role (db.mjs verifySchema: it never migrates), and serves two listeners:
//   the service listener (machines and n8n workers): /healthz, and the legs as they are added;
//   the admin listener (console, admin API): /healthz, /metrics, and the admin API as it is added.
// A setting that is missing or wrong, a database that does not answer, or a schema that does not match this build stops
// it at start with one log line and exit code 1.
//
// Every wait on the database is bounded, so a database that stops answering (a failover to an address that drops
// packets) cannot hold the process: each connection attempt (DATABASE_TIMEOUTS.connectMs), each query (queryMs, then
// the connection is destroyed rather than reused), the start-up schema check (startMs), and closing the pool at
// shutdown (closeMs). TCP keep-alive finds a peer that vanished. A server-side statement_timeout is set per transaction
// with SET LOCAL where a statement could run long, because a pooler in transaction mode refuses it as a connection
// setting; the README shows how to also set one on the database role.
//
// Signals: SIGTERM, SIGINT and SIGHUP stop gracefully (health fails at once, requests in progress get the grace
// period, then everything is closed); a second signal during the stop exits at once with code 1. The exit code is 1
// from the start until a clean stop, so a start that ends in any unforeseen way is not taken for success.
//
// Later parts plug in through what createControl returns: service.route / service.upgrade and admin.route for their
// paths (http.mjs keeps each listener to its own paths), metrics.provide for their live numbers, onClose for what
// must be closed on shutdown (upgraded sockets are not the servers' any more), pool for the database, config, log.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import pg from 'pg';
import { ConfigError, loadConfig } from './config.mjs';
import { verifySchema } from './db.mjs';
import { healthRoute, createHealth } from './health.mjs';
import { createListener, proxyList } from './http.mjs';
import { createLogger } from './log.mjs';
import { createMetrics, metricsRoute } from './metrics.mjs';

/** Time limits on the database, in milliseconds. */
export const DATABASE_TIMEOUTS = Object.freeze({
  /** Connecting and logging in, and waiting for a free connection when the pool is full. */
  connectMs: 5_000,
  /** One query, unless the caller gives its own: past it the query fails and its connection is destroyed. */
  queryMs: 15_000,
  /** TCP keep-alive starts probing a silent connection after this long. */
  keepAliveDelayMs: 10_000,
  /** An idle connection is closed after this long. */
  idleMs: 30_000,
  /** The start-up schema check, as a whole. */
  startMs: 20_000,
  /** Closing the pool at shutdown. */
  closeMs: 5_000,
});

/** Settles with the promise, or rejects with an error of `code` after ms. The promise's late rejection is swallowed. */
function within(promise, ms, code, message) {
  let timer;
  promise.catch(() => {});
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message), { code })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The database pool as the rest of the service sees it: query, connect, end and the counts of a pg Pool, and nothing
 * else. The pg Pool behind it keeps the connection string (and so the password) in its options; that object is held in
 * a private field, so util.inspect, JSON.stringify and a crash dump of the control or its pool show no secret.
 */
export class DatabasePool {
  #pool;
  #closeMs;
  constructor(pool, closeMs = DATABASE_TIMEOUTS.closeMs) {
    this.#pool = pool;
    this.#closeMs = closeMs;
  }
  query(...args) {
    return this.#pool.query(...args);
  }
  connect() {
    return this.#pool.connect();
  }
  /** Ends the pool; resolves when it has ended or after closeMs, whichever is first (a hung connection cannot hold it). */
  end(closeMs = this.#closeMs) {
    return within(this.#pool.end(), closeMs, 'ETIMEDOUT', 'the database pool did not close in time').catch(() => {});
  }
  get totalCount() {
    return this.#pool.totalCount;
  }
  get idleCount() {
    return this.#pool.idleCount;
  }
  get waitingCount() {
    return this.#pool.waitingCount;
  }
  toJSON() {
    return '[database pool]';
  }
  [inspect.custom]() {
    return `DatabasePool { total: ${this.totalCount}, idle: ${this.idleCount}, waiting: ${this.waitingCount} }`;
  }
}

/**
 * A pool for the runtime role, with every wait bounded (DATABASE_TIMEOUTS). Every client gets an 'error' listener when
 * it connects and keeps it for its whole life, checked out or idle: a server that ends a connection (a failover, an
 * idle-session timeout, a pooler restart) raises 'error' on the client, which without a listener would crash the
 * process. The error is logged by code and message only, and the client is dropped by the pool.
 * @param {{ connectionString: string, poolMax: number }} database config.database
 * @param {{ log?: any, timeouts?: Partial<typeof DATABASE_TIMEOUTS> }} [options]
 */
export function createPool(database, { log, timeouts = {} } = {}) {
  const t = { ...DATABASE_TIMEOUTS, ...timeouts };
  const pool = new pg.Pool({
    connectionString: database.connectionString,
    max: database.poolMax,
    connectionTimeoutMillis: t.connectMs,
    query_timeout: t.queryMs,
    idleTimeoutMillis: t.idleMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: t.keepAliveDelayMs,
  });
  const onError = (err) => log?.warn('database connection error', { error: err });
  pool.on('error', onError);
  pool.on('connect', (client) => client.on('error', onError));
  return new DatabasePool(pool, t.closeMs);
}

/** Which setting a listener's address comes from, for error messages. */
const LISTEN_SETTING = { service: 'RPA_CONTROL_SERVICE_LISTEN', admin: 'RPA_CONTROL_ADMIN_LISTEN' };

/**
 * The listeners and their routes, without starting them.
 * @param {{ config: ReturnType<typeof loadConfig>, pool: any, log: ReturnType<typeof createLogger>,
 *   health?: { timeoutMs?: number, cacheMs?: number }, metrics?: { timeoutMs?: number, cacheMs?: number },
 *   limits?: Partial<import('./http.mjs').DEFAULT_LIMITS>, closeTimeoutMs?: number }} options
 *   closeTimeoutMs: how long close() waits for each onClose function
 */
export function createControl({ config, pool, log, health: healthOptions = {}, metrics: metricsOptions = {}, limits = {}, closeTimeoutMs = DATABASE_TIMEOUTS.closeMs }) {
  const proxies = proxyList(config.trustedProxies);
  const service = createListener('service', { log, proxies, limits, maxConnections: config.service.maxConnections });
  const admin = createListener('admin', { log, proxies, limits });
  const health = createHealth({ pool, ...healthOptions });
  const metrics = createMetrics({ pool, ...metricsOptions });
  // One replica leads until lease-row leadership is added; that part provides the real flag.
  metrics.provide({ leader: () => true });

  service.route('GET', '/healthz', healthRoute(health));
  admin.route('GET', '/healthz', healthRoute(health));
  admin.route('GET', '/metrics', metricsRoute(metrics));

  const closers = [];
  const servers = { service: service.server, admin: admin.server };
  let closing;

  function listenOne(which, { host, port }) {
    const server = servers[which];
    return new Promise((resolve, reject) => {
      const failed = (err) => {
        const code = typeof err?.code === 'string' ? err.code : 'error';
        reject(Object.assign(new Error(`the ${which} listener cannot listen on ${LISTEN_SETTING[which]} (${code})`), { code }));
      };
      server.once('error', failed);
      server.listen({ host, port }, () => {
        server.removeListener('error', failed);
        resolve();
      });
    });
  }

  async function doClose(graceMs) {
    health.stopping();
    const stopped = Object.values(servers).map(
      (s) =>
        new Promise((resolve) => {
          if (!s.listening) return resolve();
          s.close(() => resolve());
          s.closeIdleConnections();
        }),
    );
    let timer;
    await Promise.race([
      Promise.all(stopped),
      new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
    for (const s of Object.values(servers)) s.closeAllConnections();
    await Promise.all(stopped);
    for (const fn of [...closers].reverse()) {
      try {
        await within(Promise.resolve().then(fn), closeTimeoutMs, 'ETIMEDOUT', 'a close step did not finish in time');
      } catch (err) {
        log.error('error while stopping', { error: err });
      }
    }
  }

  return {
    config,
    pool,
    log,
    health,
    metrics,
    service,
    admin,
    /**
     * Starts both listeners (config.service and config.admin unless given). If one cannot listen, neither does, and the
     * error names the setting.
     */
    async listen(addresses = { service: config.service, admin: config.admin }) {
      const results = await Promise.allSettled([listenOne('service', addresses.service), listenOne('admin', addresses.admin)]);
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) {
        await Promise.all(Object.values(servers).map((s) => (s.listening ? new Promise((resolve) => s.close(() => resolve())) : undefined)));
        throw failure.reason;
      }
    },
    /** http://host:port of a listener that is listening (for tests and the start log). */
    address(which) {
      const a = servers[which].address();
      const host = a.family === 'IPv6' ? `[${a.address}]` : a.address;
      return `http://${host}:${a.port}`;
    },
    /** fn runs at close, after the listeners stop taking connections: close upgraded sockets, stop timers. */
    onClose(fn) {
      closers.push(fn);
    },
    /**
     * Fails /healthz, stops taking connections, lets requests in progress finish for up to graceMs, then closes what
     * is left and runs the onClose functions, last registered first, each for at most closeTimeoutMs (a failure or a
     * timeout is logged and the next one runs). Calling it again returns the same promise.
     */
    close(graceMs = 5000) {
      closing ??= doClose(graceMs);
      return closing;
    },
  };
}

/**
 * Starts RPA Control: a pool, the schema check (refuses a schema behind this build, or ahead of it unless
 * RPA_CONTROL_ALLOW_NEWER_SCHEMA=1; at most startTimeoutMs), then both listeners. Resolves to the control; rejects when
 * it cannot start, without waiting for the pool to close.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {{ log?: ReturnType<typeof createLogger>, listen?: { service: { host?: string, port: number }, admin: { host?: string, port: number } },
 *   startTimeoutMs?: number, timeouts?: Partial<typeof DATABASE_TIMEOUTS> }} [options]
 */
export async function start(config, { log = createLogger(), listen, startTimeoutMs = DATABASE_TIMEOUTS.startMs, timeouts } = {}) {
  const pool = createPool(config.database, { log, timeouts });
  try {
    const schema = await within(
      verifySchema(pool, { allowAhead: config.database.allowNewerSchema, log: (m) => log.warn(m) }),
      startTimeoutMs,
      'ETIMEDOUT',
      `the database did not answer the schema check within ${startTimeoutMs} ms`,
    );
    const control = createControl({ config, pool, log });
    control.onClose(() => pool.end());
    await control.listen(listen);
    log.info('started', {
      service: control.address('service'),
      admin: control.address('admin'),
      publicHosts: config.publicHosts,
      trustedProxies: config.trustedProxies.length,
      requirePolicy: config.requirePolicy,
      schema: schema.current,
    });
    return control;
  } catch (err) {
    pool.end(); // bounded, and not awaited: the caller logs and exits now
    throw err;
  }
}

/** Signals that stop the service gracefully. */
export const STOP_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT', 'SIGHUP']);

/**
 * The process: settings, start, signals, exit codes. Exported for tests, which pass their own process stand-in.
 * @param {{ env?: Record<string, string | undefined>, log?: ReturnType<typeof createLogger>, startControl?: typeof start,
 *   proc?: NodeJS.Process, stopDeadlineMs?: number }} [options]
 *   stopDeadlineMs: a stop that has not finished by then exits with code 1
 */
export function runMain({ env = process.env, log = createLogger(), startControl = start, proc = process, stopDeadlineMs = 20_000 } = {}) {
  proc.exitCode = 1;
  let state = 'starting';
  // Exits once the log lines have left the process (a pipe can be asynchronous), or after a second whatever stdout does.
  const exit = (code) => {
    const timer = setTimeout(() => proc.exit(code), 1000);
    log.flush(() => {
      clearTimeout(timer);
      proc.exit(code);
    });
  };
  const fail = (msg, fields) => {
    state = 'failed';
    log.error(msg, fields);
    exit(1);
  };
  // The event loop ran empty before the start succeeded or failed: a promise was lost somewhere. Say so and exit 1.
  proc.on('beforeExit', () => {
    if (state === 'starting') fail('cannot start: the start ended without a result');
  });
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) fail(`cannot start: ${err.message}`);
    else fail('cannot start: the settings could not be read', { error: err });
    return;
  }
  for (const warning of config.warnings) log.error(warning);
  startControl(config, { log }).then(
    (control) => {
      state = 'running';
      let stopping = false;
      const stop = (signal) => {
        if (stopping) {
          log.error('stopping now: a second signal arrived during the stop', { signal });
          exit(1);
          return;
        }
        stopping = true;
        log.info('stopping', { signal });
        const deadline = setTimeout(() => {
          log.error('the stop did not finish in time');
          exit(1);
        }, stopDeadlineMs);
        control.close().then(
          () => {
            clearTimeout(deadline);
            state = 'stopped';
            proc.exitCode = 0;
            exit(0);
          },
          (err) => {
            clearTimeout(deadline);
            log.error('error while stopping', { error: err });
            exit(1);
          },
        );
      };
      for (const signal of STOP_SIGNALS) proc.on(signal, stop);
    },
    (err) => fail('cannot start', { error: err }),
  );
}

// The loader resolves symlinks in the entry path; argv[1] keeps them, so compare real paths.
function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) runMain();
