// The rpa-control/1 contract in Node: every fixture in protocol/fixtures parses as the fixture says, and the
// constants match constants.json. The engine (TypeScript) and the RPA Supervisor (C#) run the same fixtures.
// node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { inspect } from 'node:util';
import {
  AUDIT_LIMITS, BOT_NAME_REFUSED, CONTROL_BYTES, CONTROL_ENUMS, CONTROL_ERRORS, CONTROL_FORMATS, CONTROL_HEADERS, CONTROL_LIMITS,
  CONTROL_PATHS, CONTROL_PROTOCOL, CONTROL_PURPOSES, CONTROL_SECRET_PREFIXES, FAILURE_KINDS, MACHINE_CLOSES, QUEUE_ITEM_STATUSES,
  QUEUE_LIMITS, QUEUE_NEXT, QUEUE_OUTCOMES,
} from '../protocol/limits.mjs';
import { ControlProtocolError, ERROR_CODES } from '../protocol/errors.mjs';
import { leaderBackoffMs } from '../protocol/resumable.mjs';
import {
  audienceOf, closeFor, connectQuery, dataAuthorization, dataPath, encodeRunMetadata, errorAnswer, keyFingerprint, matchesFormat, message,
  nameKey, newChannelId, notLeaderAgainMs, newMachineId, newNonce, newSecret, parseClientKey, parseConnectRequest, parseDataRequest, parseEnrollAnswer,
  parseEnrollRequest, parseErrorAnswer, parseItemPath, parseItemRead, parseMachineMessage, parseQueueAdd, parseQueueAddAnswer, parseQueueClaim,
  parseQueueClaimAnswer, parseQueueComplete, parseQueueDefer, parseQueueExtend, parseQueueItemAnswer, parseQueuePath, parseRunMetadata,
  parseSecret, parseServiceMessage, parseWorkerMessage, publicKeyObject, publicKeyText, itemPath, queuePath, reconnectAction, reconnectDelayMs,
  requestHeaders, retryAfterSeconds, secretHash, signedText, signText, verifySignature,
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
  'from-machine.json': (c) => outcome(() => parseMachineMessage(textOf(c), { authenticated: c.authenticated })),
  'run-metadata.json': (c) => outcome(() => parseRunMetadata(textOf(c))),
  // The client key is not enumerable in the result; the fixtures name it as a field.
  'connect-request.json': (c) => outcome(() => {
    const r = parseConnectRequest(c.query, c.headers);
    return { ...r, clientKey: r.clientKey };
  }),
  'worker-message.json': (c) => outcome(() => parseWorkerMessage(textOf(c))),
  'data-request.json': (c) => outcome(() => parseDataRequest(c.path, c.headers)),
  // The token is readable by name but not enumerable; the fixtures leave it out, and the test below checks it.
  'enroll-request.json': (c) => outcome(() => parseEnrollRequest(textOf(c))),
  'enroll-answer.json': (c) => outcome(() => parseEnrollAnswer(textOf(c))),
  'error-answer.json': (c) => outcome(() => parseErrorAnswer(textOf(c))),
  'queue/path.json': (c) => outcome(() => parseQueuePath(c.path)),
  'queue/item-path.json': (c) => outcome(() => parseItemPath(c.path)),
  'queue/add.json': (c) => outcome(() => parseQueueAdd(textOf(c))),
  'queue/add-answer.json': (c) => outcome(() => parseQueueAddAnswer(textOf(c))),
  'queue/claim.json': (c) => outcome(() => parseQueueClaim(textOf(c))),
  'queue/claim-answer.json': (c) => outcome(() => parseQueueClaimAnswer(textOf(c))),
  'queue/complete.json': (c) => outcome(() => parseQueueComplete(textOf(c))),
  'queue/extend.json': (c) => outcome(() => parseQueueExtend(textOf(c))),
  'queue/defer.json': (c) => outcome(() => parseQueueDefer(textOf(c))),
  'queue/item-answer.json': (c) => outcome(() => parseQueueItemAnswer(textOf(c))),
  'queue/item-read.json': (c) => outcome(() => parseItemRead(c.path, c.query)),
  'secrets.json': (c) => outcome(() => secretHash(parseSecret(c.kind, c.secret))),
  'signatures.json': (c) => {
    const text = outcome(() => signedText(c.purpose, c.fields));
    if (text.error) return text;
    return { text: text.value, valid: verifySignature(c.publicKey, text.value, c.signature) };
  },
  'audience.json': (c) => outcome(() => audienceOf(c.url)),
  'not-leader-again.json': (c) => outcome(() => notLeaderAgainMs(c.input)),
  'reconnect.json': (c) => outcome(() => {
    if (c.op === 'delay') return reconnectDelayMs(c.input);
    if (c.op === 'leaderDelay') return leaderBackoffMs(c.input);
    if (c.op === 'retryAfter') return retryAfterSeconds(c.input.values);
    return reconnectAction(c.input);
  }),
};

