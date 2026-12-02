// The helpers the listeners give later legs: the client address the per-address limits count, its bucket (IPv6 by
// /64), the trusted-proxy list, the policy-hash presence check and the upgrade refusal. No database, no listener.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { addressBucket, clientAddress, policyHashPresent, proxyList, refuseUpgrade } from '../src/http.mjs';

const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('client address: the connection address unless it is a trusted proxy', () => {
  const none = proxyList([]);
  assert.equal(clientAddress(req('203.0.113.9', { 'x-forwarded-for': '198.51.100.1' }), none), '203.0.113.9', 'no proxy trusted: the header is ignored');
  assert.equal(clientAddress(req('::ffff:203.0.113.9'), none), '203.0.113.9', 'an IPv4-mapped address counts as IPv4');

  const trusted = proxyList(['10.0.0.0/8', 'fd00::/16']);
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

test('the trusted-proxy list matches the listed addresses and ranges and nothing else', () => {
  const list = proxyList(['10.0.0.0/8', '192.168.1.10', 'fd00::/16', '2001:db8::1']);
  const check = (ip) => list.check(ip, ip.includes(':') ? 'ipv6' : 'ipv4');
  for (const inside of ['10.0.0.1', '10.255.255.255', '192.168.1.10', 'fd00::1', 'fd00:ffff::9', '2001:db8::1']) assert.equal(check(inside), true, inside);
  for (const outside of ['11.0.0.1', '9.255.255.255', '192.168.1.11', '8.8.8.8', '198.51.100.7', 'fd01::1', '2001:db8::2', '::1', '::ffff:8.8.8.8']) {
    assert.equal(check(outside), false, outside);
  }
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

test('refuseUpgrade: the error shape with Retry-After; a header name or value with CR, LF or NUL is refused', async () => {
  const socket = new PassThrough();
  let written = '';
  socket.on('data', (d) => (written += d));
  refuseUpgrade(socket, 429, 'rate_limited', 'Too many requests.', { 'Retry-After': '1' });
  await new Promise((r) => setImmediate(r));
  assert.match(written, /^HTTP\/1\.1 429 Too Many Requests\r\n/);
  assert.match(written, /\r\nRetry-After: 1\r\n/);
  assert.match(written, /\r\nConnection: close\r\n\r\n\{"error":"rate_limited","message":"Too many requests\."\}$/);
  for (const headers of [{ 'X-A': 'a\r\nSet-Cookie: x' }, { 'X-A': 'a\nb' }, { 'X-A': 'a\u0000b' }, { 'X-A\r\nB': 'v' }, { 'X A': 'v' }]) {
    assert.throws(() => refuseUpgrade(new PassThrough(), 503, 'not_leader', '', headers), TypeError);
  }
  assert.throws(() => refuseUpgrade(new PassThrough(), 200, 'x'), /4xx or 5xx/);
});
