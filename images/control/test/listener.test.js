// The two listeners: which paths each serves, refusals, handler errors, request limits, the connection cap and what
// a request writes to the log. A stand-in pool; no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { UPGRADED_KEEPALIVE_MS } from '../src/http.mjs';
import { createControl } from '../src/server.mjs';
import { fakePool, get, getHealth, getMetrics, healthLine, LOOPBACK, memoryLog, METRICS_LINE, raw, testConfig, upgradeRequest } from './service-helpers.js';

/** Short limits, so the timeout tests take well under a second each. */
const SHORT = { headersTimeout: 300, requestTimeout: 600, keepAliveTimeout: 200, connectionsCheckingInterval: 50 };

async function withControl(fn, { pool = fakePool(), config = testConfig(), limits } = {}) {
  const memory = memoryLog();
  const control = createControl({ config, pool, log: memory.log, health: { cacheMs: 0, timeoutMs: 1000 }, limits });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, ...memory, service: control.address('service'), admin: control.address('admin') });
  } finally {
    await control.close(100);
  }
}

test('admin routes are 404 on the service listener, and service routes 404 on the admin listener', async () => {
  await withControl(async ({ control, service, admin }) => {
    control.admin.route('GET', '/v1/admin/sample', (req, res, ctx) => ctx.json(200, { ok: true }));
    control.service.route('POST', '/v1/queues/q/items', (req, res, ctx) => ctx.json(200, { ok: true }));

    assert.equal((await get(admin, '/v1/admin/sample')).status, 200);
    assert.equal((await getMetrics(admin)).status, 200);
    assert.equal((await get(service, '/v1/queues/q/items', { method: 'POST', body: '{}' })).status, 200);

    for (const path of ['/v1/admin/sample', '/v1/admin/machines', '/metrics', '/v1/admin/', '/console']) {
      const r = await get(service, path);
      assert.equal(r.status, 404, `${path} on the service listener`);
      assert.deepEqual(JSON.parse(r.body), { error: 'not_found', message: 'There is nothing at this path on this listener.' });
    }
    for (const path of ['/v1/enroll', '/v1/connect', '/v1/queues/q/items', '/v1/audit']) {
      assert.equal((await get(admin, path, { method: 'POST', body: '{}' })).status, 404, `${path} on the admin listener`);
    }
    assert.match((await raw(service, upgradeRequest('/v1/machine'), { waitMs: 300 })).data, /^HTTP\/1\.1 101 /);
    assert.match((await raw(admin, upgradeRequest('/v1/machine'))).data, /^HTTP\/1\.1 404 [^]*"error":"not_found"/);
  });
});

test('a route cannot be put on the other listener: registering one throws', () => {
  const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
  const handler = () => {};
  assert.throws(() => control.service.route('GET', '/v1/admin/machines', handler), /admin listener/);
  assert.throws(() => control.service.route('GET', '/metrics', handler), /admin listener/);
  assert.throws(() => control.service.route('GET', '/console', handler), /admin listener/);
  assert.throws(() => control.admin.route('POST', '/v1/enroll', handler), /service listener/);
  assert.throws(() => control.admin.route('GET', { prefix: '/v1/data/' }, handler), /service listener/);
  assert.throws(() => control.admin.upgrade('/v1/machine', handler), /service listener/);
  assert.throws(() => control.service.route('GET', '/healthz', handler), /already/);
  assert.throws(() => control.service.route('GET', '/v1/connect/../admin', handler), /path/);
});

test('unknown paths and methods: 404 or 405 in the error shape, nothing echoed, paths matched as written', async () => {
  await withControl(async ({ service, admin }) => {
    const r = await get(service, '/v1/nothing?key=rpa_ck_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz');
    assert.equal(r.status, 404);
    assert.ok(!r.body.includes('rpa_ck_'), 'the query is not echoed');
    const m = await get(admin, '/metrics', { method: 'POST', body: 'x' });
    assert.equal(m.status, 405);
    assert.equal(m.headers.get('allow'), 'GET, HEAD');
    assert.equal(JSON.parse(m.body).error, 'method_not_allowed');
    assert.equal((await get(admin, '/%6Detrics')).status, 404);
    assert.match((await raw(admin, 'GET http://rpa.example.com/metrics HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n')).data, /^HTTP\/1\.1 404 /);
  });
});