// The top level (what the machine side runs too) and queue/ (the service and the workers only).
const jsonIn = (dir) => readdirSync(new URL(dir, FIXTURES)).filter((f) => f.endsWith('.json')).map((f) => dir + f);
const files = [...jsonIn(''), ...jsonIn('queue/')].filter((f) => f !== 'constants.json').sort();

test('every fixture file has a runner, and every runner a file', () => {
  assert.deepEqual(files, Object.keys(RUNNERS).sort());
});

for (const file of files) {
  const { cases } = read(file);
  test(`${file} has cases`, () => {
    assert.ok(Array.isArray(cases) && cases.length > 0);
  });
  for (const c of cases) {
    test(`${file}: ${c.name}`, () => {
      assert.deepEqual(RUNNERS[file](c), c.expect);
    });
  }
}

const k = read('constants.json');

test('the constants are the ones constants.json fixes', () => {
  assert.equal(CONTROL_PROTOCOL, k.protocol);
  assert.deepEqual(CONTROL_HEADERS, k.headers);
  assert.deepEqual(CONTROL_PATHS, k.paths);
  assert.deepEqual(CONTROL_SECRET_PREFIXES, k.secretPrefixes);
  assert.deepEqual(CONTROL_BYTES, k.bytes);
  assert.deepEqual(CONTROL_LIMITS, k.limits);
  assert.deepEqual(CONTROL_ERRORS, k.errors);
  assert.deepEqual(MACHINE_CLOSES, k.machineCloses);
  assert.deepEqual(BOT_NAME_REFUSED, k.botNameRefused);
  assert.deepEqual(CONTROL_ENUMS, k.enums);
  assert.deepEqual(CONTROL_PURPOSES, k.purposes);
  assert.deepEqual(QUEUE_ITEM_STATUSES, k.queueItemStatuses);
  assert.deepEqual(FAILURE_KINDS, k.failureKinds);
  assert.deepEqual(QUEUE_OUTCOMES, k.queueOutcomes);
  assert.deepEqual(QUEUE_NEXT, k.queueNext);
  assert.deepEqual(QUEUE_LIMITS, k.queueLimits);
  assert.deepEqual(AUDIT_LIMITS, k.auditLimits);
  assert.deepEqual(Object.values(ERROR_CODES).sort(), Object.keys(k.errors).sort());
  assert.deepEqual(CONTROL_FORMATS, Object.fromEntries(Object.entries(k.formats).map(([name, f]) => [name, f.pattern])));
});

test('every format accepts and refuses its samples', () => {
  for (const [name, f] of Object.entries(k.formats)) {
    for (const v of f.accept) assert.equal(matchesFormat(name, v), true, `${name} accepts ${JSON.stringify(v)}`);
    for (const v of f.refuse) assert.equal(matchesFormat(name, v), false, `${name} refuses ${JSON.stringify(v)}`);
  }
});

test('the close code of every error code that has one', () => {
  assert.deepEqual(closeFor('no_free_machine'), { code: 4503, reason: 'no_free_machine' });
  assert.deepEqual(closeFor('runner_busy'), { code: 4423, reason: 'runner_busy' });
  assert.throws(() => closeFor('forbidden'), ControlProtocolError);
  const closes = Object.values(CONTROL_ERRORS).map((e) => e.close).filter((c) => c !== null);
  assert.equal(new Set(closes).size, closes.length, 'close codes are unique');
});

