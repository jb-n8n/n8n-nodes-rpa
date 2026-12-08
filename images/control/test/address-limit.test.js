// The limits per client address (src/address-limit.mjs), without a database: the count and its window, the IPv6 /64,
// the credentials accepted lately; the service's limit on refused credentials through a listener (a refused key from
// one address reaches the limit, and from then on its requests cost no lookup; a valid key from the same address is
// still looked up and served; another address is not affected; a trusted proxy's client is the one counted, and what a
// client writes into X-Forwarded-For itself is not believed); and the service as server.mjs wires it, in both roles,
// over a stand-in database that counts its queries: client keys, enrollment tokens, console session cookies, and a
// wrong health token (which counts, and is never itself held back).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { publicKeyText, secretHash, signedText, signText } from '../protocol/messages.mjs';
import { AddressLimited, createAddressLimit, createRefusals, isAddressLimited, limitedLookup, REFUSALS } from '../src/address-limit.mjs';
import { loadConfig } from '../src/config.mjs';
import { endpointMessages, tokenGate } from '../src/endpoint-tokens.mjs';
import { createListener, httpMessages, proxyList } from '../src/http.mjs';
import { machinesRoute } from '../src/machines-route.mjs';
import { ROLES } from '../src/role.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { SIGN_IN_FAILURE_LIMIT, SIGN_IN_FAILURE_WINDOW_MS, SIGN_IN_START_LIMIT } from '../src/console/console.mjs';
import { get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

test('the numbers: 100 refusals per address in a minute, 10,000 addresses, a credential counts as accepted for 10 minutes', () => {
  assert.deepEqual({ ...REFUSALS }, { limit: 100, windowMs: 60_000, addresses: 10_000, acceptedMs: 600_000, accepted: 10_000 });
});

test('the protocol page states the limit on refused credentials with these numbers, and the console page its two sign-in routes and their limits', () => {
  const flat = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const protocol = flat('docs/reference/rpa-control-protocol.md');
  for (const s of [
    'the requests they refused for a credential that is not valid: a client key, an enrollment token, a console session cookie, or a health or metrics token',
    'A request without a credential is not counted, and neither is one whose credential is valid.',
    `After **${REFUSALS.limit}** in a minute, the address gets \`429\` \`rate_limited\` with \`Retry-After\` until that minute ends, before its credential is looked up.`,
    `A credential the replica accepted in the last ${REFUSALS.acceptedMs / 60_000} minutes is still served from that address`,
  ]) assert.ok(protocol.includes(s), s);
  assert.equal(REFUSALS.windowMs, 60_000, 'a minute');
  assert.ok(!protocol.includes('Other requests have no per-address limit'));
  const consoleDoc = flat('docs/install/rpa-control-console.md');
  assert.ok(consoleDoc.includes('The start of a sign-in (`/console/login`) and the callback (`/console/callback`) are the only two console routes that answer without a credential'));
  assert.ok(consoleDoc.includes('The state, the nonce and the PKCE verifier of the sign-in are derived from it'));
  assert.ok(consoleDoc.includes(`after ${SIGN_IN_START_LIMIT} in a minute, that address gets 429`));
  assert.ok(consoleDoc.includes(`after ${SIGN_IN_FAILURE_LIMIT} in a minute, that address gets 429`));
  assert.equal(SIGN_IN_FAILURE_WINDOW_MS, 60_000, 'a minute');
  assert.ok(!flat('images/control/README.md').includes('/console/signed-out'));
});

test('createAddressLimit: an address reaches the limit, waits the rest of its window, and starts again after it; an IPv6 /64 counts as one', () => {
  let t = 1_000_000;
  const limit = createAddressLimit({ limit: 3, windowMs: 60_000, now: () => t });
  for (let i = 0; i < 3; i++) {
    assert.equal(limit.waitFor('203.0.113.7'), 0, `under the limit (${i})`);
    limit.note('203.0.113.7');
  }
  assert.equal(limit.waitFor('203.0.113.7'), 60);
  assert.equal(limit.waitFor('::ffff:203.0.113.7'), 60, 'an IPv4-mapped address is the IPv4 address');
  assert.equal(limit.waitFor('203.0.113.8'), 0, 'another address');
  t += 59_500;
  assert.equal(limit.waitFor('203.0.113.7'), 1, 'at least a second');
  t += 500;
  assert.equal(limit.waitFor('203.0.113.7'), 0, 'the window ended');
  limit.note('203.0.113.7');
  assert.equal(limit.waitFor('203.0.113.7'), 0, 'a new window');
  for (const a of ['2001:db8:1:2::1', '2001:db8:1:2:ffff::9', '2001:db8:1:2::abcd']) limit.note(a);
  assert.equal(limit.waitFor('2001:db8:1:2::77'), 60, 'one /64');
  assert.equal(limit.waitFor('2001:db8:1:3::1'), 0, 'the next /64');
});

test('createAddressLimit: at most `addresses` are counted; past it, the oldest count is dropped', () => {
  const limit = createAddressLimit({ limit: 1, windowMs: 60_000, addresses: 2 });
  for (const a of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) limit.note(a);
  assert.equal(limit.size, 2);
  assert.equal(limit.waitFor('192.0.2.1'), 0, 'dropped');
  assert.ok(limit.waitFor('192.0.2.3') > 0);
});

test('createRefusals: only refusals count; a credential accepted lately is looked up from an address over the limit, until it is refused or its time passes', () => {
  let t = 0;
  const refusals = createRefusals({ limits: { ...REFUSALS, limit: 2, acceptedMs: 1_000 }, now: () => t });
  const good = issueSecret('clientKey').secret;
  const other = issueSecret('clientKey').secret;
  for (let i = 0; i < 50; i++) refusals.accepted(good);
  assert.equal(refusals.waitFor('192.0.2.1', other), 0, 'acceptances do not count');
  refusals.refused('192.0.2.1', issueSecret('clientKey').secret);
  refusals.refused('192.0.2.1');
  assert.ok(refusals.waitFor('192.0.2.1', other) > 0, 'over the limit');
  assert.equal(refusals.waitFor('192.0.2.1', good), 0, 'a credential accepted lately is looked up');
  t += 1_001;
  assert.ok(refusals.waitFor('192.0.2.1', good) > 0, 'its time passed');
  refusals.accepted(good);
  refusals.refused('192.0.2.1', good);
  assert.ok(refusals.waitFor('192.0.2.1', good) > 0, 'refused once (revoked): no longer accepted');
});

test('limitedLookup: over the limit it throws AddressLimited without looking up; a failed lookup counts nothing; without an address it only looks up', async () => {
  const looked = [];
  const valid = issueSecret('clientKey').secret;
  const refusals = createRefusals({ limits: { ...REFUSALS, limit: 2 } });
  const lookup = limitedLookup(refusals, async (k) => {
    looked.push(k);
    if (k === 'broken') throw new Error('the database');
    return k === valid ? { id: 'k1' } : undefined;
  });
  await assert.rejects(lookup('broken', '192.0.2.1'), /the database/);
  assert.equal(await lookup('nope-1', '192.0.2.1'), undefined);
  assert.equal(await lookup('nope-2', '192.0.2.1'), undefined);
  const err = await lookup('nope-3', '192.0.2.1').catch((e) => e);
  assert.ok(err instanceof AddressLimited && isAddressLimited(err) && err.retryAfter >= 1);
  assert.deepEqual(looked, ['broken', 'nope-1', 'nope-2'], 'the third was not looked up');
  assert.equal(await lookup('nope-4'), undefined, 'no address: looked up');
  assert.deepEqual(await lookup(valid, '192.0.2.9'), { id: 'k1' });
  // Accepted now, so looked up even from the address over the limit.
  assert.deepEqual(await lookup(valid, '192.0.2.1'), { id: 'k1' });
});

/**
 * GET /v1/machines on a service listener of its own, behind the trusted proxy 127.0.0.1, with a client key lookup that
 * counts its calls: VALID and FRESH are keys it knows.
 */
async function withMachinesRoute(fn) {
  const VALID = issueSecret('clientKey').secret;
  const FRESH = issueSecret('clientKey').secret;
  const known = new Map([VALID, FRESH].map((k) => [k, { id: secretHash(k).slice(0, 8), name: 'n8n', pools: ['finance'], queues: [], audit: false, readOnly: false }]));
  const looked = [];
  const refusals = createRefusals();
  const { log } = memoryLog();
  const service = createListener('service', { log, proxies: proxyList(['127.0.0.1']) });
  service.route('GET', '/v1/machines', machinesRoute({
    registry: { list: async () => [] },
    lookupClientKey: limitedLookup(refusals, async (k) => {
      looked.push(k);
      return known.get(k);
    }),
    log,
  }));
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const ask = (key, forwardedFor) => get(base, '/v1/machines', { headers: { authorization: `Bearer ${key}`, ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) } });
  try {
    await fn({ VALID, FRESH, looked, ask });
  } finally {
    await service.drain(0);
    await service.closeRemaining(0);
  }
}

