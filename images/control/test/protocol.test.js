// The rpa-control/1 contract in Node: every fixture in protocol/fixtures parses as the fixture says, and the
// constants match constants.json. The engine (TypeScript) and the RPA Supervisor (C#) run the same fixtures.
// node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
  CONTROL_ERRORS, CONTROL_HEADERS, CONTROL_LIMITS, CONTROL_PATHS, CONTROL_PROTOCOL, CONTROL_SECRET_PREFIXES, FAILURE_KINDS, QUEUE_ITEM_STATUSES, QUEUE_LIMITS, QUEUE_NEXT, AUDIT_LIMITS,
} from '../protocol/limits.mjs';
import { ControlProtocolError, ERROR_CODES } from '../protocol/errors.mjs';
import {
  connectQuery, dataAuthorization, encodeRunMetadata, errorAnswer, message, newChannelId, newNonce, newSecret, parseConnectAnswer,
  parseConnectRequest, parseDataRequest, parseEnrollAnswer, parseEnrollRequest, parseErrorAnswer, parseMachineMessage,
  parseRunMetadata, parseSecret, parseServiceMessage, publicKeyText, secretHash, signedText, signText, verifySignature,
} from '../protocol/messages.mjs';

const FIXTURES = new URL('../protocol/fixtures/', import.meta.url);
const read = (file) => JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8'));
const textOf = (c) => (Object.hasOwn(c, 'text') ? c.text : JSON.stringify(c.message));

/** What a call gives, in the fixtures' terms: { value } or { error: { code, field } }. */
function outcome(fn) {
  try {
    return { value: fn() };
  } catch (e) {
    if (e instanceof ControlProtocolError) return { error: { code: e.code, field: e.field } };
    throw e;
  }
}

/** Each fixture file and what it runs. */
const RUNNERS = {
  'from-service.json': (c) => outcome(() => parseServiceMessage(textOf(c))),
  'from-machine.json': (c) => outcome(() => parseMachineMessage(textOf(c))),
  'run-metadata.json': (c) => outcome(() => parseRunMetadata(textOf(c))),
  'connect-request.json': (c) => outcome(() => parseConnectRequest(c.query, c.headers)),
  'connect-answer.json': (c) => outcome(() => parseConnectAnswer(c.headers)),
  'data-request.json': (c) => outcome(() => parseDataRequest(c.path, c.headers)),
  'enroll-request.json': (c) => outcome(() => parseEnrollRequest(textOf(c))),
  'enroll-answer.json': (c) => outcome(() => parseEnrollAnswer(textOf(c))),
  'error-answer.json': (c) => outcome(() => parseErrorAnswer(textOf(c))),
  'secrets.json': (c) => outcome(() => secretHash(parseSecret(c.kind, c.secret))),
  'signatures.json': (c) => {
    const text = outcome(() => signedText(c.purpose, c.fields));
    if (text.error) return text;
    return { text: text.value, valid: verifySignature(c.publicKey, text.value, c.signature) };
  },
};

const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json') && f !== 'constants.json').sort();

test('every fixture file has a runner, and every runner a file', () => {
  assert.deepEqual(files, Object.keys(RUNNERS).sort());
});

for (const file of files) {
  const { cases } = read(file);
  for (const c of cases) {
    test(`${file}: ${c.name}`, () => {
      assert.deepEqual(RUNNERS[file](c), c.expect);
    });
  }
}

test('the constants are the ones constants.json fixes', () => {
  const k = read('constants.json');
  assert.equal(CONTROL_PROTOCOL, k.protocol);
  assert.deepEqual(CONTROL_HEADERS, k.headers);
  assert.deepEqual(CONTROL_PATHS, k.paths);
  assert.deepEqual(CONTROL_LIMITS, k.limits);
  assert.deepEqual(CONTROL_ERRORS, k.errors);
  assert.deepEqual(CONTROL_SECRET_PREFIXES, k.secretPrefixes);
  assert.deepEqual(QUEUE_ITEM_STATUSES, k.queueItemStatuses);
  assert.deepEqual(FAILURE_KINDS, k.failureKinds);
  assert.deepEqual(QUEUE_NEXT, k.queueNext);
  assert.deepEqual(QUEUE_LIMITS, k.queueLimits);
  assert.deepEqual(AUDIT_LIMITS, k.auditLimits);
  assert.deepEqual(Object.values(ERROR_CODES).sort(), Object.keys(k.errors).sort());
});

