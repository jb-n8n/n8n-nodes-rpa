// The rpa-control/1 contract in the engine: every fixture in images/control/protocol/fixtures gives what it says, as it
// does in RPA Control (Node) and the RPA Supervisor (C#); and the fake RPA Control the transport tests use speaks it.
import { generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as engine from '../src/index.js';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTROL_AUDIT_LIMITS, CONTROL_BOT_NAME_REFUSED, CONTROL_BYTES, CONTROL_ENUMS, CONTROL_ERRORS, CONTROL_FAILURE_KINDS, CONTROL_FORMATS,
  CONTROL_HEADERS, CONTROL_LIMITS, CONTROL_MACHINE_CLOSES, CONTROL_PATHS, CONTROL_PROTOCOL, CONTROL_PURPOSES, CONTROL_QUEUE_ITEM_STATUSES,
  CONTROL_QUEUE_LIMITS, CONTROL_QUEUE_NEXT, CONTROL_QUEUE_OUTCOMES, CONTROL_SECRET_PREFIXES, CONTROL_WORKER_LIMITS, controlConnectRequest, controlErrorAnswer, controlNameKey,
  controlPublicKeyObject, controlReconnectAction, controlReconnectDelayMs, controlRetryAfterSeconds, controlSecretHash, controlSignedText, ControlProtocolError, encodeRunMetadata,
  matchesControlFormat, parseConnectRequest, parseControlErrorAnswer, parseControlSecret, parseControlWorkerMessage, parseDataRequest,
  itemPath, parseEnrollAnswer, parseEnrollRequest, parseItemPath, parseMachineMessage, parseQueueAdd, parseQueueAddAnswer, parseQueueClaim,
  parseQueueClaimAnswer, parseQueueComplete, parseQueueDefer, parseQueueExtend, parseQueueItemAnswer, parseQueuePath, parseRunMetadata,
  parseServiceMessage, queuePath, verifyControlSignature, type ControlConnectOptions, type ControlFormat, type ControlReconnectInput,
  type ControlRunMetadata,
} from '../src/desktop/control-protocol.js';
import { MAX_MESSAGE_BYTES } from '../src/desktop/client.js';
import { resumeBackoffMs } from '../src/desktop/resumable.js';
import { acceptKey, encodeFrame, FrameReader, newKey, OPCODE, type Frame } from '../src/desktop/ws.js';
import { FakeControl, type FakeControlOptions } from './fake-control.js';
import { FakeRunner } from './fake-runner.js';

const FIXTURES = new URL('../../../images/control/protocol/fixtures/', import.meta.url);
type Case = Record<string, unknown> & { name: string; expect: unknown };
const read = (file: string) => JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')) as { cases: Case[] } & Record<string, unknown>;
const textOf = (c: Case) => (Object.hasOwn(c, 'text') ? (c.text as string) : JSON.stringify(c.message));
const headersOf = (c: Case) => c.headers as Record<string, string>;

function outcome(fn: () => unknown): unknown {
  try {
    return { value: fn() };
  } catch (e) {
    if (e instanceof ControlProtocolError) return { error: { code: e.code, field: e.field } };
    throw e;
  }
}

