// The rpa-control/1 contract in the engine: every fixture in images/control/protocol/fixtures gives what it says, as it
// does in RPA Control (Node) and the RPA Supervisor (C#); and the fake RPA Control the transport tests use speaks it.
import { generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTROL_ERRORS, CONTROL_FAILURE_KINDS, CONTROL_HEADERS, CONTROL_LIMITS, CONTROL_PATHS, CONTROL_PROTOCOL, CONTROL_QUEUE_ITEM_STATUSES,
  CONTROL_AUDIT_LIMITS, CONTROL_QUEUE_LIMITS, CONTROL_QUEUE_NEXT, CONTROL_SECRET_PREFIXES, connectRequest, controlErrorAnswer, controlSecretHash,
  controlSignedText, ControlProtocolError, encodeRunMetadata, parseConnectAnswer, parseConnectRequest, parseDataRequest, parseEnrollAnswer,
  parseControlSecret, parseEnrollRequest, parseErrorAnswer, parseMachineMessage, parseRunMetadata, parseServiceMessage, verifyControlSignature, type RunMetadata,
} from '../src/desktop/control-protocol.js';
import { MAX_MESSAGE_BYTES } from '../src/desktop/client.js';
import { acceptKey, encodeFrame, FrameReader, newKey, OPCODE } from '../src/desktop/ws.js';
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
  'from-machine.json': (c) => outcome(() => parseMachineMessage(textOf(c))),
  'run-metadata.json': (c) => outcome(() => parseRunMetadata(textOf(c))),
  'connect-request.json': (c) => outcome(() => parseConnectRequest(c.query as string, headersOf(c))),
  'connect-answer.json': (c) => outcome(() => parseConnectAnswer(headersOf(c))),
  'data-request.json': (c) => outcome(() => parseDataRequest(c.path as string, headersOf(c))),
  'enroll-request.json': (c) => outcome(() => parseEnrollRequest(textOf(c))),
  'enroll-answer.json': (c) => outcome(() => parseEnrollAnswer(textOf(c))),
  'error-answer.json': (c) => outcome(() => parseErrorAnswer(textOf(c))),
  'secrets.json': (c) => outcome(() => controlSecretHash(parseControlSecret(c.kind as string, c.secret as string))),
  'signatures.json': (c) => {
    const text = outcome(() => controlSignedText(c.purpose as string, c.fields as Record<string, string>)) as { value?: string; error?: unknown };
    if (text.error) return text;
    return { text: text.value, valid: verifyControlSignature(c.publicKey as string, text.value!, c.signature as string) };
  },
};

const KEY = `rpa_ck_${'A'.repeat(43)}`;
const OTHER_KEY = `rpa_ck_${'Q'.repeat(42)}A`;
const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json') && f !== 'constants.json').sort();

describe('rpa-control/1 fixtures', () => {
  it('every fixture file has a runner, and every runner a file', () => {
    expect(files).toEqual(Object.keys(RUNNERS).sort());
  });
  for (const file of files) {
    describe(file, () => {
      for (const c of read(file).cases) it(c.name, () => expect(RUNNERS[file](c)).toEqual(c.expect));
    });
  }
});