test('refused client keys from one address reach the limit, and from then on cost no lookup (429 with Retry-After); a valid key from the same address is still served; another address is not affected', async () => {
  await withMachinesRoute(async ({ VALID, FRESH, looked, ask }) => {
    const A = '203.0.113.7';
    assert.equal((await ask(VALID, A)).status, 200, 'a valid key, accepted');
    for (let i = 0; i < REFUSALS.limit; i++) assert.equal((await ask(issueSecret('clientKey').secret, A)).status, 401, `refusal ${i + 1}`);
    const before = looked.length;
    const over = await ask(issueSecret('clientKey').secret, A);
    assert.equal(over.status, 429);
    assert.deepEqual(JSON.parse(over.body), { error: 'rate_limited', message: httpMessages(ROLES.control).address_limited });
    const retry = Number(over.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= 60, `Retry-After ${retry}`);
    assert.equal(looked.length, before, 'no lookup past the limit');
    // The valid key goes on as before: looked up and served.
    for (let i = 0; i < 5; i++) assert.equal((await ask(VALID, A)).status, 200);
    assert.equal(looked.length, before + 5);
    // A key this replica has not accepted lately waits with the rest of the address until the window ends.
    assert.equal((await ask(FRESH, A)).status, 429);
    // Another address: looked up and refused as always, or served.
    assert.equal((await ask(issueSecret('clientKey').secret, '203.0.113.8')).status, 401);
    assert.equal((await ask(FRESH, '203.0.113.8')).status, 200);
    // IPv6: the /64 of the address over the limit is another bucket; a different /64 is not affected.
    assert.equal((await ask(issueSecret('clientKey').secret, '2001:db8:7::1')).status, 401);
  });
});

