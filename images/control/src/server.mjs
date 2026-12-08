// The process of both images, RPA Queue and RPA Control (role.mjs: the role is fixed in the image).
// `node --disable-sigusr1 src/server.mjs` reads the settings (config.mjs), checks the database schema as the runtime
// role (db.mjs verifySchema: it never migrates), writes its health token file, and serves two listeners:
//   the service listener (machines and n8n workers): /healthz, and the legs as they are added; HTTPS and WSS when
//     the TLS_CERT_FILE and TLS_KEY_FILE settings are set, plain HTTP behind a TLS proxy otherwise;
//   the admin listener (console, admin API): /healthz, /metrics, and the admin API as it is added; HTTPS with the same
//     certificate and key when it is not loopback-only (tls-client.mjs adminServesTls), plain HTTP otherwise. The start
//     line says which (adminTls).
// Every route answers a caller without a valid credential with a refusal and nothing else. /healthz takes only the
// health token, which the process makes at every start and writes to the HEALTH_TOKEN_FILE setting's file before the
// listeners take connections (the image's health command reads it), and removes at a clean stop; /metrics takes only a
// token of the METRICS_TOKEN_FILE setting, and refuses every call without that setting (endpoint-tokens.mjs). An address
// whose recent requests were refused for a credential that is not valid is answered 429 for a short time before its
// next credential is looked up (address-limit.mjs createRefusals); a valid credential never counts toward it.
// RPA Queue (role queue) makes no machine side (createMachineSide): its service listener has /healthz, the work queue
// routes, the review list and the audit intake only, and answers every other path as one that never existed; its admin
// API and console refuse what is about enrollment tokens, machines and pools. RPA Control (role control) is the mirror
// image: it makes no work queues (createWorkQueues), so its service listener answers the queue, item and review paths
// as ones that never existed, and its admin API and console refuse what is about work queues (admin.mjs,
// client-keys.mjs).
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
// Signals: SIGTERM, SIGINT and SIGHUP stop gracefully; a second signal during the stop exits at once with code 1, and
// a stop that has not finished within STOP_LIMITS.deadlineMs exits with code 1. The exit code is 1 from the start until
// a clean stop, so a start that ends in any unforeseen way is not taken for success. SIGUSR1 opens no inspector: the start
// script runs Node with --disable-sigusr1 (Node 22.14 or later).
//
// Leadership (leader.mjs): of two replicas one leads; the other answers /healthz and /metrics (each with its token),
// passes every other admin request on to the leader (admin-forward.mjs) once it has checked it itself (standbyGate:
// the admin key, or for the console a sign-in route or a cookie of a session's form, which the leader then checks),
// and answers everything else with 503 not_leader. start() keeps
// the lease on a connection of its own, writes this replica's admin address with it, and hands the service the
// leader's checked writes; a replica that stops leading closes every connection at once.
//
// The stop, in order (close()): /healthz fails at once; the heartbeats not yet written are written and the lease is
// given up (the other replica takes over at its next try); the listeners take no new connections and requests in progress
// get graceMs, then the HTTP connections left are closed; the onClose functions run, last registered first, each for
// at most closeStepMs (they close the upgraded sockets, which are not the servers' any more; start() also removes the
// health token file here); the connections still open get remainingMs, then are destroyed; last, the database pools
// are closed (DATABASE_TIMEOUTS.closeMs at most).
//
// Database connections: the work pool (the DATABASE_POOL_MAX setting), the lease's one connection (leader.mjs) and
// /healthz's one (health.mjs), so a replica opens at most the pool's size plus two. The health check has a connection
// of its own so that a pool busy with the service's work cannot fail it: an orchestrator would take a healthy replica
// out of service at the moment it is busiest.
//
// Later parts plug in through what createControl returns: service.route / service.upgrade and admin.route for their
// paths (http.mjs keeps each listener to its own paths), metrics.provide for their live numbers, onClose for what
// must be closed on shutdown (their upgraded sockets, which the stop does not close before the onClose functions ran),
// pool for the database, healthPool for the health check's connection, config, log.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import pg from 'pg';
import { ConfigError, loadConfig, POST_QUANTUM_GROUPS } from './config.mjs';
import { verifySchema } from './db.mjs';
import { enrollRoute } from './enroll.mjs';
import { adminKeyCheck, adminMessages, adminRoutes, MAX_ADMIN_BODY_BYTES } from './admin.mjs';
import { advertisedAdminAddress, createAdminForwarding } from './admin-forward.mjs';
import { answerWithoutSession, consoleRoutes, hasSessionCookie, SIGN_IN_PATHS } from './console/console.mjs';
import { createRefusals, limitedLookup } from './address-limit.mjs';
import { createAudit } from './audit.mjs';
import { auditIntakeRoute } from './audit-intake.mjs';
import { createChannelRecords, createChannelStore } from './channel-records.mjs';
import { endpointMessages, newHealthToken, removeHealthTokenFile, tokenGate, writeHealthTokenFile } from './endpoint-tokens.mjs';
import { healthRoute, createHealth } from './health.mjs';
import { createListener, httpMessages, proxyList } from './http.mjs';
import { itemReadRoute } from './item-read-route.mjs';
import { createLeader, LEASE, replicaName, soleReplica } from './leader.mjs';
import { createLogger } from './log.mjs';
import { machinesRoute, poolsRoute } from './machines-route.mjs';
import { createMachineLeg } from './machine-leg.mjs';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import { createMetrics, metricsRoute } from './metrics.mjs';
import { secretHash } from '../protocol/messages.mjs';
import { createPoolRead } from './pool-read.mjs';
import { createQueues, SWEEP } from './queues.mjs';
import { setting } from './role.mjs';
import { adminServesTls, firstPublicHost, pinnedTlsOptions } from './tls-client.mjs';
import { reviewRoute } from './review-route.mjs';
import { createRegistry } from './registry.mjs';
import { lookupClientKey } from './secrets.mjs';
import { createWorkerLeg } from './worker-leg.mjs';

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

