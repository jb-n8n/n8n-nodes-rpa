// RPA Control: the process. `node src/server.mjs` reads the settings (config.mjs), checks the database schema as the
// runtime role (db.mjs verifySchema: it never migrates), and serves two listeners:
//   the service listener (machines and n8n workers): /healthz, and the legs as they are added;
//   the admin listener (console, admin API): /healthz, /metrics, and the admin API as it is added.
// A setting that is missing or wrong, or a schema that does not match this build, stops it at start with one log line.
//
// Later parts plug in through what createControl returns: service.route / service.upgrade and admin.route for their
// paths (http.mjs keeps each listener to its own paths), metrics.provide for their live numbers, onClose for what
// must be closed on shutdown (upgraded sockets are not the servers' any more), pool for the database, config, log.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ConfigError, loadConfig } from './config.mjs';
import { verifySchema } from './db.mjs';
import { healthRoute, createHealth } from './health.mjs';
import { createListener, proxyList } from './http.mjs';
import { createLogger } from './log.mjs';
import { createMetrics, metricsRoute } from './metrics.mjs';

/**
 * A pg Pool for the runtime role. Every client gets an 'error' listener when it connects and keeps it for its whole
 * life, checked out or idle: a server that ends a connection (a failover, an idle-session timeout, a pooler restart)
 * raises 'error' on the client, which without a listener would crash the process. The error is logged by code and
 * message only, and the client is dropped by the pool.
 * @param {{ connectionString: string, poolMax: number }} database config.database
 */
export function createPool(database, { log, connectionTimeoutMillis = 5000, idleTimeoutMillis = 30_000 } = {}) {
  const pool = new pg.Pool({ connectionString: database.connectionString, max: database.poolMax, connectionTimeoutMillis, idleTimeoutMillis });
  const onError = (err) => log?.warn('database connection error', { error: err });
  pool.on('error', onError);
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}

/**
 * The listeners and their routes, without starting them.
 * @param {{ config: ReturnType<typeof loadConfig>, pool: any, log: ReturnType<typeof createLogger>,
 *   health?: { timeoutMs?: number, cacheMs?: number }, metrics?: { timeoutMs?: number, cacheMs?: number } }} options
 */
export function createControl({ config, pool, log, health: healthOptions = {}, metrics: metricsOptions = {} }) {
  const proxies = proxyList(config.trustedProxies);
  const service = createListener('service', { log, proxies });
  const admin = createListener('admin', { log, proxies });
  const health = createHealth({ pool, ...healthOptions });
  const metrics = createMetrics({ pool, ...metricsOptions });
  // One replica leads until lease-row leadership is added; that part provides the real flag.
  metrics.provide({ leader: () => true });

  service.route('GET', '/healthz', healthRoute(health));
  admin.route('GET', '/healthz', healthRoute(health));
  admin.route('GET', '/metrics', metricsRoute(metrics));

  const closers = [];
  const servers = { service: service.server, admin: admin.server };

  function listenOne(server, { host, port }) {
    return new Promise((resolve, reject) => {
      const failed = (err) => reject(err);
      server.once('error', failed);
      server.listen({ host, port }, () => {
        server.removeListener('error', failed);
        resolve();
      });
    });
  }

  return {
    config,
    pool,
    log,
    health,
    metrics,
    service,
    admin,
    /** Starts both listeners (config.service and config.admin unless given). If one cannot listen, neither does. */
    async listen(addresses = { service: config.service, admin: config.admin }) {
      const results = await Promise.allSettled([listenOne(servers.service, addresses.service), listenOne(servers.admin, addresses.admin)]);
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) {
        for (const s of Object.values(servers)) if (s.listening) s.close();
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
     * is left and runs the onClose functions (last registered first).
     */
    async close(graceMs = 5000) {
      health.stopping();
      const closing = Object.values(servers).map(
        (s) =>
          new Promise((resolve) => {
            if (!s.listening) return resolve();
            s.close(() => resolve());
            s.closeIdleConnections();
          }),
      );
      let timer;
      await Promise.race([
        Promise.all(closing),
        new Promise((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
      for (const s of Object.values(servers)) s.closeAllConnections();
      await Promise.all(closing);
      for (const fn of closers.reverse()) {
        try {
          await fn();
        } catch (err) {
          log.error('error while stopping', { error: err });
        }
      }
    },
  };
}

/**
 * Starts RPA Control: a pool, the schema check (refuses a schema behind this build, or ahead of it unless
 * RPA_CONTROL_ALLOW_NEWER_SCHEMA=1), then both listeners. Resolves to the control; rejects (and ends the pool) when it
 * cannot start.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {{ log?: ReturnType<typeof createLogger>, listen?: { service: { host?: string, port: number }, admin: { host?: string, port: number } } }} [options]
 */
export async function start(config, { log = createLogger(), listen } = {}) {
  const pool = createPool(config.database, { log });
  try {
    const schema = await verifySchema(pool, { allowAhead: config.database.allowNewerSchema, log: (m) => log.warn(m) });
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
    await pool.end().catch(() => {});
    throw err;
  }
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

if (isMainModule()) {
  const log = createLogger();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    log.error(`cannot start: ${err.message}`);
    process.exit(1);
  }
  for (const warning of config.warnings) log.warn(warning);
  start(config, { log }).then(
    (control) => {
      const stop = (signal) => {
        log.info('stopping', { signal });
        control.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    },
    (err) => {
      log.error('cannot start', { error: err });
      process.exit(1);
    },
  );
}
