// The document (docs/reference/rpa-control-protocol.md) against constants.json: its error table (HTTP status, close
// code, sender, the machine's and the worker's action), its limits table and its table of the closes a machine sends
// itself name the same codes, values and keys, so the page cannot drift from the contract the three implementations
// test. node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const doc = readFileSync(new URL('../../../docs/reference/rpa-control-protocol.md', import.meta.url), 'utf8');
const k = JSON.parse(readFileSync(new URL('../protocol/fixtures/constants.json', import.meta.url), 'utf8'));
const section = (title) => {
  const start = doc.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `the document has a section ${title}`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
};
const ACTION = { B: 'retry', P: 'pending', S: 'stop', '': null };

test('the error table has every code of constants.json once, with its status, close code, sender and actions', () => {
  const rows = [...section('Errors').matchAll(/^\| `([a-z_]+)` \|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|/gm)];
  assert.deepEqual(rows.map((r) => r[1]).sort(), Object.keys(k.errors).sort());
  for (const [, code, http, close, sender, machine, worker] of rows) {
    const e = k.errors[code];
    assert.equal(http.trim(), String(e.http ?? ''), `${code} HTTP`);
    assert.equal(close.trim(), String(e.close ?? ''), `${code} close`);
    assert.equal(sender.trim(), e.sender ?? 'none', `${code} sender`);
    assert.equal(ACTION[machine.trim()], e.machine, `${code} machine`);
    assert.equal(ACTION[worker.trim()], e.worker, `${code} worker`);
  }
});

test('the limits table names every limit of constants.json, and nothing that is not one', () => {
  const table = section('Limits');
  const named = new Set([...table.matchAll(/`(\w+)`/g)].map((m) => m[1]));
  for (const name of Object.keys(k.limits)) assert.ok(named.has(name), `${name} is in the limits table`);
  for (const name of ['queueNext', 'queueLimits', 'auditLimits']) assert.ok(named.has(name), `${name} is in the limits table`);
  const unknown = [...named].filter((n) => !Object.hasOwn(k.limits, n) && !Object.hasOwn(k, n) && !/^(?:X-RPA-Run|Retry-After|open|welcome|version)$/.test(n));
  assert.deepEqual(unknown, []);
});

/** A value of the limits table in the unit of its key: "30 s" is 30000 for a key in ms and 30 for one in seconds. */
function limitValue(text, key) {
  const m = /^(?:up to )?([0-9][0-9,]*) ?(s|bytes|KiB|MiB|characters|levels|%)?$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1].replaceAll(',', ''));
  switch (m[2]) {
    case 's': return key.endsWith('Ms') ? n * 1000 : key.endsWith('Seconds') ? n : undefined;
    case 'KiB': return n * 1024;
    case 'MiB': return n * 1024 * 1024;
    default: return n;
  }
}

test('each limits row that gives one value per key gives the value of constants.json', () => {
  const rows = [...section('Limits').matchAll(/^\| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)].slice(2);
  const checked = [];
  for (const [, label, values, names] of rows) {
    const keys = [...names.matchAll(/`(\w+)`/g)].map((m) => m[1]);
    const parts = values.split(';');
    if (!keys.every((key) => Object.hasOwn(k.limits, key)) || parts.length !== keys.length) continue;
    keys.forEach((key, i) => {
      const value = limitValue(parts[i], key);
      if (value === undefined) return;
      assert.equal(value, k.limits[key], `${label.trim()}: ${parts[i].trim()} is ${key}`);
      checked.push(key);
    });
  }
  for (const key of ['welcomeTimeoutMs', 'connectTimeoutMs', 'maxChannelAttemptsPerMinute', 'pendingRetryMs', 'retryJitterPercent', 'maxStartDelayMs',
    'maxRefusalBodyBytes', 'maxPreAuthMessageBytes', 'maxRetryAfterSeconds', 'heartbeatIntervalMs', 'minHeartbeatGapMs']) {
    assert.ok(checked.includes(key), `${key} has its value in the limits table`);
  }
});

test('the table of the closes a machine sends itself has every one of constants.json, with its code', () => {
  const rows = [...section('Machine leg').matchAll(/^\| ([0-9]{4}) \|[^|]*\| `(\w+)` \|$/gm)];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r[2], Number(r[1])])), k.machineCloses);
});

test('the document tells RPA Control to answer every request with Cache-Control: no-store', () => {
  assert.match(section('Connections RPA Control accepts'), /every request of this protocol with `Cache-Control: no-store`, refusals\s+included/);
});
