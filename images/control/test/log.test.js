// The log: JSON lines, redaction of the secrets this service makes, errors as code and message only, bounded size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact } from '../src/log.mjs';

function capture() {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l), now: () => new Date('2026-12-02T10:00:00.000Z') });
  return { log, lines, last: () => JSON.parse(lines.at(-1)) };
}

test('redact: secrets by their prefix, bearer values, URL passwords', () => {
  const ck = 'rpa_ck_' + 'Q'.repeat(43);
  assert.equal(redact(`key ${ck} end`), 'key [redacted] end');
  for (const p of ['et', 'ck', 'ak', 'cs', 'ch', 'mt', 'ht']) assert.equal(redact(`rpa_${p}_abcDEF012_-x`), '[redacted]');
  assert.equal(redact('Authorization: Bearer abc.def'), 'Authorization: Bearer [redacted]');
  assert.equal(redact('postgres://u:hunter2@db/x failed'), 'postgres://u:[redacted]@db/x failed');
  assert.equal(redact('nothing here'), 'nothing here');
});

test('one JSON line per entry; an error is its code and message only, redacted, never its detail or stack', () => {
  const { log, lines } = capture();
  const err = Object.assign(new Error('duplicate key'), { code: '23505', detail: 'Key (hash)=(abc) already exists.' });
  log.error('enroll failed', { path: '/v1/enroll', error: err, token: 'rpa_et_' + 'z'.repeat(43) });
  log.info('started', { listener: 'service', port: 8080 });
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), {
    time: '2026-12-02T10:00:00.000Z',
    level: 'error',
    msg: 'enroll failed',
    path: '/v1/enroll',
    error: { code: '23505', message: 'duplicate key' },
    token: '[redacted]',
  });
  assert.ok(!lines[0].includes('abc') && !lines[0].includes('at '), 'no detail, no stack');
  assert.equal(JSON.parse(lines[1]).port, 8080);
});

test('the time, level and msg fields cannot be overridden, and keys are redacted too', () => {
  const { log, last } = capture();
  log.warn('real message', { time: 'forged', level: 'info', msg: 'forged', ['rpa_ck_' + 'K'.repeat(43)]: 'value' });
  assert.deepEqual(last(), { time: '2026-12-02T10:00:00.000Z', level: 'warn', msg: 'real message', '[redacted]': 'value' });
});

test('size: strings cut at 2048 characters, arrays at 32 items, objects at depth 4; bigint as text', () => {
  const { log, last } = capture();
  log.info('sizes', {
    long: 'x'.repeat(5000),
    list: Array.from({ length: 100 }, (_, i) => i),
    deep: { a: { b: { c: { d: { e: 'too deep' } } } } },
    big: 12345678901234567890n,
    fn: () => 1,
  });
  const e = last();
  assert.equal(e.long, `${'x'.repeat(2048)}...`);
  assert.equal(e.list.length, 32);
  assert.deepEqual(e.deep, { a: { b: { c: { d: '[nested]' } } } });
  assert.equal(e.big, '12345678901234567890');
  assert.ok(!('fn' in e), 'a function is left out');
});

test('flush: calls back once the lines written so far are out', async () => {
  const { log } = capture();
  await new Promise((resolve) => log.flush(resolve));
});
