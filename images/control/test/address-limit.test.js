// The count per client address of the console's sign-in (src/address-limit.mjs), without a database: the count and its
// window, the IPv6 /64, the most addresses counted, a count taken back; and the console page's statement of the two
// sign-in routes and their limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAddressLimit } from '../src/address-limit.mjs';
import { SIGN_IN_FAILURE_LIMIT, SIGN_IN_FAILURE_WINDOW_MS, SIGN_IN_START_LIMIT } from '../src/console/console.mjs';

test('the console page states its two sign-in routes, what protects them, their limits, and the trusted proxies they need behind a load balancer', () => {
  const flat = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const consoleDoc = flat('docs/install/rpa-control-console.md');
  assert.ok(consoleDoc.includes('The start of a sign-in (`/console/login`) and the callback (`/console/callback`) are the only two console routes that answer without a credential'));
  assert.ok(consoleDoc.includes('The state, the nonce and the PKCE verifier of the sign-in are derived from it'));
  assert.ok(consoleDoc.includes(`after ${SIGN_IN_START_LIMIT} in a minute that did not end in a sign-in, that address gets 429`));
  assert.ok(consoleDoc.includes(`after ${SIGN_IN_FAILURE_LIMIT} in a minute, that address gets 429`));
  assert.ok(consoleDoc.includes('Behind a load balancer or proxy, set `RPA_CONTROL_TRUSTED_PROXIES` to its addresses'));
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

test('createAddressLimit: forgive takes one count back within its window, never below 0, and does nothing after it', () => {
  let t = 0;
  const limit = createAddressLimit({ limit: 2, windowMs: 60_000, now: () => t });
  limit.forgive('192.0.2.1');
  assert.equal(limit.size, 0, 'nothing counted, nothing made');
  limit.note('192.0.2.1');
  limit.note('192.0.2.1');
  assert.ok(limit.waitFor('192.0.2.1') > 0);
  limit.forgive('192.0.2.1');
  assert.equal(limit.waitFor('192.0.2.1'), 0, 'one taken back: under the limit');
  limit.forgive('192.0.2.1');
  limit.forgive('192.0.2.1');
  limit.note('192.0.2.1');
  limit.note('192.0.2.1');
  assert.ok(limit.waitFor('192.0.2.1') > 0, 'the count did not go below 0');
  t += 60_000;
  limit.forgive('192.0.2.1');
  limit.note('192.0.2.1');
  assert.equal(limit.waitFor('192.0.2.1'), 0, 'a new window starts at 1');
});