test('behind a trusted proxy the client it reports is counted; an address a client writes into X-Forwarded-For itself is not believed', async () => {
  await withMachinesRoute(async ({ looked, ask }) => {
    const A = '198.51.100.20';
    for (let i = 0; i < REFUSALS.limit; i++) assert.equal((await ask(issueSecret('clientKey').secret, A)).status, 401);
    const before = looked.length;
    // The client writes another address to the left of the one the proxy adds: the proxy's (rightmost) one counts.
    assert.equal((await ask(issueSecret('clientKey').secret, `192.0.2.200, ${A}`)).status, 429);
    assert.equal(looked.length, before);
    // Through the proxy, another client.
    assert.equal((await ask(issueSecret('clientKey').secret, '198.51.100.21')).status, 401);
    // Not through the proxy (no header): the proxy's own address, which is under the limit.
    assert.equal((await ask(issueSecret('clientKey').secret)).status, 401);
  });
});

test('a wrong health token counts as a refused credential of its address, a missing one does not; /healthz itself is never held back', async () => {
  const refusals = createRefusals({ limits: { ...REFUSALS, limit: 3 } });
  const token = `rpa_ht_${'h'.repeat(43)}`;
  const gate = tokenGate({ hashes: [secretHash(token)], log: memoryLog().log, path: '/healthz', message: endpointMessages(ROLES.control).health, refusals });
  const res = () => ({ writeHead() {}, end() {}, setHeader() {} });
  const req = (authorization) => ({ rawHeaders: authorization === undefined ? [] : ['Authorization', authorization] });
  const ctx = { address: '192.0.2.50' };
  for (let i = 0; i < 10; i++) assert.equal(gate(req(undefined), res(), ctx), false);
  assert.equal(refusals.waitFor('192.0.2.50', 'x'), 0, 'no token: not counted');
  for (let i = 0; i < 3; i++) assert.equal(gate(req(`Bearer rpa_ht_${'w'.repeat(43)}`), res(), ctx), false);
  assert.ok(refusals.waitFor('192.0.2.50', 'x') > 0, 'wrong tokens: counted');
  assert.equal(gate(req(`Bearer ${token}`), res(), ctx), true, 'the right token still opens /healthz');
});

// ---- the service as server.mjs wires it

/** A stand-in database that holds nothing and counts every query: every lookup finds nothing. */
function countingDatabase() {
  const db = { queries: 0 };
  const query = async () => {
    db.queries++;
    return { rows: [], rowCount: 0 };
  };
  return Object.assign(db, { query, connect: async () => ({ query, release: () => {} }), end: async () => {} });
}