test('a control message of exactly 1 MiB is read after authentication; one byte more is too large', () => {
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
  assert.deepEqual(outcome(() => parseMachineMessage(padded(4097))), { error: { code: 'too_large', field: '$' } });
});

test('a text that is not a string is not a message', () => {
  assert.deepEqual(outcome(() => parseServiceMessage(Buffer.from('{"type":"revoked"}'))), { error: { code: 'invalid_message', field: '$' } });
});

test('what the builders make, the parsers read back', () => {
  const nonce = newNonce();
  const channel = newChannelId();
  assert.match(nonce, /^[0-9a-f]{64}$/);
  assert.match(channel, /^[0-9a-f]{32}$/);
  assert.match(newMachineId(), /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(newNonce(), nonce);
  assert.deepEqual(parseServiceMessage(message.challenge(nonce)), { type: 'challenge', protocol: CONTROL_PROTOCOL, nonce });
  const welcome = { machineId: 'm1', name: 'BOT-1', pool: 'finance' };
  assert.deepEqual(parseServiceMessage(message.welcome(welcome)), { type: 'welcome', ...welcome });
  assert.deepEqual(parseServiceMessage(message.welcome({ ...welcome, features: ['x'] })), { type: 'welcome', ...welcome, features: ['x'] });
  assert.deepEqual(parseServiceMessage(message.open(channel, nonce)), { type: 'open', channel, nonce });
  assert.deepEqual(parseServiceMessage(message.resume(channel, nonce)), { type: 'resume', channel, nonce });
  assert.deepEqual(parseServiceMessage(message.revoked()), { type: 'revoked' });
  assert.deepEqual(parseWorkerMessage(message.ready({ machine: 'BOT-1', channel })), { type: 'ready', machine: 'BOT-1', channel });
  const hb = { version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: 'a'.repeat(64) };
  const authenticated = { authenticated: true };
  assert.deepEqual(parseMachineMessage(message.heartbeat(hb), authenticated), { type: 'heartbeat', protocol: CONTROL_PROTOCOL, ...hb });
  assert.deepEqual(parseMachineMessage(message.heartbeat({ ...hb, channel }), authenticated), { type: 'heartbeat', protocol: CONTROL_PROTOCOL, ...hb, channel });
  const run = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
  const clientKey = newSecret('clientKey');
  const headers = { authorization: `Bearer ${clientKey}`, 'x-rpa-run': encodeRunMetadata(run) };
  const req = parseConnectRequest(connectQuery({ pool: 'finance', waitMs: 5000 }), headers);
  assert.deepEqual(req, { target: { pool: 'finance' }, waitMs: 5000, run });
  assert.equal(req.clientKey, clientKey);
  assert.equal(parseClientKey(headers), clientKey);
  for (const kind of Object.keys(CONTROL_SECRET_PREFIXES)) {
    const secret = newSecret(kind);
    assert.match(secret, new RegExp(`^${CONTROL_SECRET_PREFIXES[kind]}[A-Za-z0-9_-]{43}$`));
    assert.equal(parseSecret(kind, secret), secret);
  }
  assert.notEqual(newSecret('clientKey'), clientKey);
  assert.deepEqual(parseErrorAnswer(errorAnswer('no_free_machine', 'none free')), { error: 'no_free_machine', message: 'none free' });
  assert.equal(dataPath(channel), `/v1/data/${channel}`);
  assert.equal(queuePath('invoices'), '/v1/queues/invoices/next');
  assert.deepEqual(parseQueuePath(queuePath('invoices')), { queue: 'invoices', action: 'next' });
  assert.equal(queuePath('invoices', 'items'), '/v1/queues/invoices/items');
  assert.deepEqual(parseQueuePath(queuePath('invoices', 'items')), { queue: 'invoices', action: 'items' });
  for (const action of ['complete', 'extend', 'defer']) {
    assert.equal(itemPath('9001', action), `/v1/items/9001/${action}`);
    assert.deepEqual(parseItemPath(itemPath('9001', action)), { id: '9001', action });
  }
});

test('the client key of a connect request stays out of JSON and logs', () => {
  const clientKey = newSecret('clientKey');
  const req = parseConnectRequest('pool=finance', {
    authorization: `Bearer ${clientKey}`, 'x-rpa-run': encodeRunMetadata({ workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) }),
  });
  assert.equal(req.clientKey, clientKey);
  assert.equal(JSON.stringify(req).includes(clientKey), false);
  assert.equal(inspect(req).includes(clientKey), false);
  assert.equal(Object.keys(req).includes('clientKey'), false);
});

