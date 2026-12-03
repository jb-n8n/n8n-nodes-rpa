// The resumable data channel in RPA Control: its constants are the ones protocol/fixtures/resume/constants.json fixes,
// they agree with rpa-control/1, and the document's section on the channel names the same codes and limits. RPA
// Control relays the channel's frames without reading them, so it holds the constants and runs the offer cases (the two
// fields it adds to open and ready) and its X-RPA-Features header; the engine and the RPA Supervisor run the frame and
// window cases. node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { message, newSecret } from '../protocol/messages.mjs';
import {
  parseChannelOffer, parseFeaturesHeader, RESUME_DATA_FLAGS, RESUME_ERRORS, RESUME_FEATURE, RESUME_FIELDS, RESUME_FRAME_BYTES, RESUME_FRAME_KINDS,
  RESUME_HEADERS, RESUME_LIMITS, RESUME_QUERY, RESUME_SECRET_KIND, withChannelOffer,
} from '../protocol/resumable.mjs';
import { CONTROL_ERRORS, CONTROL_FORMATS, CONTROL_HEADERS, CONTROL_LIMITS, CONTROL_SECRET_PREFIXES } from '../protocol/limits.mjs';

const FIXTURES = new URL('../protocol/fixtures/resume/', import.meta.url);
const k = JSON.parse(readFileSync(new URL('constants.json', FIXTURES), 'utf8'));
const doc = readFileSync(new URL('../../../docs/reference/rpa-control-protocol.md', import.meta.url), 'utf8');

test('the constants are the ones resume/constants.json fixes', () => {
  assert.equal(RESUME_FEATURE, k.feature);
  assert.deepEqual(RESUME_HEADERS, k.headers);
  assert.deepEqual(RESUME_QUERY, k.query);
  assert.deepEqual(RESUME_FIELDS, k.fields);
  assert.equal(RESUME_SECRET_KIND, k.secretKind);
  assert.deepEqual(RESUME_FRAME_KINDS, k.frameKinds);
  assert.deepEqual(RESUME_FRAME_BYTES, k.frameBytes);
  assert.deepEqual(RESUME_DATA_FLAGS, k.dataFlags);
  assert.deepEqual(RESUME_LIMITS, k.limits);
  assert.deepEqual(RESUME_ERRORS, k.errors);
});

test('they agree with rpa-control/1', () => {
  assert.match(RESUME_FEATURE, new RegExp(CONTROL_FORMATS.feature));
  assert.equal(RESUME_LIMITS.maxFrameBytes, CONTROL_LIMITS.maxDataMessageBytes);
  assert.ok(Object.hasOwn(CONTROL_SECRET_PREFIXES, RESUME_SECRET_KIND));
  assert.equal(RESUME_FRAME_BYTES.resume, 5 + CONTROL_SECRET_PREFIXES.channelSecret.length + 43);
  assert.ok(!Object.values(CONTROL_HEADERS).map((h) => h.toLowerCase()).includes(RESUME_HEADERS.features.toLowerCase()));
  const closes = Object.values(CONTROL_ERRORS).map((e) => e.close);
  for (const [code, e] of Object.entries(RESUME_ERRORS)) {
    assert.match(code, new RegExp(CONTROL_FORMATS.errorCode));
    assert.ok(!Object.hasOwn(CONTROL_ERRORS, code), `${code} is not an rpa-control/1 code already`);
    if (e.close !== null) assert.ok(!closes.includes(e.close), `${code}: close code ${e.close} is not taken`);
    // A close code reads by its class where a client does not know the code (rpa-control/1, Reconnecting): 4440 as a
    // 4xx, so an older worker stops as a newer one does.
    if (e.close !== null) assert.equal(Math.floor((e.close - 4000) / 100), Math.floor(e.http / 100));
  }
  // The window is the run's lease: within the runner's lease range, and the default lease through RPA Control.
  assert.ok(RESUME_LIMITS.defaultResumeWindowMs <= RESUME_LIMITS.maxResumeWindowMs);
  // A frame of the largest file answer fits the cap with room for the requests around it.
  assert.ok(RESUME_LIMITS.maxFrameBytes < RESUME_LIMITS.maxUnackedBytesPerChannel);
  assert.ok(RESUME_LIMITS.maxUnackedBytesPerChannel < RESUME_LIMITS.engineBudgetBytes);
});