test('a 404 or 405 closes the connection without reading the body it declared', async () => {
  await withControl(async ({ service, admin }) => {
    for (const [base, head] of [
      [service, 'POST /v1/nothing HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000\r\n\r\n'],
      [admin, 'POST /metrics HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000\r\n\r\n'],
    ]) {
      const r = await raw(base, head, { waitMs: 3000 });
      assert.match(r.data, /^HTTP\/1\.1 40[45] /);
      assert.match(r.data, /\r\nConnection: close\r\n/i);
      assert.equal(r.closedBy, 'server', 'closed, not waiting for a gigabyte');
      assert.ok(r.ms < 1000, `closed after ${r.ms} ms`);
    }
  });
});

test('upgrades: an unknown path is 404, a method other than GET is 405, both closed', async () => {
  await withControl(async ({ control, service }) => {
    const unknown = await raw(service, upgradeRequest('/v1/elsewhere'));
    assert.match(unknown.data, /^HTTP\/1\.1 404 /);
    assert.equal(unknown.closedBy, 'server');
    const post = await raw(service, upgradeRequest('/v1/machine', '', 'POST'));
    assert.match(post.data, /^HTTP\/1\.1 405 [^]*\r\nAllow: GET\r\n[^]*"error":"method_not_allowed"/);
    assert.equal(post.closedBy, 'server');
  });
});

test('every upgraded connection has TCP keep-alive on, so a peer that vanished without a word is noticed', async () => {
  await withControl(async ({ control, service }) => {
    const calls = [];
    control.service.server.prependListener('connection', (socket) => {
      const set = socket.setKeepAlive.bind(socket);
      socket.setKeepAlive = (...args) => {
        calls.push(args);
        return set(...args);
      };
    });
    for (const path of ['/v1/machine', '/v1/connect?pool=finance', `/v1/data/${'0'.repeat(32)}`]) {
      calls.length = 0;
      await raw(service, upgradeRequest(path), { waitMs: 300 });
      assert.deepEqual(calls, [[true, UPGRADED_KEEPALIVE_MS]], path);
    }
  });
});