test('names are compared without ASCII case only', () => {
  assert.equal(nameKey('BOTPC-01'), nameKey('botpc-01'));
  assert.notEqual(nameKey('BOTPC-01'), nameKey('BOTPC-02'));
  // Only A to Z fold: no other letter is in the format, and none folds into it.
  assert.equal(nameKey('K'), 'k');
  assert.notEqual(nameKey('K'), 'k');
});

test('the builders refuse what the parsers would refuse', () => {
  assert.throws(() => message.heartbeat({ version: '0.3', mode: 'unattended', session: 'active', busy: false, policyHash: 'a'.repeat(64) }), ControlProtocolError);
  assert.throws(() => message.open('x', newNonce()), ControlProtocolError);
  assert.throws(() => message.ready({ machine: 'BOT PC', channel: newChannelId() }), ControlProtocolError);
  assert.throws(() => encodeRunMetadata({ workflowId: 'w1', executionId: '7', mode: 'no pe', hash: 'b'.repeat(64) }), ControlProtocolError);
  assert.throws(() => connectQuery({ machine: 'a', pool: 'b' }), ControlProtocolError);
  assert.throws(() => connectQuery({ pool: 'b', waitMs: 1.5 }), ControlProtocolError);
  assert.throws(() => errorAnswer('Bad Code', 'x'), ControlProtocolError);
  assert.throws(() => queuePath('a/b'), ControlProtocolError);
  assert.throws(() => queuePath('invoices', 'watch'), ControlProtocolError);
  assert.throws(() => itemPath('9.1', 'complete'), ControlProtocolError);
  assert.throws(() => itemPath('9001', 'release'), ControlProtocolError);
  assert.throws(() => dataAuthorization('a.b', 'A'.repeat(86)), ControlProtocolError);
});

test('a signature made with a software P-256 key verifies, with the key as text or as an object', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKeyText(publicKey);
  assert.equal(publicKeyText(privateKey), key);
  assert.match(keyFingerprint(key), /^[0-9a-f]{64}$/);
  const text = signedText('machine', { audience: 'rpa.example.com:443', machineId: 'm1', nonce: newNonce() });
  const signature = signText(privateKey, text);
  assert.match(signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(verifySignature(key, text, signature), true);
  assert.equal(verifySignature(publicKeyObject(key), text, signature), true);
  assert.equal(verifySignature(key, `${text}x`, signature), false);
  // Malformed input is a failed check, never an exception.
  assert.equal(verifySignature('not a key', text, signature), false);
  assert.equal(verifySignature(key, text, 'not a signature'), false);
  assert.equal(verifySignature(privateKey, text, signature), false, 'a private key object is not a public key');
  assert.equal(verifySignature(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey, text, signature), false);
  assert.equal(verifySignature(generateKeyPairSync('ec', { namedCurve: 'SM2' }).publicKey, text, signature), false);
  assert.equal(verifySignature({}, text, signature), false);
  assert.equal(dataAuthorization('m1', signature), `RPA-Signature m1 ${signature}`);
});

test('a P-256 key in another form is not a public key of the protocol', () => {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  assert.throws(() => publicKeyText(publicKey), ControlProtocolError);
});

test('reconnecting refuses input it cannot read', () => {
  assert.throws(() => reconnectAction({ side: 'browser' }), ControlProtocolError);
  assert.throws(() => reconnectDelayMs({ action: 'stop', random: 0 }), ControlProtocolError);
  assert.throws(() => reconnectDelayMs({ action: 'retry', random: 1 }), ControlProtocolError);
  assert.throws(() => reconnectDelayMs({ action: 'retry', attempt: -1, random: 0 }), ControlProtocolError);
});

