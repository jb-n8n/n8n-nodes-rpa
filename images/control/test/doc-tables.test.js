// The document (docs/reference/rpa-control-protocol.md) against constants.json: its error table (HTTP status, close
// code, sender, the machine's and the worker's action) and its limits table name the same codes, values and keys, so
// the page cannot drift from the contract the three implementations test. node:test, no dependencies.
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
  const unknown = [...named].filter((n) => !Object.hasOwn(k.limits, n) && !Object.hasOwn(k, n) && !/^(?:X-RPA-Run|Retry-After|open|version)$/.test(n));
  assert.deepEqual(unknown, []);
});