test('a handler that throws or rejects: 500 internal_error, no detail in the answer or the log', async () => {
  await withControl(async ({ control, service, text, waitFor }) => {
    control.service.route('POST', '/v1/queues/q/items', () => {
      throw Object.assign(new Error('secret detail rpa_et_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), { detail: 'row values' });
    });
    control.service.route('POST', '/v1/machines/test', async () => {
      throw new Error('another secret detail');
    });
    for (const path of ['/v1/queues/q/items', '/v1/machines/test']) {
      const r = await get(service, path, { method: 'POST', body: '{}' });
      assert.equal(r.status, 500);
      assert.deepEqual(JSON.parse(r.body), { error: 'internal_error', message: 'RPA Control could not answer this request.' });
      assert.ok(!r.body.includes('secret'));
    }
    await waitFor((lines) => lines.filter((l) => l.includes('"request failed"')).length === 2);
    assert.ok(!text().includes('rpa_et_A') && !text().includes('row values'), 'the token is redacted and the detail is not logged');
  });
});

test('logs: successful /healthz and /metrics write nothing; other requests write method, path, status, never a query, a header or a secret', async () => {
  const secret = 'rpa_ck_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const run = Buffer.from(JSON.stringify({ bot: 'payroll' })).toString('base64');
  await withControl(async ({ control, service, admin, lines, text, waitFor }) => {
    await getHealth(control, 'service');
    await getHealth(control, 'admin');
    await getMetrics(admin);
    await get(service, `/v1/nope/${secret}?account=acme-7&sig=zz9`, { headers: { authorization: `Bearer ${secret}`, 'x-rpa-run': run } });
    await waitFor((l) => l.length >= 1);
    assert.equal(lines.length, 1, `only the 404 is logged:\n${text()}`);
    assert.deepEqual(
      (({ msg, listener, method, path, status }) => ({ msg, listener, method, path, status }))(JSON.parse(lines[0])),
      { msg: 'request', listener: 'service', method: 'GET', path: '/v1/nope/[redacted]', status: 404 },
      'the path without its query',
    );
    assert.ok(!lines[0].includes('acme-7') && !lines[0].includes('zz9') && !lines[0].includes('?'), 'no query');
    assert.ok(!lines[0].includes(run) && !lines[0].includes('payroll') && !/bearer/i.test(lines[0]), 'no header value');

    await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${secret}\r\nBad Header\r\n\r\n`);
    await raw(service, upgradeRequest('/v1/elsewhere?account=acme-7', `Authorization: Bearer ${secret}\r\nX-RPA-Run: ${run}\r\n`));
    await waitFor((l) => l.length >= 3);
    const all = text();
    for (const line of lines) JSON.parse(line);
    assert.match(all, /"msg":"bad request","listener":"service","status":400,"code":"HPE_[A-Z_]+"/);
    assert.match(all, /"msg":"upgrade refused","listener":"service","path":"\/v1\/elsewhere","status":404/);
    assert.ok(!all.includes(secret) && !/bearer/i.test(all), 'no secret, no Authorization');
    assert.ok(!all.includes('acme-7'), 'no query');
    assert.ok(!all.includes('payroll') && !all.includes(run), 'no run metadata, decoded or not');
    assert.ok(!all.includes('Bad Header'), 'no raw bytes of a malformed request');
  });
});

test('every answer of both listeners carries Cache-Control: no-store, refusals and handlers\' own answers included', async () => {
  const mode = { state: 'ok' };
  await withControl(
    async ({ control, service, admin }) => {
      control.service.route('POST', '/v1/queues/q/items', () => {
        throw new Error('fails');
      });
      control.service.route('GET', '/v1/audit', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('its own head');
      });
      control.admin.route('GET', '/v1/admin/fails', () => {
        throw new Error('fails');
      });
      const close = 'Host: x\r\nConnection: close\r\n';
      const fields = Array.from({ length: 100 }, (_, i) => `X-F${i}: v\r\n`).join('');
      const health = healthLine(control);
      const cases = [
        [service, 200, `GET /healthz HTTP/1.1\r\n${close}${health}\r\n`],
        [service, 401, `GET /healthz HTTP/1.1\r\n${close}\r\n`],
        [service, 200, `GET /v1/audit HTTP/1.1\r\n${close}\r\n`],
        [service, 404, `GET /v1/nothing HTTP/1.1\r\n${close}\r\n`],
        [service, 405, `POST /healthz HTTP/1.1\r\n${close}Content-Length: 0\r\n\r\n`],
        [service, 431, `GET /healthz HTTP/1.1\r\n${close}${fields}\r\n`],
        [service, 431, `GET /healthz HTTP/1.1\r\n${close}X-Big: ${'a'.repeat(17 * 1024)}\r\n\r\n`],
        [service, 400, `GET /healthz HTTP/1.1\r\n${close}Bad Header\r\n\r\n`],
        [service, 500, `POST /v1/queues/q/items HTTP/1.1\r\n${close}Content-Length: 0\r\n\r\n`],
        [service, 404, upgradeRequest('/v1/elsewhere')],
        [service, 405, upgradeRequest('/v1/machine', '', 'POST')],
        [service, 431, upgradeRequest('/v1/machine', fields)],
        [admin, 200, `GET /healthz HTTP/1.1\r\n${close}${health}\r\n`],
        [admin, 401, `GET /healthz HTTP/1.1\r\n${close}\r\n`],
        [admin, 200, `GET /metrics HTTP/1.1\r\n${close}${METRICS_LINE}\r\n`],
        [admin, 401, `GET /metrics HTTP/1.1\r\n${close}\r\n`],
        [admin, 404, `GET /v1/nothing HTTP/1.1\r\n${close}\r\n`],
        [admin, 405, `DELETE /metrics HTTP/1.1\r\n${close}\r\n`],
        [admin, 400, `GET /healthz HTTP/1.1\r\n${close}Bad Header\r\n\r\n`],
        [admin, 500, `GET /v1/admin/fails HTTP/1.1\r\n${close}\r\n`],
      ];
      const check = async ([base, status, request]) => {
        const name = `${base === service ? 'service' : 'admin'} ${status} ${request.slice(0, request.indexOf(' HTTP/'))}`;
        const r = await raw(base, request, { waitMs: 3000 });
        assert.match(r.data, new RegExp(`^HTTP/1\\.1 ${status} `), name);
        assert.match(r.data.slice(0, r.data.indexOf('\r\n\r\n')), /\r\nCache-Control: no-store(\r\n|$)/i, name);
      };
      for (const c of cases) await check(c);
      mode.state = 'fail';
      await check([service, 503, `GET /healthz HTTP/1.1\r\n${close}${health}\r\n`]);
      await check([admin, 503, `GET /healthz HTTP/1.1\r\n${close}${health}\r\n`]);
      await check([service, 401, `GET /healthz HTTP/1.1\r\n${close}\r\n`]);
    },
    { pool: fakePool(mode) },
  );
});

test('limits: a head over 16 KiB or with more than 100 fields is 431 and closed', async () => {
  await withControl(async ({ control, service }) => {
    const big = await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(17 * 1024)}\r\n\r\n`);
    assert.match(big.data, /^HTTP\/1\.1 431 /);
    assert.equal(big.closedBy, 'server');
    const fields = (n) => Array.from({ length: n }, (_, i) => `X-F${i}: v\r\n`).join('');
    const many = await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\n${fields(100)}\r\n`);
    assert.match(many.data, /^HTTP\/1\.1 431 [^]*"error":"too_large"/, '101 fields');
    assert.equal(many.closedBy, 'server');
    const manyUpgrade = await raw(service, upgradeRequest('/v1/machine', fields(100)));
    assert.match(manyUpgrade.data, /^HTTP\/1\.1 431 /, 'an upgrade with 106 fields');
    const atLimit = await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${healthLine(control)}${fields(97)}\r\n`);
    assert.match(atLimit.data, /^HTTP\/1\.1 200 /, '100 fields pass');
  });
});