test('the enrollment token of a parsed enroll request stays out of JSON, logs and copies', () => {
  for (const c of read('enroll-request.json').cases.filter((x) => x.expect.value)) {
    const req = parseEnrollRequest(textOf(c));
    assert.equal(req.token, c.message.token, c.name);
    assert.equal(Object.keys(req).includes('token'), false);
    assert.equal(JSON.stringify(req).includes(c.message.token), false);
    assert.equal(inspect(req, { depth: 5 }).includes(c.message.token), false);
    assert.equal('token' in { ...req }, false);
  }
});

test('the stage flag of parseMachineMessage must be a boolean', () => {
  const auth = JSON.stringify(read('from-machine.json').cases.find((c) => c.message?.type === 'auth' && c.expect.value).message);
  const heartbeat = message.heartbeat({ version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: 'a'.repeat(64) });
  for (const flag of [null, 0, 1, '', 'yes', 'true', 'BOTPC-01', {}, []]) {
    assert.throws(() => parseMachineMessage(auth, { authenticated: flag }), TypeError, JSON.stringify(flag));
    assert.throws(() => parseMachineMessage(heartbeat, { authenticated: flag }), TypeError, JSON.stringify(flag));
  }
  // A missing options object or flag stays "not authenticated".
  assert.equal(parseMachineMessage(auth).type, 'auth');
  assert.equal(parseMachineMessage(auth, {}).type, 'auth');
  assert.equal(parseMachineMessage(auth, { authenticated: undefined }).type, 'auth');
  assert.throws(() => parseMachineMessage(heartbeat), ControlProtocolError);
  assert.equal(parseMachineMessage(auth, { authenticated: false }).type, 'auth');
  assert.equal(parseMachineMessage(heartbeat, { authenticated: true }).type, 'heartbeat');
});

test('a connect request cannot ask to resume in this version', () => {
  assert.deepEqual(outcome(() => connectQuery({ pool: 'finance', resume: 'a'.repeat(32) })), { error: { code: 'invalid_message', field: 'resume' } });
});

test('the host of every accepted audience is the host a URL parser connects to', () => {
  // The audience is signed, so it must name the host the client dials: a host the parser reads as a number (0x7f000001
  // is 127.0.0.1) would sign one text and connect elsewhere. A trailing dot names the same host and is dropped.
  for (const c of read('audience.json').cases.filter((x) => x.expect.value)) {
    const host = c.expect.value.slice(0, c.expect.value.lastIndexOf(':'));
    assert.equal(new URL(c.url).hostname.replace(/\.$/, ''), host, c.name);
  }
});

test('a refused audience says to give a host name', () => {
  assert.throws(() => audienceOf('https://[2001:db8::1]/'), /host name/);
});

test('reconnecting: the flags must be booleans', () => {
  assert.deepEqual(outcome(() => reconnectAction({ side: 'machine', authSent: 1 })), { error: { code: 'invalid_message', field: 'authSent' } });
  assert.deepEqual(outcome(() => reconnectAction({ side: 'worker', ready: 'yes' })), { error: { code: 'invalid_message', field: 'ready' } });
});

test('every error code names a machine and a worker action; nothing stops a machine, only a worker', () => {
  for (const [code, e] of Object.entries(CONTROL_ERRORS)) {
    if (code === 'unknown_type') continue;
    assert.ok(e.machine === null || ['retry', 'pending', 'parked'].includes(e.machine), code);
    assert.ok(['retry', 'stop'].includes(e.worker), code);
  }
  assert.equal(CONTROL_LIMITS.maxRetryAfterSeconds, 3600);
  assert.equal(CONTROL_LIMITS.stableAfterMs, 60000);
});