test('offer.json: channelFeatures and channelSecret of open and ready read as the shared cases say; the secret is not enumerable', () => {
  const { cases } = JSON.parse(readFileSync(new URL('offer.json', FIXTURES), 'utf8'));
  for (const c of cases) {
    if (c.expect.error) {
      assert.throws(() => parseChannelOffer(c.message, { resume: c.resume }), (e) => e.code === c.expect.error.code && e.field === c.expect.error.field, c.name);
      continue;
    }
    const offer = parseChannelOffer(c.message, { resume: c.resume });
    assert.deepEqual({ ...offer, ...(offer.channelSecret ? { channelSecret: offer.channelSecret } : {}) }, c.expect.value, c.name);
    if (offer.channelSecret) assert.doesNotMatch(JSON.stringify(offer), /rpa_ch_/, `${c.name}: the secret stays out of JSON`);
  }
});

test('withChannelOffer adds the feature, and the secret only to an open or a first ready; what it builds reads back', () => {
  const secret = newSecret('channelSecret');
  const open = JSON.parse(withChannelOffer(message.open('8ab10da91324e43d5eb22c2e78e3b918', 'a'.repeat(64)), { secret }));
  assert.deepEqual([open.channelFeatures, open.channelSecret], [[RESUME_FEATURE], secret]);
  const resumed = JSON.parse(withChannelOffer(message.ready({ machine: 'PC-01', channel: '8ab10da91324e43d5eb22c2e78e3b918' })));
  assert.deepEqual(resumed.channelFeatures, [RESUME_FEATURE]);
  assert.equal(Object.hasOwn(resumed, 'channelSecret'), false, 'the ready that answers a resume carries no secret');
  assert.throws(() => withChannelOffer(message.open('8ab10da91324e43d5eb22c2e78e3b918', 'a'.repeat(64)), { secret: newSecret('clientKey') }), { field: 'channelSecret' });
});

test('X-RPA-Features: tokens separated by commas, spaces and tabs around them; malformed or repeated is invalid_message', () => {
  const raw = (...values) => values.flatMap((v) => ['X-RPA-Features', v]);
  assert.deepEqual(parseFeaturesHeader([]), []);
  assert.deepEqual(parseFeaturesHeader(['Host', 'x']), []);
  assert.deepEqual(parseFeaturesHeader(raw('resumable-channel')), ['resumable-channel']);
  assert.deepEqual(parseFeaturesHeader(['x-rpa-features', ' \tlater-thing , resumable-channel\t']), ['later-thing', 'resumable-channel']);
  assert.deepEqual(parseFeaturesHeader(raw('  ')), [], 'blank: none');
  for (const bad of ['a,,b', 'Resumable-channel', 'resumable_channel', 'a'.repeat(33), ',a', Array.from({ length: 33 }, (_, i) => `f${i}`).join(',')]) {
    assert.throws(() => parseFeaturesHeader(raw(bad)), { code: 'invalid_message', field: 'x-rpa-features' }, bad);
  }
  assert.throws(() => parseFeaturesHeader(raw('resumable-channel', 'resumable-channel')), { code: 'invalid_message', field: 'x-rpa-features' }, 'a second header');
});

test('every resume fixture file has cases', () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json') && f !== 'constants.json').sort();
  assert.deepEqual(files, ['frames.json', 'offer.json', 'window.json']);
  for (const f of files) assert.ok(JSON.parse(readFileSync(new URL(f, FIXTURES), 'utf8')).cases.length > 0, f);
});

// ---- the document

