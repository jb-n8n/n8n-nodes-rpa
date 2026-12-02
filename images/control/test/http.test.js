// The helpers the listeners give later legs: the client address the per-address limits count, its bucket (IPv6 by
// /64), the policy-hash presence check, and the log redaction. No database, no socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressBucket, clientAddress, policyHashPresent, proxyList } from '../src/http.mjs';
import { createLogger, redact } from '../src/log.mjs';

const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('client address: the connection address unless it is a trusted proxy', () => {
  const none = proxyList([]);
  assert.equal(clientAddress(req('203.0.113.9', { 'x-forwarded-for': '198.51.100.1' }), none), '203.0.113.9', 'no proxy trusted: the header is ignored');
  assert.equal(clientAddress(req('::ffff:203.0.113.9'), none), '203.0.113.9', 'an IPv4-mapped address counts as IPv4');

  const trusted = proxyList(['10.0.0.0/8', 'fd00::/8']);
  assert.equal(clientAddress(req('203.0.113.9', { 'x-forwarded-for': '198.51.100.1' }), trusted), '203.0.113.9', 'an untrusted peer cannot choose its address');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '198.51.100.1' }), trusted), '198.51.100.1');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '1.1.1.1, 198.51.100.1, 10.9.9.9' }), trusted), '198.51.100.1', 'the nearest address no trusted proxy wrote; what the client wrote itself is ignored');
  assert.equal(clientAddress(req('::ffff:10.1.2.3', { 'x-forwarded-for': '198.51.100.1' }), trusted), '198.51.100.1');
  assert.equal(clientAddress(req('fd00::1', { 'x-forwarded-for': '2001:db8::7' }), trusted), '2001:db8::7');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '198.51.100.1:5555' }), trusted), '198.51.100.1', 'a port after an IPv4 address');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '[2001:db8::7]:443' }), trusted), '2001:db8::7', 'a port after an IPv6 address');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': 'garbage, 198.51.100.1' }), trusted), '198.51.100.1');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '198.51.100.1, garbage' }), trusted), '10.1.2.3', 'a hop that is not an address: the proxy counts');
  assert.equal(clientAddress(req('10.1.2.3'), trusted), '10.1.2.3', 'no header: the proxy counts');
  assert.equal(clientAddress(req('10.1.2.3', { 'x-forwarded-for': '10.4.4.4, 10.5.5.5' }), trusted), '10.4.4.4', 'only trusted hops: the farthest');
  assert.equal(clientAddress(req(undefined), trusted), 'unknown', 'a socket already closed');
});

test('address bucket: IPv4 as it is, IPv6 by its /64', () => {
  assert.equal(addressBucket('203.0.113.9'), '203.0.113.9');
  assert.equal(addressBucket('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(addressBucket('2001:0DB8:0001:0002::9'), '2001:db8:1:2::/64');
  assert.equal(addressBucket('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(addressBucket('::1'), '0:0:0:0::/64');
  assert.equal(addressBucket('2001:db8:1:2::ffff:1.2.3.4'), '2001:db8:1:2::/64');
  assert.equal(addressBucket('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(addressBucket('unknown'), 'unknown');
});

test('policy hash: present only when X-RPA-Policy-Hash has a value; nothing else about it is checked', () => {
  assert.equal(policyHashPresent(req('10.0.0.1', { 'x-rpa-policy-hash': 'a'.repeat(64) })), true);
  assert.equal(policyHashPresent(req('10.0.0.1', { 'x-rpa-policy-hash': 'anything' })), true);
  assert.equal(policyHashPresent(req('10.0.0.1', { 'x-rpa-policy-hash': '   ' })), false);
  assert.equal(policyHashPresent(req('10.0.0.1', {})), false);
});

test('redact: secrets by their prefix, bearer values, URL passwords', () => {
  const ck = 'rpa_ck_' + 'Q'.repeat(43);
  assert.equal(redact(`key ${ck} end`), 'key [redacted] end');
  for (const p of ['et', 'ck', 'ak', 'cs', 'ch']) assert.equal(redact(`rpa_${p}_abcDEF012_-x`), '[redacted]');
  assert.equal(redact('Authorization: Bearer abc.def'), 'Authorization: Bearer [redacted]');
  assert.equal(redact('postgres://u:hunter2@db/x failed'), 'postgres://u:[redacted]@db/x failed');
  assert.equal(redact('nothing here'), 'nothing here');
});

test('logger: one JSON line per entry, fields redacted, no stack or error detail', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l), now: () => new Date('2026-12-02T10:00:00.000Z') });
  const err = Object.assign(new Error('duplicate key'), { code: '23505', detail: 'Key (hash)=(abc) already exists.' });
  log.error('enroll failed', { path: '/v1/enroll', error: err, token: 'rpa_et_' + 'z'.repeat(43) });
  log.info('started', { listener: 'service', port: 8080 });
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.deepEqual(first, {
    time: '2026-12-02T10:00:00.000Z',
    level: 'error',
    msg: 'enroll failed',
    path: '/v1/enroll',
    error: { code: '23505', message: 'duplicate key' },
    token: '[redacted]',
  });
  assert.ok(!lines[0].includes('abc') && !lines[0].includes('at '), 'no detail, no stack');
  assert.deepEqual(JSON.parse(lines[1]).port, 8080);
});