test('constants.json has no section this suite does not read, and every format has samples both ways', () => {
  assert.deepEqual(Object.keys(k).sort(), [
    'auditLimits', 'botNameRefused', 'bytes', 'description', 'enums', 'errors', 'failureKinds', 'formats', 'headers', 'limits',
    'machineCloses', 'machineSide', 'paths', 'protocol', 'purposes', 'queueItemStatuses', 'queueLimits', 'queueNext', 'queueOutcomes',
    'secretPrefixes',
  ]);
  for (const [name, f] of Object.entries(k.formats)) {
    assert.ok(Array.isArray(f.accept) && f.accept.length > 0, `${name} has accept samples`);
    assert.ok(Array.isArray(f.refuse) && f.refuse.length > 0, `${name} has refuse samples`);
  }
  for (const section of ['limits', 'queueNext', 'queueLimits', 'auditLimits', 'bytes', 'machineCloses']) {
    for (const [name, v] of Object.entries(k[section])) assert.ok(Number.isInteger(v) && v > 0, `${section}.${name}`);
  }
});

test('a queue claim answer is read up to 16 MiB of UTF-8 bytes, not characters; one byte more is too large', () => {
  const limit = QUEUE_LIMITS.maxClaimAnswerBytes;
  assert.equal(limit, 16 * 1024 * 1024);
  // 50 items of about 256 KiB of payload stay under the limit; the rest is a field this version does not know.
  const items = Array.from({ length: 50 }, (_, i) => ({ id: `i${i}`, payload: { d: 'x'.repeat(260_000) }, attempt: 1 }));
  const answerOf = (bytes) => {
    const head = JSON.stringify({ items }).slice(0, -1) + ',"pad":"';
    const tail = '"}';
    // "é" is two bytes: the limit counts bytes.
    const room = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
    const text = head + 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) + tail;
    assert.equal(Buffer.byteLength(text), bytes);
    return text;
  };
  assert.equal(parseQueueClaimAnswer(answerOf(limit)).items.length, 50);
  assert.deepEqual(outcome(() => parseQueueClaimAnswer(answerOf(limit + 1))), { error: { code: 'too_large', field: '$' } });
});

test('a queue add is read up to 16 MiB of UTF-8 bytes in all; one byte more is too large', () => {
  const limit = QUEUE_LIMITS.maxAddBytes;
  assert.equal(limit, 16 * 1024 * 1024);
  // 64 items of 262,000 bytes of payload each stay under the limit; the rest is a field this version does not know.
  const items = Array.from({ length: 64 }, () => ({ payload: { d: 'x'.repeat(262_000) } }));
  const addOf = (bytes) => {
    const head = JSON.stringify({ items }).slice(0, -1) + ',"pad":"';
    const room = bytes - Buffer.byteLength(head) - 2;
    const text = head + 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) + '"}';
    assert.equal(Buffer.byteLength(text), bytes);
    return text;
  };
  assert.equal(parseQueueAdd(addOf(limit)).items.length, 64);
  assert.deepEqual(outcome(() => parseQueueAdd(addOf(limit + 1))), { error: { code: 'too_large', field: '$' } });
});