function settings(role, consoleOn = false) {
  const P = role.settingsPrefix;
  const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, '/run/secrets/oidc': 'a-client-secret-for-tests-only' };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      ...(consoleOn
        ? {
          [`${P}OIDC_ISSUER`]: 'https://idp.example.com/realm', [`${P}OIDC_CLIENT_ID`]: 'rpa-console', [`${P}OIDC_CLIENT_SECRET_FILE`]: '/run/secrets/oidc',
          [`${P}CONSOLE_URL`]: 'https://rpa-admin.example.com',
        }
        : {}),
    },
    { readFile: (path) => files[path], role },
  );
}

/** Calls `ask` REFUSALS.limit times, each refused with `status`; then once more: 429, with no database query. */
async function reachesTheLimit(db, ask, status, what) {
  for (let i = 0; i < REFUSALS.limit; i++) assert.equal((await ask()).status, status, `${what}: refusal ${i + 1}`);
  const before = db.queries;
  const over = await ask();
  assert.equal(over.status, 429, `${what}: past the limit`);
  assert.ok(Number(over.headers.get('retry-after')) >= 1, `${what}: Retry-After`);
  assert.equal(db.queries, before, `${what}: no database work past the limit`);
}

test('RPA Queue: refused client keys reach the limit on the queue routes and the review list alike, then cost no query; the console\'s session cookies have the same limit', async () => {
  const db = countingDatabase();
  const control = createControl({ config: settings(ROLES.queue, true), pool: db, log: memoryLog().log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    const service = control.address('service');
    const bearer = () => ({ authorization: `Bearer ${issueSecret('clientKey').secret}` });
    let n = 0;
    // Half on the review list, half on a claim: one count for the address.
    await reachesTheLimit(db, () => (n++ % 2 === 0
      ? get(service, '/v1/review', { headers: bearer() })
      : get(service, '/v1/queues/invoices/next', { method: 'POST', headers: { ...bearer(), 'content-type': 'application/json' }, body: '{}' })), 401, 'client keys');
    assert.equal((await get(service, '/v1/items/1/complete', { method: 'POST', headers: { ...bearer(), 'content-type': 'application/json' }, body: '{}' })).status, 429);
    // The address is over the limit for every credential that is looked up, the console's cookies included.
    const admin = control.address('admin');
    const cookie = { headers: { cookie: `__Host-rpa_console=${issueSecret('sessionCookie').secret}` } };
    const before = db.queries;
    const page = await get(admin, '/console', cookie);
    assert.equal(page.status, 429);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal(db.queries, before);
    // A request without a cookie is no refused credential: sent to sign in, as always.
    assert.equal((await get(admin, '/console')).status, 303);
  } finally {
    await control.close(0);
  }
});

test('RPA Queue with the console: refused session cookies alone reach the limit, then cost no query', async () => {
  const db = countingDatabase();
  const control = createControl({ config: settings(ROLES.queue, true), pool: db, log: memoryLog().log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    const admin = control.address('admin');
    await reachesTheLimit(db, () => get(admin, '/console/client-keys', { headers: { cookie: `__Host-rpa_console=${issueSecret('sessionCookie').secret}` } }), 303, 'session cookies');
  } finally {
    await control.close(0);
  }
});

/** A machine key and an enrollment body with `token` (the proof is never reached: the token is refused first). */
function enrollBody(token) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKeyText(publicKey);
  const fields = { audience: 'rpa.example.com:443', name: 'PC-01', publicKey: key, tokenHash: secretHash(token) };
  return JSON.stringify({ token, name: 'PC-01', publicKey: key, proof: signText(privateKey, signedText('enroll', fields)) });
}

test('RPA Control: refused enrollment tokens reach the limit, then cost no transaction; a client key from the address is then not looked up either', async () => {
  const db = countingDatabase();
  const control = createControl({ config: settings(ROLES.control), pool: db, log: memoryLog().log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    const service = control.address('service');
    const enroll = () => get(service, '/v1/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: enrollBody(issueSecret('enrollmentToken').secret) });
    await reachesTheLimit(db, enroll, 403, 'enrollment tokens');
    const before = db.queries;
    const machines = await get(service, '/v1/machines', { headers: { authorization: `Bearer ${issueSecret('clientKey').secret}` } });
    assert.equal(machines.status, 429);
    assert.equal(db.queries, before, 'the client key is not looked up either');
  } finally {
    await control.close(0);
  }
});
