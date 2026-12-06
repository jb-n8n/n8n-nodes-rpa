// The default limits and timeouts, pinned: the tests elsewhere pass shorter ones, so without this table a default
// changed back (a 30 s connection check, a query without a time limit) would keep every test green. A change here is a
// change of the product, and of the numbers the README's "Running" section gives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIGN_IN_START_LIMIT, SIGN_IN_START_WINDOW_MS } from '../src/console/console.mjs';
import { DISCOVERY_RETRY_MS } from '../src/console/oidc.mjs';
import { ENROLL_REFUSALS } from '../src/enroll.mjs';
import { REFUSAL_LOG_MS } from '../src/endpoint-tokens.mjs';
import { HEALTH_DEFAULTS } from '../src/health.mjs';
import { connectionShares, createListener, DEFAULT_LIMITS, proxyList } from '../src/http.mjs';
import { createLogger } from '../src/log.mjs';
import { METRICS_DEFAULTS } from '../src/metrics.mjs';
import { ADD_TURNS } from '../src/queues.mjs';
import { DATABASE_TIMEOUTS, STOP_LIMITS } from '../src/server.mjs';
import { ENROLL_LIMITS, QUEUE_POOL_READ } from '../protocol/limits.mjs';

test('default limits and timeouts', () => {
  const table = [
    ['listener: request head within', DEFAULT_LIMITS.headersTimeout, 10_000],
    ['listener: whole request within', DEFAULT_LIMITS.requestTimeout, 30_000],
    ['listener: idle keep-alive closed after', DEFAULT_LIMITS.keepAliveTimeout, 5_000],
    ['listener: timeouts checked every', DEFAULT_LIMITS.connectionsCheckingInterval, 1_000],
    ['listener: request head at most (bytes)', DEFAULT_LIMITS.maxHeaderSize, 16_384],
    ['listener: header fields at most', DEFAULT_LIMITS.maxHeaders, 100],
    ['service listener: machine connections at most, of the default 8,192', connectionShares(8192).machines, 6_144],
    ['service listener: connections kept for short requests, of the default 8,192', connectionShares(8192).reserve, 64],
    ['service listener: machine connections at most, of the smallest setting 64', connectionShares(64).machines, 48],
    ['service listener: connections kept for short requests, of the smallest setting 64', connectionShares(64).reserve, 8],
    ['database: connect within', DATABASE_TIMEOUTS.connectMs, 5_000],
    ['database: one query within', DATABASE_TIMEOUTS.queryMs, 15_000],
    ['database: keep-alive probes after', DATABASE_TIMEOUTS.keepAliveDelayMs, 10_000],
    ['database: idle connection closed after', DATABASE_TIMEOUTS.idleMs, 30_000],
    ['database: schema check at start within', DATABASE_TIMEOUTS.startMs, 20_000],
    ['database: pool closed within', DATABASE_TIMEOUTS.closeMs, 5_000],
    ['health: probe within', HEALTH_DEFAULTS.timeoutMs, 2_000],
    ['health: answer reused for', HEALTH_DEFAULTS.cacheMs, 1_000],
    ['metrics: each query within', METRICS_DEFAULTS.timeoutMs, 3_000],
    ['/healthz and /metrics: one log line about refused calls at most every', REFUSAL_LOG_MS, 60_000],
    ['enrollment: refused enrollments per address at most', ENROLL_REFUSALS.limit, 20],
    ['enrollment: in a window of', ENROLL_REFUSALS.windowMs, 60_000],
    ['console: sign-ins started per address at most', SIGN_IN_START_LIMIT, 30],
    ['console: in a window of', SIGN_IN_START_WINDOW_MS, 60_000],
    ['console: a failed discovery of the provider tried again after', DISCOVERY_RETRY_MS, 5_000],
    ['metrics: database numbers reused for', METRICS_DEFAULTS.cacheMs, 5_000],
    ['stop: requests in progress get', STOP_LIMITS.graceMs, 5_000],
    ['stop: each onClose function within', STOP_LIMITS.closeStepMs, 5_000],
    ['stop: connections left get', STOP_LIMITS.remainingMs, 1_000],
    ['stop: the whole stop within', STOP_LIMITS.deadlineMs, 20_000],
    ['stop: log lines flushed within', STOP_LIMITS.flushMs, 1_000],
    ['enrollment: body read at most (bytes)', ENROLL_LIMITS.maxBodyBytes, 16_384],
    ['queues: adds read and worked at once', ADD_TURNS, 2],
    ['pool read: RPA Control asked every', QUEUE_POOL_READ.intervalMs, 3_000],
    ['pool read: asked again after a read that failed unreachable', QUEUE_POOL_READ.retryMs, 500],
    ['pool read: one request ended after', QUEUE_POOL_READ.requestTimeoutMs, 5_000],
    ['pool read: an answer used for at most', QUEUE_POOL_READ.freshMs, 15_000],
    ['pool read: an answer read at most (bytes)', QUEUE_POOL_READ.maxAnswerBytes, 65_536],
  ];
  for (const [name, actual, expected] of table) assert.equal(actual, expected, name);

  // A listener built without limits uses them (the check interval is not readable back from the server).
  const { server, shares } = createListener('service', { log: createLogger({ write: () => {} }), proxies: proxyList([]), maxConnections: 8192 });
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.requestTimeout, 30_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  assert.equal(server.maxHeadersCount, 0, 'the header count is checked by the listener, the same on every Node version');
  assert.equal(server.maxConnections, 8192);
  assert.deepEqual(shares, { machines: 6_144, reserve: 64 });
});