test('a control message of exactly 1 MiB is read; one byte more is too large', () => {
  const padded = (bytes) => {
    const head = '{"type":"revoked","pad":"';
    const tail = '"}';
    // "é" is two bytes in UTF-8: the limit counts bytes, not characters.
    const body = 'é'.repeat(Math.floor((bytes - head.length - tail.length) / 2));
    const text = head + body + tail;
    return text + ' '.repeat(bytes - Buffer.byteLength(text));
  };
  assert.equal(Buffer.byteLength(padded(1024 * 1024)), 1024 * 1024);
  assert.deepEqual(parseServiceMessage(padded(1024 * 1024)), { type: 'revoked' });
  assert.deepEqual(outcome(() => parseServiceMessage(padded(1024 * 1024 + 1))), { error: { code: 'too_large', field: '$' } });
  assert.deepEqual(outcome(() => parseMachineMessage(padded(1024 * 1024 + 1))), { error: { code: 'too_large', field: '$' } });
});

test('a text that is not a string is not a message', () => {
  assert.deepEqual(outcome(() => parseServiceMessage(Buffer.from('{"type":"revoked"}'))), { error: { code: 'invalid_message', field: '$' } });
});

test('what the builders make, the parsers read back', () => {
  const nonce = newNonce();
  const channel = newChannelId();
  assert.match(nonce, /^[0-9a-f]{64}$/);
  assert.match(channel, /^[0-9a-f]{32}$/);
  assert.notEqual(newNonce(), nonce);
  assert.deepEqual(parseServiceMessage(message.challenge(nonce)), { type: 'challenge', protocol: CONTROL_PROTOCOL, nonce });
  assert.deepEqual(parseServiceMessage(message.welcome({ machine: 'm1', name: 'BOT-1', pool: 'finance' })), { type: 'welcome', machine: 'm1', name: 'BOT-1', pool: 'finance' });
  assert.deepEqual(parseServiceMessage(message.open(channel, nonce)), { type: 'open', channel, nonce });
  assert.deepEqual(parseServiceMessage(message.resume(channel, nonce)), { type: 'resume', channel, nonce });
  assert.deepEqual(parseServiceMessage(message.revoked()), { type: 'revoked' });
  const hb = { version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: 'a'.repeat(64) };
  assert.deepEqual(parseMachineMessage(message.heartbeat(hb)), { type: 'heartbeat', protocol: CONTROL_PROTOCOL, ...hb });
  assert.deepEqual(parseMachineMessage(message.heartbeat({ ...hb, channel })), { type: 'heartbeat', protocol: CONTROL_PROTOCOL, ...hb, channel });
  const run = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
  const clientKey = newSecret('clientKey');
  const headers = { authorization: `Bearer ${clientKey}`, 'x-rpa-run': encodeRunMetadata(run) };
  assert.deepEqual(parseConnectRequest(connectQuery({ pool: 'finance', waitMs: 5000 }), headers), {
    target: { pool: 'finance' }, waitMs: 5000, clientKey, run,
  });
  for (const kind of Object.keys(CONTROL_SECRET_PREFIXES)) {
    const secret = newSecret(kind);
    assert.match(secret, new RegExp(`^${CONTROL_SECRET_PREFIXES[kind]}[A-Za-z0-9_-]{43}$`));
    assert.equal(parseSecret(kind, secret), secret);
  }
  assert.notEqual(newSecret('clientKey'), clientKey);
  assert.deepEqual(parseErrorAnswer(errorAnswer('no_free_machine', 'none free')), { error: 'no_free_machine', message: 'none free' });
});

test('the builders refuse what the parsers would refuse', () => {
  assert.throws(() => message.heartbeat({ version: '0.3', mode: 'unattended', session: 'active', busy: false, policyHash: 'a'.repeat(64) }), ControlProtocolError);
  assert.throws(() => message.open('x', newNonce()), ControlProtocolError);
  assert.throws(() => encodeRunMetadata({ workflowId: 'w1', executionId: '7', mode: 'nope', hash: 'b'.repeat(64) }), ControlProtocolError);
  assert.throws(() => connectQuery({ machine: 'a', pool: 'b' }), ControlProtocolError);
  assert.throws(() => errorAnswer('Bad Code', 'x'), ControlProtocolError);
});

test('a signature made with a software P-256 key verifies, and fails for any other text', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKeyText(publicKey);
  assert.deepEqual(parseEnrollRequest(JSON.stringify({ token: newSecret('enrollmentToken'), name: 'BOT-1', publicKey: key, proof: 'A'.repeat(86) })).publicKey, key);
  const text = signedText('machine', { machine: 'm1', nonce: newNonce() });
  const signature = signText(privateKey, text);
  assert.match(signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(verifySignature(key, text, signature), true);
  assert.equal(verifySignature(key, `${text}x`, signature), false);
  // Malformed input is a failed check, never an exception.
  assert.equal(verifySignature('not a key', text, signature), false);
  assert.equal(verifySignature(key, text, 'not a signature'), false);
  const header = dataAuthorization('m1', signature);
  assert.equal(header, `RPA-Signature m1 ${signature}`);
});

test('a P-256 key in another form is not a public key of the protocol', () => {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  assert.throws(() => publicKeyText(publicKey), ControlProtocolError);
});