const RUNNERS: Record<string, (c: Case) => unknown> = {
  'from-service.json': (c) => outcome(() => parseServiceMessage(textOf(c))),
  'from-machine.json': (c) => outcome(() => parseMachineMessage(textOf(c), { authenticated: c.authenticated as boolean })),
  'run-metadata.json': (c) => outcome(() => parseRunMetadata(textOf(c))),
  // The client key is not enumerable in the result; the fixtures name it as a field.
  'connect-request.json': (c) => outcome(() => {
    const r = parseConnectRequest(c.query as string, headersOf(c));
    return { ...r, clientKey: r.clientKey };
  }),
  'worker-message.json': (c) => outcome(() => parseControlWorkerMessage(textOf(c))),
  'data-request.json': (c) => outcome(() => parseDataRequest(c.path as string, headersOf(c))),
  // The token is readable by name but not enumerable; the fixtures leave it out, and a test below checks it.
  'enroll-request.json': (c) => outcome(() => parseEnrollRequest(textOf(c))),
  'enroll-answer.json': (c) => outcome(() => parseEnrollAnswer(textOf(c))),
  'error-answer.json': (c) => outcome(() => parseControlErrorAnswer(textOf(c))),
  'queue/path.json': (c) => outcome(() => parseQueuePath(c.path as string)),
  'queue/item-path.json': (c) => outcome(() => parseItemPath(c.path as string)),
  'queue/add.json': (c) => outcome(() => parseQueueAdd(textOf(c))),
  'queue/add-answer.json': (c) => outcome(() => parseQueueAddAnswer(textOf(c))),
  'queue/claim.json': (c) => outcome(() => parseQueueClaim(textOf(c))),
  'queue/claim-answer.json': (c) => outcome(() => parseQueueClaimAnswer(textOf(c))),
  'queue/complete.json': (c) => outcome(() => parseQueueComplete(textOf(c))),
  'queue/extend.json': (c) => outcome(() => parseQueueExtend(textOf(c))),
  'queue/defer.json': (c) => outcome(() => parseQueueDefer(textOf(c))),
  'queue/item-answer.json': (c) => outcome(() => parseQueueItemAnswer(textOf(c))),
  'secrets.json': (c) => outcome(() => controlSecretHash(parseControlSecret(c.kind as string, c.secret))),
  'signatures.json': (c) => {
    const text = outcome(() => controlSignedText(c.purpose as string, c.fields)) as { value?: string; error?: unknown };
    if (text.error) return text;
    return { text: text.value, valid: verifyControlSignature(c.publicKey as string, text.value!, c.signature as string) };
  },
  'reconnect.json': (c) => outcome(() => {
    if (c.op === 'delay') return controlReconnectDelayMs(c.input as Parameters<typeof controlReconnectDelayMs>[0]);
    // The leader backoff: the worker's resume waits by it.
    if (c.op === 'leaderDelay') return resumeBackoffMs(c.input as Parameters<typeof resumeBackoffMs>[0]);
    if (c.op === 'retryAfter') return controlRetryAfterSeconds((c.input as { values: string[] }).values);
    return controlReconnectAction(c.input as ControlReconnectInput);
  }),
};

const KEY = `rpa_ck_${'A'.repeat(43)}`;
const OTHER_KEY = `rpa_ck_${'Q'.repeat(42)}A`;
// audience.json is RPA Control's and the RPA Supervisor's: a worker never derives an audience. not-leader-again.json is a
// machine's: a worker never opens a data channel.
const NOT_A_WORKERS = ['constants.json', 'audience.json', 'not-leader-again.json'];
// The top level and queue/ (the work queues: the service's and the workers').
const jsonIn = (dir: string) => readdirSync(new URL(dir, FIXTURES)).filter((f) => f.endsWith('.json')).map((f) => dir + f);
const files = [...jsonIn(''), ...jsonIn('queue/')].filter((f) => !NOT_A_WORKERS.includes(f)).sort();

describe('rpa-control/1 fixtures', () => {
  it('every fixture file has a runner, and every runner a file', () => {
    expect(files).toEqual(Object.keys(RUNNERS).sort());
  });
  for (const file of files) {
    describe(file, () => {
      const { cases } = read(file);
      it('has cases', () => expect(cases.length).toBeGreaterThan(0));
      for (const c of cases) it(c.name, () => expect(RUNNERS[file](c)).toEqual(c.expect));
    });
  }
});

