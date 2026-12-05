// The document (docs/reference/rpa-control-protocol.md) against constants.json: its error table (HTTP status, close
// code, sender, the machine's and the worker's action), its limits table and its table of the closes a machine sends
// itself name the same codes, values and keys, so the page cannot drift from the contract the three implementations
// test; and the enrollment body limit and the service listener's shares, RPA Control's own, which are not in
// constants.json. node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ENROLL_LIMITS } from '../protocol/limits.mjs';
import { connectionShares } from '../src/http.mjs';

const doc = readFileSync(new URL('../../../docs/reference/rpa-control-protocol.md', import.meta.url), 'utf8');
const k = JSON.parse(readFileSync(new URL('../protocol/fixtures/constants.json', import.meta.url), 'utf8'));
const section = (title) => {
  const start = doc.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `the document has a section ${title}`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
};
const ACTION = { B: 'retry', P: 'pending', L: 'parked', S: 'stop', '': null };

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
  for (const name of WHOLE_SECTIONS) assert.ok(named.has(name), `${name} is in the limits table`);
  const unknown = [...named].filter((n) => !Object.hasOwn(k.limits, n) && !Object.hasOwn(k, n) && !/^(?:X-RPA-Run|Retry-After|open|welcome|version)$/.test(n));
  assert.deepEqual(unknown, []);
});

/**
 * A value of the limits table in the unit of its key: "30 s" is 30000 for a key in ms and 30 for one in seconds;
 * undefined when the text is not a number in a unit the key can have.
 */
function limitValue(text, key) {
  const m = /^(?:up to )?([0-9][0-9,]*) ?(ms|s|bytes|bits|KiB|MiB|characters|levels|hours|%)?$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1].replaceAll(',', ''));
  switch (m[2]) {
    case 'ms': return key.endsWith('Ms') ? n : undefined;
    case 's': return key.endsWith('Ms') ? n * 1000 : key.endsWith('Seconds') ? n : undefined;
    case 'hours': return key.endsWith('Hours') ? n : undefined;
    case 'bits': return key.endsWith('Bits') ? n : undefined;
    case 'KiB': return n * 1024;
    case 'MiB': return n * 1024 * 1024;
    default: return n;
  }
}

/** The sections of constants.json besides limits that the limits table names as a whole (their values are in their own rows). */
const WHOLE_SECTIONS = ['queueNext', 'queueLimits', 'auditLimits'];

test('every limit of constants.json has its value in the limits table, and every row of it can be read', () => {
  const table = section('Limits');
  const lines = table.split('\n').filter((line) => line.startsWith('|'));
  assert.equal(lines[0], '| Limit | Value | Name in `constants.json` |', 'the header row, found by its text');
  assert.match(lines[1], /^\|(?:---\|)+$/, 'the separator row');
  const checked = new Map();
  for (const line of lines.slice(2)) {
    const m = /^\| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/.exec(line);
    assert.ok(m, `a row of three cells: ${line}`);
    const [, label, values, names] = m;
    const keys = [...names.matchAll(/`(\w+)`/g)].map((n) => n[1]);
    if (keys.length === 1 && WHOLE_SECTIONS.includes(keys[0])) continue;
    assert.ok(keys.length > 0 && keys.every((key) => Object.hasOwn(k.limits, key)), `${label.trim()}: every name is a limit`);
    const parts = values.split(';');
    assert.equal(parts.length, keys.length, `${label.trim()}: one value per key`);
    keys.forEach((key, i) => {
      const value = limitValue(parts[i], key);
      assert.notEqual(value, undefined, `${label.trim()}: "${parts[i].trim()}" can be read as ${key}`);
      assert.equal(value, k.limits[key], `${label.trim()}: ${parts[i].trim()} is ${key}`);
      assert.ok(!checked.has(key), `${key} has one row`);
      checked.set(key, value);
    });
  }
  assert.deepEqual([...checked.keys()].sort(), Object.keys(k.limits).sort(), 'every limit is held to its value');
});

test('the limits section gives the enrollment body limit of limits.mjs, which constants.json does not hold', () => {
  const m = /RPA Control reads at most ([0-9,]+) KiB of an enrollment request's body/.exec(section('Limits'));
  assert.ok(m, 'the sentence is in the limits section');
  assert.equal(Number(m[1].replaceAll(',', '')) * 1024, ENROLL_LIMITS.maxBodyBytes);
  assert.ok(!Object.hasOwn(k.limits, 'maxEnrollBodyBytes') && !Object.hasOwn(k, 'enrollLimits'), 'no peer copy holds it');
});

test('the connections section gives the machine share and the connections kept for short requests of http.mjs, at the default', () => {
  const text = section('Connections RPA Control accepts');
  const shares = connectionShares(8192);
  assert.match(text, /connections \(8,192 by default\)/);
  const machines = /Machine legs hold at most three quarters of those connections \(\*\*([0-9,]+)\*\* by\s+default\)/.exec(text);
  assert.ok(machines, 'the machine share is in the section');
  assert.equal(Number(machines[1].replaceAll(',', '')), shares.machines);
  const kept = /The last connections, \*\*([0-9,]+)\*\* \(an eighth\s+of the setting when that is less\), are kept for short requests/.exec(text);
  assert.ok(kept, 'the connections kept for short requests are in the section');
  assert.equal(Number(kept[1].replaceAll(',', '')), shares.reserve);
});

test('the table of the closes a machine sends itself has every one of constants.json, with its code', () => {
  const rows = [...section('Machine leg').matchAll(/^\| ([0-9]{4}) \|[^|]*\| `(\w+)` \|$/gm)];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r[2], Number(r[1])])), k.machineCloses);
});

test('the wording: RPA Control is told to answer every request with Cache-Control: no-store', () => {
  assert.match(section('Connections RPA Control accepts'), /every request of this protocol with `Cache-Control: no-store`, refusals\s+included/);
});