const section = (title) => {
  const start = doc.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `the document has a section ${title}`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
};
const subsection = (text, title) => {
  const start = text.indexOf(`\n### ${title}\n`);
  assert.ok(start >= 0, `the section has a subsection ${title}`);
  const end = text.indexOf('\n### ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
};
const resume = section('Resumable data channel');

test("the section's error table has every code of resume/constants.json once, with its status, close code, frame, sender and action", () => {
  const rows = [...subsection(resume, 'Errors').matchAll(/^\| `([a-z_]+)` \|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|/gm)];
  assert.deepEqual(rows.map((r) => r[1]).sort(), Object.keys(k.errors).sort());
  const ACTION = { S: 'stop', B: 'retry' };
  for (const [, code, http, close, frame, sender, worker] of rows) {
    const e = k.errors[code];
    assert.equal(http.trim(), String(e.http ?? ''), `${code} HTTP`);
    assert.equal(close.trim(), String(e.close ?? ''), `${code} close`);
    assert.equal(frame.trim(), e.frame ? 'yes' : '', `${code} frame`);
    assert.equal(sender.trim(), e.sender, `${code} sender`);
    assert.equal(ACTION[worker.trim()], e.worker, `${code} worker`);
  }
});

/** A value of the limits table in the unit of its key, as doc-tables.test.js reads the protocol's limits table. */
function limitValue(text, key) {
  const m = /^([0-9][0-9,]*) ?(ms|s|bytes|KiB|MiB)?$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1].replaceAll(',', ''));
  switch (m[2]) {
    case 'ms': return key.endsWith('Ms') ? n : undefined;
    case 's': return key.endsWith('Ms') ? n * 1000 : undefined;
    case 'KiB': return n * 1024;
    case 'MiB': return n * 1024 * 1024;
    default: return n;
  }
}

test("every limit of resume/constants.json has its value in the section's limits table, and every row can be read", () => {
  const lines = subsection(resume, 'Limits').split('\n').filter((line) => line.startsWith('|'));
  assert.equal(lines[0], '| Limit | Value | Name in `resume/constants.json` |');
  assert.match(lines[1], /^\|(?:---\|)+$/);
  const checked = new Map();
  for (const line of lines.slice(2)) {
    const m = /^\| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/.exec(line);
    assert.ok(m, `a row of three cells: ${line}`);
    const [, label, values, names] = m;
    const keys = [...names.matchAll(/`(\w+)`/g)].map((n) => n[1]);
    assert.ok(keys.length > 0 && keys.every((key) => Object.hasOwn(k.limits, key)), `${label.trim()}: every name is a limit`);
    const parts = values.split(';');
    assert.equal(parts.length, keys.length, `${label.trim()}: one value per key`);
    keys.forEach((key, i) => {
      const value = limitValue(parts[i], key);
      assert.equal(value, k.limits[key], `${label.trim()}: ${parts[i].trim()} is ${key}`);
      assert.ok(!checked.has(key), `${key} has one row`);
      checked.set(key, value);
    });
  }
  assert.deepEqual([...checked.keys()].sort(), Object.keys(k.limits).sort());
});

test("the section's frame table names every kind with its number and size", () => {
  const rows = [...subsection(resume, 'Frames').matchAll(/^\| `([a-z]+)` \| ([0-9]+) \| ([^|]+) \|/gm)];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r[1], Number(r[2])])), k.frameKinds);
  for (const [, kind, , size] of rows) {
    if (Object.hasOwn(k.frameBytes, kind)) assert.match(size, new RegExp(`\\b${k.frameBytes[kind]}\\b`), `${kind} size`);
  }
});

test('the section names the feature token, the header, the fields and the query parameter', () => {
  for (const name of [k.feature, k.headers.features, k.fields.channelFeatures, k.fields.channelSecret]) {
    assert.ok(resume.includes(`\`${name}\``), name);
  }
  assert.ok(resume.includes(`GET /v1/connect?${k.query.resume}=<channel id>`));
});

test("the window is the runner's hold on the run, never a time counted from the drop", () => {
  // The runner's lease counts from the last message of the run it answered, and nothing reaches it while the channel
  // is down: a window counted from the drop would outlive the run.
  const prose = resume.replace(/\s+/g, ' ');
  const sentences = prose.split(/(?<=[.:;])\s/);
  const fromDrop = sentences.filter((s) => /\bcount/i.test(s) && /\bdrop\b/i.test(s) && /\bfrom\b/i.test(s) && !/\bnot\b/i.test(s));
  assert.deepEqual(fromDrop, [], 'a sentence counts the window from the drop');
  assert.match(prose, /counted on its monotonic clock from the last message of the run it handed to the runner or received from it/);
  assert.match(prose, /The machine decides\./);
  assert.match(prose, /renew the lease only then: they do not hold the lease while the channel is down/);
  // The race that remains, as the runner answers it.
  assert.match(prose, /JSON-RPC error -32008 `no_run`/);
  const rows = subsection(resume, 'What happens at each drop').split('\n').filter((l) => l.startsWith('| Just as the runner'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /`no_run`/);
});