describe('rpa-control/1 constants and builders', () => {
  it('are the ones constants.json fixes; data messages have the runner client\'s own limit', () => {
    const k = read('constants.json');
    expect(CONTROL_PROTOCOL).toBe(k.protocol);
    expect(CONTROL_HEADERS).toEqual(k.headers);
    expect(CONTROL_PATHS).toEqual(k.paths);
    expect(CONTROL_LIMITS).toEqual(k.limits);
    expect(CONTROL_ERRORS).toEqual(k.errors);
    expect(CONTROL_SECRET_PREFIXES).toEqual(k.secretPrefixes);
    expect(CONTROL_QUEUE_ITEM_STATUSES).toEqual(k.queueItemStatuses);
    expect(CONTROL_FAILURE_KINDS).toEqual(k.failureKinds);
    expect(CONTROL_QUEUE_NEXT).toEqual(k.queueNext);
    expect(CONTROL_QUEUE_LIMITS).toEqual(k.queueLimits);
    expect(CONTROL_AUDIT_LIMITS).toEqual(k.auditLimits);
    expect(CONTROL_LIMITS.maxDataMessageBytes).toBe(MAX_MESSAGE_BYTES);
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

  it('builds the worker\'s request so that the service reads back what was meant', () => {
    const run: RunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', bot: 'Invoice export', version: 2, hash: 'b'.repeat(64) };
    const req = connectRequest({ pool: 'finance', waitMs: 5000, clientKey: KEY, policyHash: 'c'.repeat(64), run });
    expect(req.path).toBe('/v1/connect?pool=finance&waitMs=5000');
    expect(Object.keys(req.headers)).toEqual(['Authorization', 'X-RPA-Policy-Hash', 'X-RPA-Run']);
    expect(parseConnectRequest(req.path.split('?')[1], req.headers)).toEqual({
      target: { pool: 'finance' }, waitMs: 5000, clientKey: KEY, policyHash: 'c'.repeat(64), run,
    });
    const byName = connectRequest({ machine: 'BOTPC-01', clientKey: KEY, run });
    expect(byName.path).toBe('/v1/connect?machine=BOTPC-01');
    expect(byName.headers).not.toHaveProperty('X-RPA-Policy-Hash');
  });

  it('refuses to build what the service would refuse, without naming the key', () => {
    const run: RunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
    const refused = (fn: () => unknown) => outcome(fn);
    expect(refused(() => connectRequest({ machine: 'a', pool: 'b', clientKey: KEY, run }))).toEqual({ error: { code: 'invalid_message', field: 'target' } });
    expect(refused(() => connectRequest({ pool: 'finance', waitMs: 3_600_001, clientKey: KEY, run }))).toEqual({ error: { code: 'invalid_message', field: 'waitMs' } });
    expect(refused(() => connectRequest({ pool: 'finance', clientKey: 'short-key', run }))).toEqual({ error: { code: 'unauthorized', field: 'authorization' } });
    expect(refused(() => encodeRunMetadata({ ...run, mode: 'nope' as RunMetadata['mode'] }))).toEqual({ error: { code: 'invalid_message', field: 'mode' } });
    try {
      connectRequest({ pool: 'finance', clientKey: 'short-key', run });
    } catch (e) {
      expect((e as Error).message).not.toContain('short-key');
    }
  });

  it('verifies a signature a software P-256 key made over the text the protocol fixes', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const text = controlSignedText('machine', { machine: 'm1', nonce: 'a'.repeat(64) });
    expect(text).toBe(`rpa-control/1\nmachine\nm1\n${'a'.repeat(64)}`);
    const signature = sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    expect(verifyControlSignature(key, text, signature)).toBe(true);
    expect(verifyControlSignature(key, `${text}x`, signature)).toBe(false);
    expect(verifyControlSignature('not a key', text, signature)).toBe(false);
  });

  it('makes the JSON body of a refusal', () => {
    expect(parseErrorAnswer(controlErrorAnswer('no_free_machine', 'none'))).toEqual({ error: 'no_free_machine', message: 'none' });
  });
});

// ---- the fake RPA Control (test/fake-control.ts)

interface Answer { status: number; headers: Record<string, string>; body: string; socket: TLSSocket; rest: Buffer }

/** Opens the worker leg by hand: TLS (the fake's certificate), the upgrade, the answer's head. */
function upgrade(control: FakeControl, path: string, headers: Record<string, string>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port: control.port, ca: control.ca, servername: 'localhost' }, () => {
      const key = newKey();
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${lines}\r\n`);
      let head = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        const [statusLine, ...rest] = head.subarray(0, end).toString('latin1').split('\r\n');
        const status = Number(statusLine.split(' ')[1]);
        const hs = Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
        const after = head.subarray(end + 4);
        if (status === 101) {
          socket.off('data', onData);
          if (hs['sec-websocket-accept'] !== acceptKey(key)) reject(new Error('bad accept'));
          resolve({ status, headers: hs, body: '', socket, rest: after });
          return;
        }
        const length = Number(hs['content-length'] ?? 0);
        if (after.length < length) return;
        socket.off('data', onData);
        socket.destroy();
        resolve({ status, headers: hs, body: after.subarray(0, length).toString('utf8'), socket, rest: Buffer.alloc(0) });
      };
      socket.on('data', onData);
    });
    socket.once('error', reject);
  });
}

/** One JSON-RPC call through an open channel. */
function call(a: Answer, method: string, params: unknown): Promise<{ result?: unknown; error?: { code: number } }> {
  return new Promise((resolve) => {
    const reader = new FrameReader(false, MAX_MESSAGE_BYTES);
    const onData = (chunk: Buffer) => {
      for (const f of reader.push(chunk)) {
        if (f.opcode !== OPCODE.text) continue;
        a.socket.off('data', onData);
        resolve(JSON.parse(f.payload.toString('utf8')) as { result?: unknown; error?: { code: number } });
      }
    };
    a.socket.on('data', onData);
    if (a.rest.length) onData(a.rest);
    a.socket.write(encodeFrame(OPCODE.text, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })), true));
  });
}

describe('the fake RPA Control', () => {
  const run: RunMetadata = { workflowId: 'w1', executionId: '7', mode: 'run', hash: 'b'.repeat(64) };
  let control: FakeControl | undefined;
  const runners: FakeRunner[] = [];
  afterEach(async () => {
    await control?.close();
    control = undefined;
    for (const r of runners.splice(0)) await r.close();
  });
  const startWith = async (opts: Partial<FakeControlOptions> = {}) => {
    const runner = await FakeRunner.start();
    runners.push(runner);
    control = await FakeControl.start({ machines: [{ name: 'BOTPC-01', pool: 'finance', runner }], ...opts });
    return { runner, control };
  };

  it('answers the worker leg with the machine and channel headers and carries frames to the runner unchanged', async () => {
    const { control: c, runner } = await startWith();
    const req = connectRequest({ pool: 'finance', clientKey: c.clientKey, policyHash: 'c'.repeat(64), run });
    const a = await upgrade(c, req.path, req.headers);
    expect(a.status).toBe(101);
    const answer = parseConnectAnswer(a.headers);
    expect(answer.machine).toBe('BOTPC-01');
    expect(c.requests).toEqual([{ target: { pool: 'finance' }, waitMs: 300_000, clientKey: c.clientKey, policyHash: 'c'.repeat(64), run }]);
    expect(c.channels).toEqual([{ machine: 'BOTPC-01', channel: answer.channel }]);
    const hello = await call(a, 'hello', {});
    expect(hello.result).toMatchObject({ protocol: 1 });
    expect(runner.methods()).toEqual(['hello']);
    a.socket.destroy();
  });

  it('refuses as the protocol says: a wrong key, a missing policy hash, a revoked machine, no free machine, a replica that does not lead', async () => {
    const { control: c, runner } = await startWith({ requirePolicy: true, notLeaderTimes: 1 });
    const answer = async (q: Parameters<typeof connectRequest>[0]) => {
      const req = connectRequest(q);
      const a = await upgrade(c, req.path, req.headers);
      return { status: a.status, retryAfter: a.headers['retry-after'], ...(a.body ? { body: parseErrorAnswer(a.body).error } : {}) };
    };
    expect(await answer({ pool: 'finance', clientKey: c.clientKey, policyHash: 'c'.repeat(64), run })).toEqual({ status: 503, retryAfter: '1', body: 'not_leader' });
    expect(await answer({ pool: 'finance', clientKey: OTHER_KEY, policyHash: 'c'.repeat(64), run })).toMatchObject({ status: 401, body: 'unauthorized' });
    expect(await answer({ pool: 'finance', clientKey: c.clientKey, run })).toMatchObject({ status: 403, body: 'policy_invalid' });
    expect(await answer({ machine: 'OTHER', clientKey: c.clientKey, policyHash: 'c'.repeat(64), run })).toMatchObject({ status: 403, body: 'forbidden' });
    runner.holdLock();
    expect(await answer({ pool: 'finance', waitMs: 100, clientKey: c.clientKey, policyHash: 'c'.repeat(64), run })).toMatchObject({ status: 409, body: 'no_free_machine' });
    c.revoke('BOTPC-01');
    expect(await answer({ machine: 'BOTPC-01', clientKey: c.clientKey, policyHash: 'c'.repeat(64), run })).toMatchObject({ status: 410, body: 'machine_revoked' });
    expect(runner.tcpConnections).toBe(0);
  });
});