test('limits: a slow head, a slow body and an idle keep-alive connection are cut on time', { timeout: 15_000 }, async () => {
  await withControl(
    async ({ control, service }) => {
      control.service.route('POST', '/v1/queues/q/items', (req, res, ctx) => {
        req.resume();
        req.on('end', () => ctx.json(200, { ok: true }));
      });
      const slack = SHORT.connectionsCheckingInterval + 400;
      const idle = await raw(service, [], { waitMs: 5000 });
      assert.equal(idle.closedBy, 'server');
      assert.ok(idle.ms <= SHORT.headersTimeout + slack, `nothing sent: cut after ${idle.ms} ms`);
      const slowHead = await raw(service, [[0, 'GET /healthz HTTP/1.1\r\n'], [100, 'Host: x\r\n'], [200, 'X-A: 1\r\n']], { waitMs: 5000 });
      assert.match(slowHead.data, /^HTTP\/1\.1 408 /);
      assert.ok(slowHead.ms <= SHORT.headersTimeout + slack, `slow head: cut after ${slowHead.ms} ms`);
      const slowBody = await raw(service, [[0, 'POST /v1/queues/q/items HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n'], [100, 'abc'], [300, 'def']], { waitMs: 5000 });
      assert.equal(slowBody.closedBy, 'server');
      assert.ok(!/HTTP\/1\.1 200/.test(slowBody.data), 'the request never completed');
      assert.ok(slowBody.ms <= SHORT.requestTimeout + slack, `slow body: cut after ${slowBody.ms} ms`);
      const keepAlive = await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\n${healthLine(control)}\r\n`, { waitMs: 5000 });
      assert.match(keepAlive.data, /^HTTP\/1\.1 200 /);
      // Node 24 and later add a buffer of 1 s to keepAliveTimeout (keepAliveTimeoutBuffer); Node 22 does not.
      assert.ok(keepAlive.ms <= SHORT.keepAliveTimeout + 1000 + slack, `idle keep-alive: closed after ${keepAlive.ms} ms`);
    },
    { limits: SHORT },
  );
});

test('the service listener holds at most RPA_CONTROL_SERVICE_MAX_CONNECTIONS; the admin listener still answers', { timeout: 15_000 }, async () => {
  await withControl(
    async ({ control, service, admin }) => {
      const { hostname, port } = new URL(service);
      const held = [];
      for (let i = 0; i < 64; i++) {
        held.push(await new Promise((resolve, reject) => {
          const s = connect(Number(port), hostname, () => resolve(s));
          s.on('error', reject);
        }));
      }
      const over = await raw(service, 'GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n', { waitMs: 3000 });
      assert.equal(over.closedBy, 'server');
      assert.equal(over.data, '', 'the 65th connection is closed without an answer');
      assert.equal((await getHealth(control, 'admin')).status, 200);
      for (const s of held) s.destroy();
    },
    { config: testConfig({ RPA_CONTROL_SERVICE_MAX_CONNECTIONS: '64' }) },
  );
});