describe('rpa-control/1 constants and builders', () => {
  const k = read('constants.json') as unknown as Record<string, unknown> & { formats: Record<string, { pattern: string; accept: string[]; refuse: string[] }> };

  it('are the ones constants.json fixes; data messages have the runner client\'s own limit', () => {
    expect(CONTROL_PROTOCOL).toBe(k.protocol);
    expect(CONTROL_HEADERS).toEqual(k.headers);
    expect(CONTROL_PATHS).toEqual(k.paths);
    expect(CONTROL_SECRET_PREFIXES).toEqual(k.secretPrefixes);
    expect(CONTROL_BYTES).toEqual(k.bytes);
    expect(CONTROL_LIMITS).toEqual(k.limits);
    expect(CONTROL_ERRORS).toEqual(k.errors);
    expect(CONTROL_MACHINE_CLOSES).toEqual(k.machineCloses);
    expect(CONTROL_BOT_NAME_REFUSED).toEqual(k.botNameRefused);
    expect(CONTROL_ENUMS).toEqual(k.enums);
    expect(CONTROL_PURPOSES).toEqual(k.purposes);
    expect(CONTROL_QUEUE_ITEM_STATUSES).toEqual(k.queueItemStatuses);
    expect(CONTROL_FAILURE_KINDS).toEqual(k.failureKinds);
    expect(CONTROL_QUEUE_OUTCOMES).toEqual(k.queueOutcomes);
    expect(CONTROL_QUEUE_NEXT).toEqual(k.queueNext);
    expect(CONTROL_QUEUE_LIMITS).toEqual(k.queueLimits);
    expect(CONTROL_AUDIT_LIMITS).toEqual(k.auditLimits);
    expect(CONTROL_FORMATS).toEqual(Object.fromEntries(Object.entries(k.formats).map(([n, f]) => [n, f.pattern])));
    expect(CONTROL_LIMITS.maxDataMessageBytes).toBe(MAX_MESSAGE_BYTES);
  });

  it('every format accepts and refuses its samples', () => {
    for (const [name, f] of Object.entries(k.formats)) {
      for (const v of f.accept) expect(matchesControlFormat(name as ControlFormat, v), `${name} ${JSON.stringify(v)}`).toBe(true);
      for (const v of f.refuse) expect(matchesControlFormat(name as ControlFormat, v), `${name} ${JSON.stringify(v)}`).toBe(false);
    }
  });

  it('reads a control message of exactly 1 MiB and refuses one byte more as too large', () => {
    const padded = (bytes: number) => {
      const head = '{"type":"revoked","pad":"';
      const tail = '"}';
      const text = head + 'é'.repeat(Math.floor((bytes - head.length - tail.length) / 2)) + tail;
      return text + ' '.repeat(bytes - Buffer.byteLength(text));
    };
    expect(parseServiceMessage(padded(1024 * 1024))).toEqual({ type: 'revoked' });
    expect(outcome(() => parseServiceMessage(padded(1024 * 1024 + 1)))).toEqual({ error: { code: 'too_large', field: '$' } });
  });

  it('builds the worker\'s request so that the service reads back what was meant, the key not enumerable', () => {
    const run: ControlRunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', bot: 'Invoice export', version: 2, hash: 'b'.repeat(64) };
    const req = controlConnectRequest({ pool: 'finance', waitMs: 5000, clientKey: KEY, policyHash: 'c'.repeat(64), run });
    expect(req.path).toBe('/v1/connect?pool=finance&waitMs=5000');
    expect(Object.keys(req.headers)).toEqual(['Authorization', 'X-RPA-Policy-Hash', 'X-RPA-Run']);
    const parsed = parseConnectRequest(req.path.split('?')[1], req.headers);
    expect(parsed).toEqual({ target: { pool: 'finance' }, waitMs: 5000, policyHash: 'c'.repeat(64), run });
    expect(parsed.clientKey).toBe(KEY);
    expect(JSON.stringify(parsed)).not.toContain(KEY);
    expect(inspect(parsed)).not.toContain(KEY);
    const byName = controlConnectRequest({ machine: 'BOTPC-01', clientKey: KEY, run });
    expect(byName.path).toBe('/v1/connect?machine=BOTPC-01');
    expect(byName.headers).not.toHaveProperty('X-RPA-Policy-Hash');
  });

  it('refuses to build what the service would refuse, without naming the key', () => {
    const run: ControlRunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
    expect(outcome(() => controlConnectRequest({ machine: 'a', pool: 'b', clientKey: KEY, run }))).toEqual({ error: { code: 'invalid_message', field: 'target' } });
    expect(outcome(() => controlConnectRequest({ pool: 'finance', waitMs: 3_600_001, clientKey: KEY, run }))).toEqual({ error: { code: 'invalid_message', field: 'waitMs' } });
    expect(outcome(() => controlConnectRequest({ pool: 'finance', clientKey: 'short-key', run }))).toEqual({ error: { code: 'unauthorized', field: 'authorization' } });
    expect(outcome(() => encodeRunMetadata({ ...run, mode: 'no pe' }))).toEqual({ error: { code: 'invalid_message', field: 'mode' } });
    try {
      controlConnectRequest({ pool: 'finance', clientKey: 'short-key', run });
    } catch (e) {
      expect((e as Error).message).not.toContain('short-key');
    }
  });

  it('verifies a signature a software P-256 key made over the text the protocol fixes, with the key as text or object', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const text = controlSignedText('machine', { audience: 'rpa.example.com:443', machineId: 'm1', nonce: 'a'.repeat(64) });
    expect(text).toBe(`rpa-control/1\nmachine\nrpa.example.com:443\nm1\n${'a'.repeat(64)}`);
    const signature = sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    expect(verifyControlSignature(key, text, signature)).toBe(true);
    expect(verifyControlSignature(controlPublicKeyObject(key)!, text, signature)).toBe(true);
    expect(verifyControlSignature(key, `${text}x`, signature)).toBe(false);
    expect(verifyControlSignature('not a key', text, signature)).toBe(false);
    expect(verifyControlSignature(generateKeyPairSync('ec', { namedCurve: 'SM2' }).publicKey, text, signature)).toBe(false);
  });

  it('has no section of constants.json it does not read, and samples both ways for every format', () => {
    expect(Object.keys(k).sort()).toEqual([
      'auditLimits', 'botNameRefused', 'bytes', 'description', 'enums', 'errors', 'failureKinds', 'formats', 'headers', 'limits',
      'machineCloses', 'machineSide', 'paths', 'protocol', 'purposes', 'queueItemStatuses', 'queueLimits', 'queueNext', 'queueOutcomes',
      'secretPrefixes',
    ]);
    for (const [name, f] of Object.entries(k.formats)) {
      expect(f.accept.length, `${name} accept`).toBeGreaterThan(0);
      expect(f.refuse.length, `${name} refuse`).toBeGreaterThan(0);
    }
    for (const section of ['limits', 'queueNext', 'queueLimits', 'auditLimits', 'bytes', 'machineCloses']) {
      for (const [name, v] of Object.entries(k[section] as Record<string, unknown>)) expect(Number.isInteger(v) && (v as number) > 0, `${section}.${name}`).toBe(true);
    }
  });

  it('exports only a worker\'s limits from the engine, each the protocol\'s value', () => {
    expect(Object.hasOwn(engine, 'CONTROL_LIMITS')).toBe(false);
    for (const [name, v] of Object.entries(CONTROL_WORKER_LIMITS)) expect(v, name).toBe(CONTROL_LIMITS[name as keyof typeof CONTROL_LIMITS]);
    expect(CONTROL_WORKER_LIMITS).not.toHaveProperty('maxUnauthenticatedTotal');
    expect(CONTROL_WORKER_LIMITS).not.toHaveProperty('maxPreAuthMessageBytes');
  });

  it('keeps the enrollment token of a parsed enroll request out of JSON, logs and copies', () => {
    for (const c of read('enroll-request.json').cases.filter((x) => (x.expect as { value?: unknown }).value)) {
      const token = (c.message as { token: string }).token;
      const req = parseEnrollRequest(textOf(c));
      expect(req.token).toBe(token);
      expect(Object.keys(req)).not.toContain('token');
      expect(JSON.stringify(req)).not.toContain(token);
      expect(inspect(req, { depth: 5 })).not.toContain(token);
      expect({ ...req }).not.toHaveProperty('token');
    }
  });

  it('takes the stage flag as a boolean only; without it a message is read as before authentication', () => {
    const auth = JSON.stringify((read('from-machine.json').cases.find((c) => (c.message as { type?: string } | undefined)?.type === 'auth' && (c.expect as { value?: unknown }).value))!.message);
    for (const flag of [null, 0, 1, '', 'yes', 'true', 'BOTPC-01', {}, []]) {
      expect(() => parseMachineMessage(auth, { authenticated: flag as unknown as boolean }), JSON.stringify(flag)).toThrow(TypeError);
    }
    expect(parseMachineMessage(auth).type).toBe('auth');
    expect(parseMachineMessage(auth, {}).type).toBe('auth');
    expect(outcome(() => parseMachineMessage(auth, { authenticated: true }))).toEqual({ error: { code: 'invalid_message', field: 'type' } });
  });

  it('cannot build a resume, which version 1 refuses', () => {
    const run: ControlRunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
    const withResume = { pool: 'finance', resume: 'a'.repeat(32), clientKey: KEY, run } as ControlConnectOptions;
    expect(outcome(() => controlConnectRequest(withResume))).toEqual({ error: { code: 'invalid_message', field: 'resume' } });
  });

  it('builds the queue and item paths that parseQueuePath and parseItemPath read back, for every one the fixtures accept', () => {
    for (const c of read('queue/path.json').cases) {
      const v = (c.expect as { value?: { queue: string; action: 'next' | 'items' } }).value;
      if (v) expect(queuePath(v.queue, v.action)).toBe(c.path);
    }
    expect(queuePath('invoices')).toBe('/v1/queues/invoices/next');
    for (const bad of ['a/b', '_q', 'q'.repeat(64), '', 'in%76oices', 'a b']) expect(outcome(() => queuePath(bad))).toEqual({ error: { code: 'invalid_message', field: 'queue' } });
    expect(outcome(() => queuePath('invoices', 'watch' as 'next'))).toEqual({ error: { code: 'invalid_message', field: 'action' } });
    for (const c of read('queue/item-path.json').cases) {
      const v = (c.expect as { value?: { id: string; action: 'complete' | 'extend' | 'defer' } }).value;
      if (v) expect(itemPath(v.id, v.action)).toBe(c.path);
    }
    expect(outcome(() => itemPath('9.1', 'complete'))).toEqual({ error: { code: 'invalid_message', field: 'item' } });
    expect(outcome(() => itemPath('9001', 'release' as 'complete'))).toEqual({ error: { code: 'invalid_message', field: 'action' } });
  });

  it('reads a queue claim answer up to 16 MiB of UTF-8 bytes and refuses one byte more', () => {
    const limit = CONTROL_QUEUE_LIMITS.maxClaimAnswerBytes;
    expect(limit).toBe(16 * 1024 * 1024);
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `i${i}`, payload: { d: 'x'.repeat(260_000) }, attempt: 1 }));
    const answerOf = (bytes: number) => {
      const head = `${JSON.stringify({ items }).slice(0, -1)},"pad":"`;
      const tail = '"}';
      const room = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
      const text = head + 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) + tail;
      expect(Buffer.byteLength(text)).toBe(bytes);
      return text;
    };
    expect(parseQueueClaimAnswer(answerOf(limit)).items.length).toBe(50);
    expect(outcome(() => parseQueueClaimAnswer(answerOf(limit + 1)))).toEqual({ error: { code: 'too_large', field: '$' } });
  });

  it('reads a queue add up to 16 MiB of UTF-8 bytes in all and refuses one byte more', () => {
    const limit = CONTROL_QUEUE_LIMITS.maxAddBytes;
    expect(limit).toBe(16 * 1024 * 1024);
    const items = Array.from({ length: 64 }, () => ({ payload: { d: 'x'.repeat(262_000) } }));
    const addOf = (bytes: number) => {
      const head = `${JSON.stringify({ items }).slice(0, -1)},"pad":"`;
      const room = bytes - Buffer.byteLength(head) - 2;
      const text = `${head}${'é'.repeat(Math.floor(room / 2))}${'x'.repeat(room % 2)}"}`;
      expect(Buffer.byteLength(text)).toBe(bytes);
      return text;
    };
    expect(parseQueueAdd(addOf(limit)).items.length).toBe(64);
    expect(outcome(() => parseQueueAdd(addOf(limit + 1)))).toEqual({ error: { code: 'too_large', field: '$' } });
  });

  it('makes the JSON body of a refusal, and compares names without ASCII case only', () => {
    expect(parseControlErrorAnswer(controlErrorAnswer('no_free_machine', 'none'))).toEqual({ error: 'no_free_machine', message: 'none' });
    expect(controlNameKey('BOTPC-01')).toBe(controlNameKey('botpc-01'));
    expect(controlNameKey('K')).not.toBe('k');
  });
});