/** What one plain HTTP/1.1 request, written as given, makes a node:http server see: the request event or the upgrade. */
async function seenByNode(head) {
  const server = createServer();
  const seen = new Promise((resolve) => {
    server.on('request', (req, res) => {
      resolve({ kind: 'request', req });
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      resolve({ kind: 'upgrade', req });
      socket.destroy();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = connect(server.address().port, '127.0.0.1', () => socket.write(head));
  socket.on('error', () => {});
  try {
    return await seen;
  } finally {
    socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a header given more than once is refused, as the protocol page says: requestHeaders reads the request as sent, over real HTTP/1.1', async () => {
  const first = newSecret('clientKey');
  const second = newSecret('clientKey');
  const run = encodeRunMetadata({ workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) });
  const refusedAs = (fn) => outcome(fn).error;
  // A queue route and the machine list (a client key), each with the valid key first and second.
  for (const path of ['/v1/queues/invoices/items', '/v1/machines']) {
    for (const [a, b] of [[first, 'Bearer rpa_ck_not-a-key'], ['Bearer rpa_ck_not-a-key', first], [first, second]]) {
      const auth = (v) => (v.startsWith('Bearer ') ? v : `Bearer ${v}`);
      const { kind, req } = await seenByNode(`POST ${path} HTTP/1.1\r\nHost: rpa.example.com\r\nAuthorization: ${auth(a)}\r\nauthorization: ${auth(b)}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      assert.equal(kind, 'request');
      // Node keeps one Authorization in req.headers, so a check of req.headers alone lets the request through.
      assert.equal(typeof req.headers.authorization, 'string', 'what req.headers keeps');
      assert.deepEqual(requestHeaders(req).authorization, [auth(a), auth(b)], path);
      assert.deepEqual(refusedAs(() => parseClientKey(requestHeaders(req))), { code: 'unauthorized', field: 'authorization' }, `${path}: two Authorization headers`);
    }
  }
  // Given once, the same request is read as before.
  const once = await seenByNode(`GET /v1/machines HTTP/1.1\r\nHost: rpa.example.com\r\nAUTHORIZATION: Bearer ${first}\r\nConnection: close\r\n\r\n`);
  assert.equal(parseClientKey(requestHeaders(once.req)), first);
  // The WebSocket upgrades: a worker's connect and a machine's data channel.
  const upgrade = (path, lines) => seenByNode(`GET ${path} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${lines.join('\r\n')}\r\n\r\n`);
  for (const [a, b] of [[first, second], [second, first]]) {
    const connect1 = await upgrade('/v1/connect?pool=finance', [`Authorization: Bearer ${a}`, `X-RPA-Run: ${run}`, `Authorization: Bearer ${b}`]);
    assert.equal(connect1.kind, 'upgrade');
    assert.deepEqual(refusedAs(() => parseConnectRequest('pool=finance', requestHeaders(connect1.req))), { code: 'unauthorized', field: 'authorization' });
  }
  const runTwice = await upgrade('/v1/connect?pool=finance', [`Authorization: Bearer ${first}`, `X-RPA-Run: ${run}`, `x-rpa-run: ${run}`]);
  assert.deepEqual(refusedAs(() => parseConnectRequest('pool=finance', requestHeaders(runTwice.req))), { code: 'invalid_message', field: 'x-rpa-run' });
  const connectOnce = await upgrade('/v1/connect?pool=finance', [`Authorization: Bearer ${first}`, `X-RPA-Run: ${run}`]);
  assert.equal(parseConnectRequest('pool=finance', requestHeaders(connectOnce.req)).clientKey, first);
  const channel = newChannelId();
  const signature = 'A'.repeat(86);
  const data = await upgrade(`/v1/data/${channel}`, [`Authorization: ${dataAuthorization('m1', signature)}`, `Authorization: ${dataAuthorization('m2', signature)}`]);
  assert.equal(data.kind, 'upgrade');
  assert.deepEqual(refusedAs(() => parseDataRequest(`/v1/data/${channel}`, requestHeaders(data.req))), { code: 'unauthorized', field: 'authorization' });
  const dataOnce = await upgrade(`/v1/data/${channel}`, [`Authorization: ${dataAuthorization('m1', signature)}`]);
  assert.deepEqual(parseDataRequest(`/v1/data/${channel}`, requestHeaders(dataOnce.req)), { channel, machineId: 'm1', signature });
});

test('requestHeaders: names without ASCII case, values as sent, a repeat as the list of its values; nothing else', () => {
  assert.deepEqual({ ...requestHeaders({ rawHeaders: ['Authorization', 'Bearer a', 'X-RPA-Run', 'r', 'x-rpa-run', 's', 'AUTHORIZATION', 'Bearer b', 'X-Other', 'Ä'] }) }, {
    authorization: ['Bearer a', 'Bearer b'], 'x-rpa-run': ['r', 's'], 'x-other': 'Ä',
  });
  assert.deepEqual({ ...requestHeaders({ rawHeaders: [] }) }, {});
  assert.deepEqual({ ...requestHeaders(undefined) }, {});
  // A header named like a property of every object is a header like any other.
  const odd = requestHeaders({ rawHeaders: ['__proto__', 'x', 'constructor', 'y'] });
  assert.equal(Object.getPrototypeOf(odd), null);
  assert.deepEqual(Object.entries(odd), [['__proto__', 'x'], ['constructor', 'y']]);
});