/** Time limits on the stop, in milliseconds. */
export const STOP_LIMITS = Object.freeze({
  /** Requests in progress finish within this; then their connections are closed. */
  graceMs: 5_000,
  /** Each onClose function. */
  closeStepMs: 5_000,
  /** Connections still open after the onClose functions; then they are destroyed. */
  remainingMs: 1_000,
  /** The whole stop: past it the process exits with code 1. */
  deadlineMs: 20_000,
  /** The last log lines leaving the process before it exits. */
  flushMs: 1_000,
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
const LISTEN_SETTING = { service: setting('SERVICE_LISTEN'), admin: setting('ADMIN_LISTEN') };

/**
 * The machine side of RPA Control (role.machines): enrollment, the machine registry and leg, the records of
 * resumable data channels, the worker leg, the machine list and the pools' capacity, with their metrics and closers.
 * Registered on `service` in the order the routes always had; the data channels' upgrade comes last (attachData).
 * closeMachineLegs: what a replica that stops leading closes after the worker legs and the waiting claims. clientKeys:
 * the client key lookup behind the limit on refused credentials (address-limit.mjs); refusals: that limit, which
 * enrollment's tokens count in too.
 */
function createMachineSide({ config, pool, writes, log, audit, leader, service, metrics, closers, clientKeys, refusals }) {
  service.route('POST', CONTROL_PATHS.enroll, enrollRoute({ pool: writes, config, log, refusals }));
  // The machine leg; the registry holds its machines (the admin API drops and lists them through it).
  const machineOf = (e) => ({ id: e.machineId, name: e.name, pool: e.pool });
  const registry = createRegistry({
    pool,
    writePool: writes,
    log,
    onEvent: (e) => {
      if (e.type === 'machine.duplicate') audit.emit('machine.duplicate', { actor: `machine:${e.machineId}`, alert: true, machine: machineOf(e) });
    },
  });
  registry.subscribe((change) => {
    if (change.type === 'attach') audit.emit('machine.connect', { actor: `machine:${change.machineId}`, machine: machineOf(change) });
    else if (change.type === 'detach') audit.emit('machine.disconnect', { actor: `machine:${change.machineId}`, machine: machineOf(change), reason: 'closed' });
    else if (change.type === 'drop' && change.held) audit.emit('machine.disconnect', { actor: `machine:${change.machineId}`, machine: machineOf(change), reason: change.code });
  });
  // The records of resumable data channels (the channels table): read by both legs, written by the leader.
  const records = createChannelRecords({ store: createChannelStore(pool, writes), log });
  closers.push(() => records.close());
  // Machines hold at most three quarters of the service listener's connections (http.mjs connectionShares).
  const machineLeg = createMachineLeg({ registry, log, publicHosts: config.publicHosts, records, maxMachines: service.shares?.machines });
  service.upgrade(CONTROL_PATHS.machine, machineLeg.upgrade);
  metrics.provide({ machinesConnected: () => registry.size });
  closers.push(() => registry.close(), () => machineLeg.close());
  // The worker leg and the data channels.
  const workerLeg = createWorkerLeg({
    registry, log, publicHosts: config.publicHosts, requirePolicy: config.requirePolicy, lookupClientKey: clientKeys, audit, leading: leader.isLeader, records,
  });
  service.upgrade(CONTROL_PATHS.connect, workerLeg.connect);
  service.route('GET', CONTROL_PATHS.machines, machinesRoute({ registry, lookupClientKey: clientKeys, log }));
  // The capacity of the key's pools, as the admin API's pool list has it (admin.mjs listPools), on the replica that leads.
  service.route('GET', CONTROL_PATHS.pools, poolsRoute({ db: pool, workerLeg, lookupClientKey: clientKeys, log, leading: leader.isLeader }));
  return {
    registry,
    workerLeg,
    attachData() {
      service.upgrade({ prefix: CONTROL_PATHS.data }, workerLeg.data);
      metrics.provide({ channelsOpen: () => workerLeg.channelsOpen, runsWaiting: () => workerLeg.capacity(), openTimeouts: () => workerLeg.openTimeouts });
      closers.push(() => workerLeg.close());
    },
    closeMachineLegs() {
      machineLeg.close().catch((err) => log.error('could not close the machine legs', { error: err }));
    },
  };
}

/**
 * What a replica that does not lead checks itself before it passes an admin listener request on to the leader
 * (admin-forward.mjs gate): true when it has answered the request. An admin API request without a valid admin key: the
 * leader's 401 (and the refusal counted, as the leader counts it). A console request that is not one of the sign-in
 * routes and carries no session cookie of the console's form: the leader's redirect to sign-in or 401. Any other path
 * (none is registered today): 503 not_leader, never passed on unchecked.
 * @param {{ config: ReturnType<typeof loadConfig>, refusedAdmin: (address: string) => void }} options
 */
function standbyGate({ config, refusedAdmin }) {
  const adminKeyOk = adminKeyCheck(config.adminKey);
  const unauthorized = adminMessages(config.role).unauthorized;
  const texts = httpMessages(config.role);
  const under = (path, root) => path === root || path.startsWith(`${root}/`);
  return (req, res, ctx) => {
    if (under(ctx.path, '/v1/admin')) {
      if (adminKeyOk(req) !== undefined) return false;
      refusedAdmin(ctx.address);
      ctx.error(401, 'unauthorized', unauthorized, { 'WWW-Authenticate': 'Bearer' });
      return true;
    }
    if (under(ctx.path, '/console')) {
      if (SIGN_IN_PATHS.includes(ctx.path) || hasSessionCookie(req)) return false;
      answerWithoutSession(req, res, config.role.product);
      return true;
    }
    res.shouldKeepAlive = false;
    ctx.error(503, 'not_leader', texts.not_leader, { 'Retry-After': '1' });
    return true;
  };
}

/**
 * The work queues of RPA Queue (role.workQueues, queues.mjs): the queue and item routes, the review list, the read of
 * one item, the long poll and the sweeper on the replica that leads, and the admin API's review routes and routes of
 * what queues feed.
 * queueOptions: the sweeper's interval (start() runs it; without one only sweep() does) and, in tests, the clock.
 */
function createWorkQueues({ config, pool, writes, log, audit, leader, service, admin, adminApi, poolRead, closers, queueOptions, clientKeys }) {
  const queues = createQueues({
    pool, writes, log, audit, leading: leader.isLeader, actor: () => `replica:${leader.holder ?? replicaName()}`,
    lookupClientKey: clientKeys, sweepMs: 0, crowded: service.crowded, role: config.role, follow: poolRead, ...queueOptions,
  });
  service.route('POST', { prefix: CONTROL_PATHS.queues }, queues.queueRoute);
  service.route('POST', { prefix: CONTROL_PATHS.items }, queues.itemRoute);
  service.route('GET', CONTROL_PATHS.review, reviewRoute({ pool, lookupClientKey: clientKeys, log, role: config.role }));
  // One item, by its id or by its queue and reference: one handler for both paths.
  const itemRead = itemReadRoute({ pool, lookupClientKey: clientKeys, audit, log, role: config.role });
  service.route('GET', { prefix: CONTROL_PATHS.queues }, itemRead);
  service.route('GET', { prefix: CONTROL_PATHS.items }, itemRead);
  queues.adminRoutes(admin, { ...adminApi, db: writes });
  closers.push(() => queues.close());
  return queues;
}

/**
 * The listeners and their routes, without starting them.
 * @param {{ config: ReturnType<typeof loadConfig>, pool: any, healthPool?: any, log: ReturnType<typeof createLogger>,
 *   health?: { timeoutMs?: number, cacheMs?: number }, metrics?: { timeoutMs?: number, cacheMs?: number },
 *   limits?: Partial<import('./http.mjs').DEFAULT_LIMITS>, closeTimeoutMs?: number, remainingMs?: number, closePool?: boolean }} options
 *   healthPool: the pool of /healthz's own connection (start() makes one of a single connection; without one the
 *   health check uses pool, as the tests of single parts run it);
 *   closeTimeoutMs: how long close() waits for each onClose function; remainingMs: how long it then waits for the
 *   connections still open; closePool: close() ends the pool and the health check's pool last (start() owns them;
 *   tests pass their own);
 *   deliverAudit: listen() starts the delivery of the audit outbox when an audit address is set (tests drive it);
 *   leader: this replica's leadership (leader.mjs createLeader, which start passes; started by its owner). Without one
 *   the control is a replica on its own that always leads (soleReplica), as the tests of single parts run it;
 *   forward: options of the admin forwarding (admin-forward.mjs: now, timeoutMs, acceptTarget; tests on one host pass
 *   their own); poolRead: options of RPA Queue's read of the pools' machines (pool-read.mjs: now, times, request; tests
 *   make the interval short); healthToken: the token /healthz takes (start() makes one and writes its file; without one
 *   a new one is made, which the control's healthToken gives the tests)
 */
export function createControl({
  config,
  pool,
  healthPool = pool,
  log,
  health: healthOptions = {},
  metrics: metricsOptions = {},
  limits = {},
  closeTimeoutMs = STOP_LIMITS.closeStepMs,
  remainingMs = STOP_LIMITS.remainingMs,
  closePool = false,
  deliverAudit = true,
  leader = soleReplica(pool),
  forward = {},
  queues: queueOptions = {},
  poolRead: poolReadOptions = {},
  healthToken = newHealthToken(),
}) {
  // Every write the service makes goes through the leader's check (leader.mjs); reads, health, metrics and the
  // events of what this process saw (audit.mjs) use the pool.
  const writes = leader.fenced;
  const proxies = proxyList(config.trustedProxies);
  // Refused credentials per address (address-limit.mjs): client keys, enrollment tokens, console session cookies, and
  // health and metrics tokens. An address over the limit is answered 429 before its next credential is looked up.
  const refusals = createRefusals();
  const clientKeys = limitedLookup(refusals, (key) => lookupClientKey(pool, key));
  const service = createListener('service', { log, proxies, limits, maxConnections: config.service.maxConnections, tls: config.tls, leading: leader.isLeader, role: config.role });
  // A replica that does not lead passes admin requests on to the one that leads (admin-forward.mjs).
  // It checks a request itself before it passes it on (standbyGate); the audit outbox counts its refused admin requests.
  const gate = standbyGate({ config, refusedAdmin: (address) => audit.refusedAdmin(address) });
  // The admin listener serves TLS with the service's certificate when it is not loopback-only; the hop to the leader
  // then trusts that certificate alone and checks the first public host (tls-client.mjs).
  const adminTls = adminServesTls(config.admin.host, config.tls !== undefined) ? config.tls : undefined;
  const hopTls = adminTls === undefined ? undefined : pinnedTlsOptions(adminTls.cert, firstPublicHost(config.publicHosts[0]));
  const forwarding = createAdminForwarding({ pool, writes, log, leader, maxBodyBytes: MAX_ADMIN_BODY_BYTES, role: config.role, gate, tls: hopTls, ...forward });
  const admin = createListener('admin', { log, proxies, limits, tls: adminTls, leading: leader.isLeader, forwarding, role: config.role });
  forwarding.attach(admin);
  const health = createHealth({ pool: healthPool, ...healthOptions });
  // RPA Queue follows the machines of the Windows pools its queues feed, when it has RPA Control's address
  // (config.poolRead): the replica that leads reads them (pool-read.mjs), the claims and the views read its memory.
  const poolRead = config.role.workQueues ? createPoolRead({ settings: config.poolRead, db: pool, log, leader, ...poolReadOptions }) : undefined;
  // With no audit address nothing waits for delivery: the outbox's pending and lag gauges are 0 and not read. Without the
  // machine side its series are left out (metrics.mjs); RPA Queue adds its series per thing its queues feed. The names
  // have the role's prefix.
  const metrics = createMetrics({
    pool, audit: config.audit, machines: config.role.machines, feeds: config.role.workQueues, prefix: config.role.metricsPrefix, follow: poolRead, ...metricsOptions,
  });
  // On every replica: the service listener's open connections, read at each scrape (SERVICE_MAX_CONNECTIONS).
  metrics.provide({ leader: () => leader.isLeader(), serviceConnections: () => service.connections() });

  // /healthz on both listeners with the health token alone, /metrics with a metrics token alone (endpoint-tokens.mjs).
  const endpointTexts = endpointMessages(config.role);
  const healthGate = tokenGate({ hashes: [secretHash(healthToken)], log, path: '/healthz', message: endpointTexts.health, refusals });
  const metricsGate = tokenGate({ hashes: config.metricsToken?.hashes ?? [], log, path: '/metrics', message: endpointTexts.metrics, refusals });
  service.route('GET', '/healthz', healthRoute(health, healthGate));
  admin.route('GET', '/healthz', healthRoute(health, healthGate));
  admin.route('GET', '/metrics', metricsRoute(metrics, metricsGate));

  const closers = [];
  // The audit outbox: closed last (registered first), so the records of what the stop ends are written.
  const audit = createAudit({ pool, settings: config.audit, log, leader });
  closers.push(() => audit.close());
  metrics.provide({ auditDelivered: () => audit.counters.delivered, auditFailures: () => audit.counters.failures });
  // The machine side: enrollment, the machine leg, the worker leg and the data channels, the machine list and the
  // pools' capacity. In RPA Queue none of it is made: its paths are not registered, so the service listener answers them
  // as a path that never existed (http.mjs), and nothing of it runs in the background.
  const machineSide = !config.role.machines ? undefined : createMachineSide({ config, pool, writes, log, audit, leader, service, metrics, closers, clientKeys, refusals });
  service.route('POST', CONTROL_PATHS.audit, auditIntakeRoute({ writes, lookupClientKey: clientKeys, log, role: config.role }));
  // The work queues are made below, with the admin API's guard: a revoked key's waiting claims are ended through them
  // once they exist (every admin request comes after createControl returns).
  const queueClaims = config.role.workQueues ? { endKey: (keyId, options) => queues?.endKey(keyId, options) ?? 0 } : undefined;
  const adminApi = adminRoutes(admin, { pool: writes, config, log, registry: machineSide?.registry, workerLeg: machineSide?.workerLeg, queues: queueClaims, audit });
  // The work queues. In RPA Control none of it is made: its paths are not registered, so the service listener answers
  // them as a path that never existed (http.mjs) without reading a body or looking a key up, the admin API refuses
  // their routes (admin.mjs), and no sweeper runs.
  const queues = !config.role.workQueues ? undefined : createWorkQueues({ config, pool, writes, log, audit, leader, service, admin, adminApi, poolRead, closers, queueOptions, clientKeys });
  if (poolRead) closers.push(() => poolRead.close());
  // The console, only with single sign-on configured; its writes go through the leader's check, as the admin API's.
  const consoleUi = consoleRoutes(admin, { pool: writes, config, log, audit, registry: machineSide?.registry, workerLeg: machineSide?.workerLeg, queues, refusals });
  if (consoleUi) closers.push(() => consoleUi.close());
  if (machineSide) machineSide.attachData();
  // A replica that stops leading closes every connection at once (close code 1012, reason not_leader): machines and
  // workers connect again and reach the replica that leads, and waiting claims are answered not_leader.
  leader.subscribe((change) => {
    if (change.leading) {
      // The key the replicas prove forwarded callers' addresses with: made by the first leader that needs it.
      forwarding.ensureKey().catch((err) => log.warn('could not make the key for passing admin requests on', { error: err }));
      return;
    }
    machineSide?.workerLeg.endAll();
    queues?.endAll();
    machineSide?.closeMachineLegs();
  });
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

  /** One step of the stop, bounded; a failure or a timeout is logged and the stop goes on. */
  async function step(fn, ms) {
    try {
      await within(Promise.resolve().then(fn), ms, 'ETIMEDOUT', 'a close step did not finish in time');
    } catch (err) {
      log.error('error while stopping', { error: err });
    }
  }

  async function doClose(graceMs) {
    health.stopping();
    // A planned stop gives the lease up first (the other replica takes over at its next try); from here on this replica
    // takes no request but /healthz and /metrics, and closing its connections is the same path as a failure.
    if (machineSide) await step(() => machineSide.registry.flush(), closeTimeoutMs);
    await step(() => leader.release(), closeTimeoutMs);
    // An upgraded socket is still a connection of its server, so nothing here waits for the servers' own close: it
    // would wait for the sockets only the onClose functions close.
    await Promise.all([service.drain(graceMs), admin.drain(graceMs)]);
    for (const fn of [...closers].reverse()) await step(fn, closeTimeoutMs);
    await Promise.all([service.closeRemaining(remainingMs), admin.closeRemaining(remainingMs)]);
    if (closePool) await step(() => Promise.all([pool.end(), healthPool === pool ? undefined : healthPool.end()]), closeTimeoutMs);
  }

  const control = {
    config,
    pool,
    healthPool,
    log,
    health,
    metrics,
    service,
    admin,
    /** The machine leg's registry; undefined in RPA Queue. */
    registry: machineSide?.registry,
    audit,
    leader,
    /** The work queues (queues.mjs createQueues); undefined in RPA Control. */
    queues,
    /** RPA Queue's read of the pools' machines (pool-read.mjs); undefined in RPA Control. */
    poolRead,
    /**
     * Starts both listeners (config.service and config.admin unless given). If one cannot listen, neither does, and the
     * error names the setting. The leader is started by its owner (start), after the listeners.
     */
    async listen(addresses = { service: config.service, admin: config.admin }) {
      const results = await Promise.allSettled([listenOne('service', addresses.service), listenOne('admin', addresses.admin)]);
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) {
        await Promise.all(Object.values(servers).map((s) => (s.listening ? new Promise((resolve) => s.close(() => resolve())) : undefined)));
        throw failure.reason;
      }
      // Delivery of the audit outbox runs while the service does (only with an audit address).
      if (deliverAudit) audit.start();
    },
    /** http://host:port (https:// for a listener with TLS) of a listener that is listening (for tests and the start log). */
    address(which) {
      const a = servers[which].address();
      const host = a.family === 'IPv6' ? `[${a.address}]` : a.address;
      const scheme = (which === 'service' ? service : admin).tls ? 'https' : 'http';
      return `${scheme}://${host}:${a.port}`;
    },
    /**
     * fn runs at close, after the listeners stopped taking connections and requests in progress finished, and before
     * the connections still open are destroyed: close the upgraded sockets (with a close frame), stop timers.
     */
    onClose(fn) {
      closers.push(fn);
    },
    /**
     * The stop, in the order the header of this file gives: /healthz fails; no new connections, requests in progress
     * finish within graceMs, then the HTTP connections left are closed; the onClose functions, last registered first,
     * each for at most closeTimeoutMs (a failure or a timeout is logged and the next one runs); the connections still
     * open get remainingMs, then are destroyed; the pools, when closePool. Calling it again returns the same promise.
     */
    close(graceMs = STOP_LIMITS.graceMs) {
      closing ??= doClose(graceMs);
      return closing;
    },
  };
  // The health token /healthz takes: not enumerable, so a log or a dump of the control does not show it.
  Object.defineProperty(control, 'healthToken', { value: healthToken, enumerable: false });
  return control;
}

/**
 * Starts the service: a pool, the schema check (refuses a schema behind this build, or ahead of it unless
 * ALLOW_NEWER_SCHEMA=1; at most startTimeoutMs), then both listeners. Resolves to the control; rejects when it cannot
 * start, without waiting for the pool to close.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {{ log?: ReturnType<typeof createLogger>, listen?: { service: { host?: string, port: number }, admin: { host?: string, port: number } },
 *   startTimeoutMs?: number, timeouts?: Partial<typeof DATABASE_TIMEOUTS> }} [options]
 */
export async function start(config, { log = createLogger(), listen, startTimeoutMs = DATABASE_TIMEOUTS.startMs, timeouts } = {}) {
  const pool = createPool(config.database, { log, timeouts });
  // /healthz's own connection: the same URL, TLS and time limits as the pool's, one connection that the service's work
  // never takes, so a pool with every connection busy does not fail the health check.
  const healthPool = createPool({ connectionString: config.database.connectionString, poolMax: 1 }, { log, timeouts });
  let leasePool;
  let healthFile;
  try {
    const schema = await within(
      verifySchema(pool, { allowAhead: config.database.allowNewerSchema, log: (m) => log.warn(m), role: config.role }),
      startTimeoutMs,
      'ETIMEDOUT',
      `the database did not answer the schema check within ${startTimeoutMs} ms`,
    );
    // The lease is kept on a connection of its own, so a pool busy with the service's queries cannot delay a renewal.
    // Connecting it again (after the connection broke) gets the time of one renewal's try, as its query does, so the
    // try after a failed renewal still comes before the fence.
    leasePool = createPool({ connectionString: config.database.connectionString, poolMax: 1 }, { log, timeouts: { ...timeouts, connectMs: LEASE.renewMs / 3 } });
    // Where the other replica reaches this one's admin listener, written with the lease once the listeners listen.
    let adminAddress = null;
    const leader = createLeader({ pool, leasePool, log, adminAddress: () => adminAddress });
    const healthToken = newHealthToken();
    const control = createControl({ config, pool, healthPool, log, closePool: true, leader, queues: { sweepMs: SWEEP.intervalMs }, healthToken });
    // The health token file, before the listeners take connections: the health command finds it as soon as /healthz
    // answers. Removed at a clean stop, after the listeners stopped (the health command fails without it).
    writeHealthTokenFile(config.healthTokenFile, healthToken, `${config.role.settingsPrefix}HEALTH_TOKEN_FILE`);
    healthFile = { path: config.healthTokenFile, token: healthToken };
    control.onClose(() => removeHealthTokenFile(config.healthTokenFile, healthToken));
    // The first of the closers to run (the last registered): the lease was given up at the start of the stop.
    control.onClose(() => leasePool.end());
    await control.listen(listen);
    adminAddress = await advertisedAdminAddress(control.admin.server.address(), pool);
    // One round at once (leading or not is then known), then on its own.
    await leader.start();
    log.info('started', {
      service: control.address('service'),
      admin: control.address('admin'),
      adminTls: control.admin.tls,
      role: config.role.name,
      publicHosts: config.publicHosts,
      trustedProxies: config.trustedProxies.length,
      ...(config.role.machines
        ? { requirePolicy: config.requirePolicy, approveNewMachines: config.approveNewMachines }
        : { controlUrl: config.poolRead?.url ?? null }),
      auditEndpoint: config.audit.endpoint?.host ?? null,
      schema: schema.current,
      leader: leader.isLeader(),
      replica: leader.holder,
      adminAddress,
    });
    return control;
  } catch (err) {
    pool.end(); // bounded, and not awaited: the caller logs and exits now
    healthPool.end();
    leasePool?.end();
    if (healthFile) removeHealthTokenFile(healthFile.path, healthFile.token);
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
export function runMain({ env = process.env, log = createLogger(), startControl = start, proc = process, stopDeadlineMs = STOP_LIMITS.deadlineMs } = {}) {
  proc.exitCode = 1;
  let state = 'starting';
  let exiting = false;
  // Exits once the log lines have left the process (a pipe can be asynchronous), or after flushMs whatever stdout does.
  // The first exit counts: a stop that finishes after a second signal's exit changes nothing.
  const exit = (code) => {
    if (exiting) return;
    exiting = true;
    const timer = setTimeout(() => proc.exit(code), STOP_LIMITS.flushMs);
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
  if (config.tls?.postQuantum === 'require') {
    log.info(
      `the service listener accepts only TLS 1.3 with a hybrid post-quantum key exchange (${config.role.settingsPrefix}TLS_POST_QUANTUM=require: ${POST_QUANTUM_GROUPS.join(', ')}) and refuses every other client`,
    );
  }
  const started = startControl(config, { log });
  started.then(
    () => {
      if (state === 'starting') state = 'running';
    },
    (err) => fail('cannot start', { error: err }),
  );
  // The stop signals are handled from before the start, so one that arrives while it starts (or just after its
  // "started" line) stops the service once it has started, instead of ending the process unannounced.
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
    started
      .then((control) => control.close())
      .then(
        () => {
          clearTimeout(deadline);
          state = 'stopped';
          proc.exitCode = 0;
          exit(0);
        },
        (err) => {
          clearTimeout(deadline);
          // A start that failed has logged it already.
          if (state !== 'failed') log.error('error while stopping', { error: err });
          exit(1);
        },
      );
  };
  for (const signal of STOP_SIGNALS) proc.on(signal, stop);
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