// ---- the fake RPA Control (test/fake-control.ts)

interface Answer { status: number; headers: Record<string, string>; body: string; socket: TLSSocket; frames: Frame[]; next: () => Promise<Frame> }

/** Opens the worker leg by hand: TLS (the fake's certificate), the upgrade, the answer's head, then frames as they come. */
function upgrade(control: FakeControl, path: string, headers: Record<string, string>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port: control.port, ca: control.ca, servername: 'localhost' }, () => {
      const key = newKey();
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${lines}\r\n`);
      let head = Buffer.alloc(0);
      const onHead = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        const [statusLine, ...rest] = head.subarray(0, end).toString('latin1').split('\r\n');
        const status = Number(statusLine.split(' ')[1]);
        const hs = Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
        const after = head.subarray(end + 4);
        if (status === 101) {
          socket.off('data', onHead);
          if (hs['sec-websocket-accept'] !== acceptKey(key)) reject(new Error('bad accept'));
          const frames: Frame[] = [];
          const waiting: ((f: Frame) => void)[] = [];
          const reader = new FrameReader(false, MAX_MESSAGE_BYTES);
          const onData = (c: Buffer) => {
            for (const f of reader.push(c)) {
              const w = waiting.shift();
              if (w) w(f); else frames.push(f);
            }
          };
          socket.on('data', onData);
          const next = () => new Promise<Frame>((r) => { const f = frames.shift(); if (f) r(f); else waiting.push(r); });
          resolve({ status, headers: hs, body: '', socket, frames, next });
          if (after.length) onData(after);
          return;
        }
        const length = Number(hs['content-length'] ?? 0);
        if (after.length < length) return;
        socket.off('data', onHead);
        socket.destroy();
        resolve({ status, headers: hs, body: after.subarray(0, length).toString('utf8'), socket, frames: [], next: () => Promise.reject(new Error('refused')) });
      };
      socket.on('data', onHead);
    });
    socket.once('error', reject);
  });
}

/** The next frame that is not a ping. */
async function nextMessage(a: Answer): Promise<Frame> {
  for (;;) {
    const f = await a.next();
    if (f.opcode !== OPCODE.ping) return f;
  }
}

const closeOf = (f: Frame) => ({ code: f.payload.readUInt16BE(0), reason: f.payload.subarray(2).toString('utf8') });

/** One JSON-RPC call through an open channel. */
async function call(a: Answer, id: number, method: string, params: unknown): Promise<{ result?: unknown; error?: { code: number } }> {
  a.socket.write(encodeFrame(OPCODE.text, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params })), true));
  const f = await nextMessage(a);
  return JSON.parse(f.payload.toString('utf8')) as { result?: unknown; error?: { code: number } };
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return check();
};

describe('the fake RPA Control', () => {
  const run: ControlRunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
  let control: FakeControl | undefined;
  const runners: FakeRunner[] = [];
  const sockets: TLSSocket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await control?.close();
    control = undefined;
    for (const r of runners.splice(0)) await r.close();
  });
  const startWith = async (opts: Partial<FakeControlOptions> = {}, count = 1) => {
    const list = [];
    for (let i = 0; i < count; i++) {
      const runner = await FakeRunner.start();
      runners.push(runner);
      list.push(runner);
    }
    control = await FakeControl.start({ machines: list.map((runner, i) => ({ name: `BOTPC-0${i + 1}`, pool: 'finance', runner })), ...opts });
    return { runner: list[0], runners: list, control };
  };
  const connect = async (c: FakeControl, q: Omit<ControlConnectOptions, 'clientKey' | 'run'> & { clientKey?: string }) => {
    const req = controlConnectRequest({ clientKey: c.clientKey, run, ...q });
    const a = await upgrade(c, req.path, req.headers);
    sockets.push(a.socket);
    return a;
  };
  const ready = async (a: Answer) => parseControlWorkerMessage((await nextMessage(a)).payload.toString('utf8'));

  it('answers 101 at once, sends ready with the machine and channel, then carries messages to the runner', async () => {
    const { control: c, runner } = await startWith({ features: ['later-thing'] });
    const a = await connect(c, { pool: 'FINANCE', policyHash: 'c'.repeat(64) });
    expect(a.status).toBe(101);
    expect(a.headers).not.toHaveProperty('x-rpa-machine');
    const r = await ready(a);
    expect(r).toEqual({ type: 'ready', machine: 'BOTPC-01', channel: c.channels[0].channel, features: ['later-thing'] });
    expect(c.requests).toEqual([{ target: { pool: 'FINANCE' }, waitMs: 300_000, policyHash: 'c'.repeat(64), run }]);
    expect((await call(a, 1, 'hello', {})).result).toMatchObject({ protocol: 1 });
    expect(runner.methods()).toEqual(['hello']);
  });

  it('pings a waiting worker, and gives it the machine once that is freed', async () => {
    const { control: c, runner } = await startWith({ pingMs: 30 });
    runner.holdLock();
    const a = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(a.status).toBe(101);
    expect((await a.next()).opcode).toBe(OPCODE.ping);
    runner.expireRun();
    expect((await ready(a)).machine).toBe('BOTPC-01');
  });

  it('closes a wait that runs out with no_free_machine (4503)', async () => {
    const { control: c, runner } = await startWith();
    runner.holdLock();
    const a = await connect(c, { pool: 'finance', waitMs: 100 });
    const f = await nextMessage(a);
    expect(f.opcode).toBe(OPCODE.close);
    expect(closeOf(f)).toEqual({ code: 4503, reason: 'no_free_machine' });
  });

  it('serves the line first come first served, and a worker that leaves the line is removed before any open', async () => {
    const { control: c, runner } = await startWith();
    runner.holdLock();
    const first = await connect(c, { pool: 'finance', waitMs: 5000 });
    const gone = await connect(c, { pool: 'finance', waitMs: 5000 });
    const second = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(await until(() => c.waiting === 3)).toBe(true);
    gone.socket.destroy();
    expect(await until(() => c.waiting === 2)).toBe(true);
    runner.expireRun();
    expect((await ready(first)).machine).toBe('BOTPC-01');
    expect(c.opens).toEqual(['BOTPC-01']);
    first.socket.destroy();
    expect((await ready(second)).machine).toBe('BOTPC-01');
    expect(c.opens).toEqual(['BOTPC-01', 'BOTPC-01']);
  });

  it('skips a machine that does not open, puts the waiter back at the head, and gives it the next machine', async () => {
    const { control: c, runners: rs } = await startWith({ openTimeoutMs: 100, heartbeatMs: 60_000 }, 2);
    c['machines'][0].dead = true;
    const a = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect((await ready(a)).machine).toBe('BOTPC-02');
    expect(c.opens).toEqual(['BOTPC-01', 'BOTPC-02']);
    expect(rs[1].tcpConnections).toBe(1);
    // BOTPC-01 stays skipped until its next heartbeat; with only it left, the wait runs out.
    const b = await connect(c, { machine: 'BOTPC-01', waitMs: 300 });
    expect(closeOf(await nextMessage(b))).toEqual({ code: 4503, reason: 'no_free_machine' });
    expect(c.opens).toEqual(['BOTPC-01', 'BOTPC-02']);
  });

  it('frees the machine when the worker closes while its runner is being opened', async () => {
    const { control: c } = await startWith({ openTimeoutMs: 200, heartbeatMs: 60_000 });
    c['machines'][0].dead = true;
    const a = await connect(c, { machine: 'BOTPC-01', waitMs: 5000 });
    expect(await until(() => c.opens.length === 1)).toBe(true);
    a.socket.destroy();
    await new Promise((r) => setTimeout(r, 300));
    expect(c['reserved'].size).toBe(0);
  });

  it('frees the machine when the worker leaves while its runner is still opening, and offers it to the next worker', async () => {
    const { control: c, runner } = await startWith({ heartbeatMs: 60_000 });
    c['machines'][0].openDelayMs = 200;
    const a = await connect(c, { machine: 'BOTPC-01', waitMs: 5000 });
    expect(await until(() => c.opens.length === 1)).toBe(true);
    a.socket.destroy();
    // The runner opens after the worker left: the fake closes it and ends the reservation.
    expect(await until(() => runner.tcpConnections === 1)).toBe(true);
    expect(await until(() => c['reserved'].size === 0)).toBe(true);
    const b = await connect(c, { machine: 'BOTPC-01', waitMs: 2000 });
    expect((await ready(b)).machine).toBe('BOTPC-01');
    expect(c.opens).toEqual(['BOTPC-01', 'BOTPC-01']);
  });

  it('puts a waiter whose machine did not open back at the head of the line, ahead of later waiters', async () => {
    const { control: c, runners: rs } = await startWith({ openTimeoutMs: 150, heartbeatMs: 60_000 }, 2);
    c['machines'][0].dead = true;
    rs[1].holdLock();
    const first = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(await until(() => c.opens.length === 1)).toBe(true);
    const later = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(await until(() => c.waiting === 2)).toBe(true);
    rs[1].expireRun();
    expect((await ready(first)).machine).toBe('BOTPC-02');
    expect(c.waiting).toBe(1);
    later.socket.destroy();
  });

  it('takes a machine name in any ASCII case, and refuses a pool the client key does not reach', async () => {
    const { control: c } = await startWith();
    const a = await connect(c, { machine: 'botpc-01' });
    expect((await ready(a)).machine).toBe('BOTPC-01');
    await control!.close();
    const runner = await FakeRunner.start();
    runners.push(runner);
    control = await FakeControl.start({ machines: [{ name: 'BOTPC-09', pool: 'finance', runner }], pools: ['hr'] });
    const refused = await connect(control, { pool: 'finance' });
    expect({ status: refused.status, body: parseControlErrorAnswer(refused.body).error }).toEqual({ status: 403, body: 'forbidden' });
  });

  it('closes the worker with 1001 when the machine\'s side goes away', async () => {
    const { control: c, runner } = await startWith();
    const a = await connect(c, { pool: 'finance' });
    await ready(a);
    runner.dropConnections();
    expect(closeOf(await nextMessage(a))).toEqual({ code: 1001, reason: '' });
  });

  it('tears the channel down on either side and offers the machine again; a peer\'s close code is never forwarded', async () => {
    const { control: c, runner } = await startWith();
    const a = await connect(c, { pool: 'finance' });
    await ready(a);
    a.socket.write(encodeFrame(OPCODE.close, Buffer.from([0x0f, 0xa0]), true));
    expect(await until(() => runner.tcpConnections === 1 && c['reserved'].size === 0)).toBe(true);
    // What the runner got: the fake's own close (1001), not the worker's 4000.
    const sent = Buffer.concat(runner.bytes[0]);
    const runnerFrames = new FrameReader(true, MAX_MESSAGE_BYTES).push(sent.subarray(sent.indexOf('\r\n\r\n') + 4));
    expect(runnerFrames.filter((f) => f.opcode === OPCODE.close).map(closeOf)).toEqual([{ code: 1001, reason: '' }]);
    const b = await connect(c, { pool: 'finance' });
    expect((await ready(b)).machine).toBe('BOTPC-01');
    expect(c.channels.length).toBe(2);
    expect(c.channels[0].channel).not.toBe(c.channels[1].channel);
  });

  it('a worker that closes with runner_busy (4423) makes the fake skip the machine until its next heartbeat', async () => {
    const { control: c } = await startWith({ heartbeatMs: 400 });
    const a = await connect(c, { pool: 'finance' });
    await ready(a);
    a.socket.write(encodeFrame(OPCODE.close, Buffer.from([0x11, 0x47, ...Buffer.from('runner_busy')]), true));
    expect(await until(() => c['skipped'].size === 1)).toBe(true);
    const b = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect((await ready(b)).machine).toBe('BOTPC-01');
  });

  it('refuses as the protocol says, the key first', async () => {
    const { control: c, runner } = await startWith({ requirePolicy: true, notLeaderTimes: 1 });
    const answer = async (q: Omit<ControlConnectOptions, 'run'>) => {
      const a = await connect(c, q);
      return { status: a.status, retryAfter: a.headers['retry-after'], ...(a.body ? { body: parseControlErrorAnswer(a.body).error } : {}) };
    };
    expect(await answer({ pool: 'finance', clientKey: c.clientKey, policyHash: 'c'.repeat(64) })).toEqual({ status: 503, retryAfter: '1', body: 'not_leader' });
    expect(await answer({ pool: 'finance', clientKey: OTHER_KEY, policyHash: 'c'.repeat(64) })).toMatchObject({ status: 401, body: 'unauthorized' });
    expect(await answer({ pool: 'finance', clientKey: c.clientKey })).toMatchObject({ status: 403, body: 'policy_invalid' });
    expect(await answer({ machine: 'OTHER', clientKey: c.clientKey, policyHash: 'c'.repeat(64) })).toMatchObject({ status: 403, body: 'forbidden' });
    // The engine cannot build a resume (version 1 refuses it); a hand-made one gets 400.
    const resumeHeaders = controlConnectRequest({ pool: 'finance', clientKey: c.clientKey, policyHash: 'c'.repeat(64), run }).headers;
    const resumed = await upgrade(c, `/v1/connect?resume=${'a'.repeat(32)}`, resumeHeaders);
    expect({ status: resumed.status, body: parseControlErrorAnswer(resumed.body).error }).toEqual({ status: 400, body: 'invalid_message' });
    runner.holdLock();
    expect(await answer({ pool: 'finance', waitMs: 0, clientKey: c.clientKey, policyHash: 'c'.repeat(64) })).toMatchObject({ status: 409, body: 'no_free_machine' });
    c.revoke('botpc-01');
    expect(await answer({ machine: 'BOTPC-01', clientKey: c.clientKey, policyHash: 'c'.repeat(64) })).toMatchObject({ status: 410, body: 'machine_revoked' });
    // A wrong but well-formed key with a broken request: 401, not 400 (the key is looked up first).
    const broken = await upgrade(c, '/v1/connect?pool=-x&waitMs=x', { Authorization: `Bearer ${OTHER_KEY}` });
    expect(broken.status).toBe(401);
    expect(runner.tcpConnections).toBe(0);
    for (const r of c.refusals) expect(r.code).toMatch(/^[a-z_]+$/);
  });

  it('caps the connects of one key waiting at once with rate_limited and Retry-After', async () => {
    const { control: c, runner } = await startWith({ maxWaiting: 1 });
    runner.holdLock();
    await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(await until(() => c.waiting === 1)).toBe(true);
    const a = await connect(c, { pool: 'finance', waitMs: 5000 });
    expect(a.status).toBe(429);
    expect(a.headers['retry-after']).toBe('1');
    expect(parseControlErrorAnswer(a.body).error).toBe('rate_limited');
  });

  it('closes a worker waiting for a machine that an admin revokes with machine_revoked (4410)', async () => {
    const { control: c, runner } = await startWith();
    runner.holdLock();
    const a = await connect(c, { machine: 'BOTPC-01', waitMs: 5000 });
    expect(await until(() => c.waiting === 1)).toBe(true);
    c.revoke('BOTPC-01');
    expect(closeOf(await nextMessage(a))).toEqual({ code: 4410, reason: 'machine_revoked' });
  });
});
