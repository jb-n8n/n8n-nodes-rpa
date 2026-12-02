// Desktop runs through RPA Control (the worker leg of rpa-control/1): the engine's transport against the fake service
// (fake-control.ts, in front of fake runners), and against a scripted service for what the fake never does (a close
// after ready, Retry-After forms, frames that break the rules). Also the frame rules of ws.ts and the cleaning of text
// a peer sends. No test sleeps: the transport's clock, timers and random source are injected where a wait matters.
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRunner } from '../src/desktop/client.js';
import {
  CONTROL_OUTCOME_UNKNOWN, CONTROL_TARGET_INVALID, CONTROL_URL_INVALID, ControlConnectError, ControlTransport, type ControlClock, type ControlEndpoint,
} from '../src/desktop/control-client.js';
import { CONTROL_BOT_NAME_REFUSED, CONTROL_LIMITS, controlErrorAnswer, controlReadyMessage, parseRunMetadata } from '../src/desktop/control-protocol.js';
import { peerText } from '../src/desktop/peer-text.js';
import { RunnerDisconnectedError, runnerError, RUNNER_ERROR_CODES } from '../src/desktop/protocol.js';
import { DEFAULT_CONTROL_LEASE_MS, DESKTOP_ONE_CONNECTION, runDesktopTask, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { acceptKey, encodeFrame, FrameReader, MAX_FRAGMENTS, OPCODE, WS_CLOSE, WsProtocolError } from '../src/desktop/ws.js';
import { scriptHash, signScript } from '../src/sign.js';
import type { DesktopLocator } from '../src/types.js';
import { FakeControl, type FakeControlMachine } from './fake-control.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner } from './fake-runner.js';
import { selfSignedCert } from './fake-runner-cert.js';

const ch = (code: number) => String.fromCharCode(code);
const ESC = ch(0x1b);
const RLO = ch(0x202e);
const BELL = ch(0x07);

// ---- frames

/** A frame with FIN as given (encodeFrame always sets it). */
function frame(opcode: number, payload: Buffer, fin: boolean, mask = false): Buffer {
  const f = encodeFrame(opcode, payload, mask);
  if (!fin) f[0] &= 0x7f;
  return f;
}
const thrown = (fn: () => unknown): WsProtocolError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof WsProtocolError) return e;
    throw e;
  }
  throw new Error('expected a WsProtocolError');
};

describe('WebSocket frame rules of a received message', () => {
  const fragments = (n: number) => Buffer.concat([
    frame(OPCODE.text, Buffer.from('a'), false),
    ...Array.from({ length: n - 2 }, () => frame(OPCODE.continuation, Buffer.from('a'), false)),
    frame(OPCODE.continuation, Buffer.from('a'), true),
  ]);

  it('reads a message of at most 8,192 fragments and closes with 1009 at one more', () => {
    expect(MAX_FRAGMENTS).toBe(CONTROL_LIMITS.maxFragments);
    const [m] = new FrameReader(false, 1 << 20).push(fragments(MAX_FRAGMENTS));
    expect(m.payload.toString()).toBe('a'.repeat(MAX_FRAGMENTS));
    expect(thrown(() => new FrameReader(false, 1 << 20).push(fragments(MAX_FRAGMENTS + 1))).closeCode).toBe(WS_CLOSE.tooBig);
  });

  it('closes with 1002 at an empty fragment that is not the last; an empty last fragment ends the message', () => {
    const empty = Buffer.concat([frame(OPCODE.text, Buffer.from('ab'), false), frame(OPCODE.continuation, Buffer.alloc(0), false), frame(OPCODE.continuation, Buffer.from('c'), true)]);
    expect(thrown(() => new FrameReader(false, 100).push(empty)).closeCode).toBe(WS_CLOSE.protocolError);
    const last = Buffer.concat([frame(OPCODE.text, Buffer.from('ab'), false), frame(OPCODE.continuation, Buffer.alloc(0), true)]);
    expect(new FrameReader(false, 100).push(last)[0].payload.toString()).toBe('ab');
  });

  it('closes with 1002 at the header of a control frame over 125 bytes or fragmented, before its payload arrives', () => {
    const header = encodeFrame(OPCODE.ping, Buffer.alloc(126), false).subarray(0, 4);
    expect(thrown(() => new FrameReader(false, 1 << 20).push(header)).closeCode).toBe(WS_CLOSE.protocolError);
    expect(thrown(() => new FrameReader(false, 1 << 20).push(frame(OPCODE.ping, Buffer.from('x'), false))).message).toBe('invalid control frame');
  });

  it('closes with 1009 at the header of the fragment that would take the message over its limit', () => {
    const reader = new FrameReader(false, 10);
    expect(reader.push(frame(OPCODE.text, Buffer.alloc(6, 0x61), false))).toEqual([]);
    const header = frame(OPCODE.continuation, Buffer.alloc(5, 0x61), true).subarray(0, 2);
    expect(thrown(() => reader.push(header)).closeCode).toBe(WS_CLOSE.tooBig);
  });

  it('closes with 1002 at an opcode the protocol does not define', () => {
    expect(thrown(() => new FrameReader(false, 100).push(frame(0x3, Buffer.from('x'), true))).message).toBe('unknown opcode');
    expect(thrown(() => new FrameReader(false, 100).push(frame(0xb, Buffer.from('x'), true))).message).toBe('unknown opcode');
  });

  it('stops after the message a caller asks for and hands over the bytes after it', () => {
    const second = encodeFrame(OPCODE.text, Buffer.from('second'), false);
    const reader = new FrameReader(false, 100);
    const got = reader.push(Buffer.concat([encodeFrame(OPCODE.text, Buffer.from('first'), false), second]), (f) => f.opcode === OPCODE.text);
    expect(got.map((f) => f.payload.toString())).toEqual(['first']);
    expect(reader.drain()).toEqual(second);
  });
});

describe('text a peer sends, on its way into a message', () => {
  it('loses every character of the refused ranges, lone surrogates, and is cut', () => {
    for (const [from, to] of CONTROL_BOT_NAME_REFUSED) {
      for (const c of new Set([from, to, Math.floor((from + to) / 2)])) expect(peerText(`a${ch(c)}b`, 10), c.toString(16)).toBe('ab');
    }
    expect(peerText(`x${ch(0xd800)}y${ch(0xdc00)}`, 10)).toBe('xy');
    expect(peerText('abcdef', 3)).toBe('abc');
    const pair = `${ch(0xd83d)}${ch(0xde00)}`;
    expect(peerText(`ab${pair}`, 3)).toBe('ab');
  });

  it('a runner\'s error message keeps its first line, cleaned and cut to 500 characters', () => {
    const e = runnerError(RUNNER_ERROR_CODES.policy_refused, `bad${ESC}[31m${RLO}${BELL} app${'x'.repeat(2000)}\nsecond`);
    expect(e.message.startsWith('bad[31m app')).toBe(true);
    expect(e.message).toHaveLength(500);
    expect(e.message).not.toMatch(/[\x00-\x1f]/);
    expect(e.message.includes(RLO)).toBe(false);
  });
});

// ---- a run through the fake service

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const SIGN_IN = {
  surface: 'desktop', name: 'erp-orders', version: 3, app: { exe: 'ErpDemo.exe' },
  steps: [
    { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
    { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
    { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
  ],
};
const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });
const FINGERPRINT = 'f'.repeat(64);
const POLICY = 'e'.repeat(64);

let fakes: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0).reverse()) await f.close();
});
const track = <T extends { close(): Promise<void> }>(f: T): T => { fakes.push(f); return f; };

async function service(names: string[], more: Partial<Parameters<typeof FakeControl.start>[0]> = {}, machine: Partial<FakeControlMachine>[] = []) {
  const runners = await Promise.all(names.map(() => FakeRunner.start()));
  runners.forEach(track);
  const machines = names.map((name, i) => ({ name, pool: 'erp', runner: runners[i], ...(machine[i] ?? {}) }));
  const control = track(await FakeControl.start({ machines, heartbeatMs: 60_000, ...more }));
  return { control, runners };
}

const endpoint = (c: { url: string; clientKey: string; ca: string }, more: Partial<ControlEndpoint> = {}): ControlEndpoint => ({
  url: c.url, clientKey: c.clientKey, ca: c.ca, pool: 'erp', waitMs: 30_000, policyHash: POLICY,
  run: { workflowId: 'wf-7', executionId: '1234', keyFingerprint: FINGERPRINT }, ...more,
});

/** A clock that never waits: sleeps move its time and are recorded; timers fire only when a test fires them. */
function manualClock(random = 0) {
  let t = 1_000_000;
  const delays: number[] = [];
  const timers: { ms: number; fn: () => void; live: boolean }[] = [];
  const clock: ControlClock = {
    now: () => t,
    random: () => random,
    sleep: async (ms) => { delays.push(ms); t += ms; },
    setTimer: (fn, ms) => {
      const entry = { ms, fn, live: true };
      timers.push(entry);
      return () => { entry.live = false; };
    },
  };
  return { clock, delays, timers };
}

function run(more: Partial<DesktopTaskInput>): Promise<DesktopTaskResult> {
  return runDesktopTask({ script: SIGN_IN, trust: signed(SIGN_IN), vars: { user: DEMO_USER, password: DEMO_PASSWORD }, defaultStepTimeoutMs: 2000, ...more });
}
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};

describe('a desktop run through RPA Control', () => {
  it('runs on the machine RPA Control made ready, names it, holds a 60 s lease and declares the run', async () => {
    const { control, runners } = await service(['win-01']);
    const r = await run({ control: endpoint(control) });
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r).toMatchObject({ machine: 'win-01', channel: control.channels[0].channel });
    expect(runners[0].requests.find((q) => q.method === 'run.begin')?.params.leaseMs).toBe(DEFAULT_CONTROL_LEASE_MS);
    expect(DEFAULT_CONTROL_LEASE_MS).toBe(60_000);
    const [req] = control.requests;
    expect(req.target).toEqual({ pool: 'erp' });
    expect(req.policyHash).toBe(POLICY);
    expect(req.waitMs).toBeLessThanOrEqual(30_000);
    expect(req.run).toEqual({ workflowId: 'wf-7', executionId: '1234', mode: 'run', bot: 'erp-orders', version: 3, hash: scriptHash(SIGN_IN), keyFingerprint: FINGERPRINT });
  });

  it('runs over the direct connection when the run names the runner, and names no machine', async () => {
    const runner = track(await FakeRunner.start());
    const r = await run({ runner: runner.endpoint });
    expect(r.ok).toBe(true);
    expect(r.machine).toBeUndefined();
    expect(runner.requests.find((q) => q.method === 'run.begin')?.params.leaseMs).toBe(30_000);
  });

  it('refuses a run that names both ways to a runner, or neither', async () => {
    const runner = track(await FakeRunner.start());
    const { control } = await service(['win-01']);
    for (const more of [{ runner: runner.endpoint, control: endpoint(control) }, {}]) {
      expect(failed(await run(more))).toMatchObject({ code: 'runner_unavailable', message: DESKTOP_ONE_CONNECTION, configError: true });
    }
    expect(control.requests).toHaveLength(0);
    expect(runner.tcpConnections).toBe(0);
  });

  it('declares no bot name the protocol would refuse, and runs', async () => {
    const { control } = await service(['win-01']);
    const doc = { ...SIGN_IN, name: `erp${BELL}orders` };
    expect((await run({ script: doc, trust: signed(doc), control: endpoint(control) })).ok).toBe(true);
    expect(control.requests[0].run.bot).toBeUndefined();
  });

  it('gives no_free_machine (HTTP 409 when RPA Control knows at once) as busy, typed, and does not connect again', async () => {
    const { control, runners } = await service(['win-01']);
    runners[0].holdLock();
    const r = failed(await run({ control: endpoint(control, { waitMs: 0 }) }));
    expect(r).toMatchObject({ code: 'busy', controlError: 'no_free_machine' });
    expect(r.message).toContain('pool "erp"');
    expect(control.refusals).toEqual([{ status: 409, code: 'no_free_machine' }]);
    expect(control.requests).toHaveLength(1);
  });

  it('gives no_free_machine as a close (4503) after the wait the same way', async () => {
    const { control, runners } = await service(['win-01']);
    runners[0].holdLock();
    const r = failed(await run({ control: endpoint(control, { waitMs: 200 }) }));
    expect(r).toMatchObject({ code: 'busy', controlError: 'no_free_machine' });
    expect(control.refusals).toEqual([{ close: 4503, code: 'no_free_machine' }]);
    expect(control.requests).toHaveLength(1);
  });

  it('gives machine_revoked, over HTTP (410) and as a close (4410) during the wait, and stops', async () => {
    const { control, runners } = await service(['win-01']);
    control.revoke('WIN-01');
    const r1 = failed(await run({ control: endpoint(control, { pool: undefined, machine: 'win-01' }) }));
    expect(r1).toMatchObject({ code: 'runner_unavailable', controlError: 'machine_revoked' });
    expect(r1.message).toContain('machine "win-01"');

    const { control: c2, runners: r2 } = await service(['win-02']);
    r2[0].holdLock();
    const pending = run({ control: endpoint(c2, { pool: undefined, machine: 'win-02' }) });
    await vi.waitFor(() => expect(c2.waiting).toBe(1));
    c2.revoke('win-02');
    expect(failed(await pending)).toMatchObject({ code: 'runner_unavailable', controlError: 'machine_revoked' });
    expect(c2.refusals).toEqual([{ close: 4410, code: 'machine_revoked' }]);
    expect(c2.requests).toHaveLength(1);
    expect(runners[0].tcpConnections).toBe(0);
  });

  it('closes with runner_busy when the runner refuses run.begin as busy, backs off and runs on the next machine', async () => {
    const { control, runners } = await service(['win-01', 'win-02']);
    runners[0].errorFor['run.begin'] = { code: RUNNER_ERROR_CODES.runner_busy, message: 'another run holds the runner' };
    const { clock, delays } = manualClock(0.5);
    const r = await run({ control: endpoint(control), controlClock: clock });
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r.machine).toBe('win-02');
    // The fake skips a machine only after a close with 4423 from the worker.
    expect(control.opens).toEqual(['win-01', 'win-02']);
    expect(runners[0].methods()).toEqual(['hello', 'run.begin']);
    expect(delays).toEqual([500]);
    expect(control.requests).toHaveLength(2);
  });

  it('does not connect again when the connection closes during the run: the outcome is unknown', async () => {
    const { control, runners } = await service(['win-01']);
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      if (items.some((q) => q.method === 'act')) runners[0].dropConnections();
      return n;
    };
    const r = failed(await run({ control: endpoint(control) }));
    expect(r.code).toBe('runner_unavailable');
    expect(r.message).toContain(CONTROL_OUTCOME_UNKNOWN);
    expect(r.machine).toBe('win-01');
    expect(control.requests).toHaveLength(1);
    expect(control.channels).toHaveLength(1);
  });

  it('backs off from 503 not_leader with Retry-After as the floor, then connects', async () => {
    const { control } = await service(['win-01'], { notLeaderTimes: 2 });
    const { clock, delays } = manualClock(0);
    const t = new ControlTransport(endpoint(control), { hash: 'a'.repeat(64) }, clock);
    const client = await connectRunner(t, { timeoutMs: 60_000 });
    expect(delays).toEqual([1000, 1000]);
    expect(t.ready?.machine).toBe('win-01');
    expect((await client.hello()).protocol).toBe(1);
    await client.close();
  });

  it('backs off from 429 rate_limited and gives up when the next wait would pass the run\'s time', async () => {
    const { control } = await service(['win-01'], { maxWaiting: 0 });
    const { clock, delays } = manualClock(0.5);
    const t = new ControlTransport(endpoint(control), { hash: 'a'.repeat(64) }, clock);
    const err = await t.open({ timeoutMs: 5_000 }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ControlConnectError);
    expect((err as ControlConnectError).code).toBe('rate_limited');
    // Attempt 0 and 1: jitter under the 1 s floor; attempt 2: 2 s; attempt 3 would end at 8 s, past 5 s.
    expect(delays).toEqual([1000, 1000, 2000]);
    expect((err as Error).message).toContain('Gave up after 4 attempts');
  });

  it('stops at unauthorized and never puts the client key in a message or a printed object', async () => {
    const { control } = await service(['win-01']);
    const wrong = `rpa_ck_${'Q'.repeat(43)}`;
    const r = failed(await run({ control: endpoint(control, { clientKey: wrong }) }));
    expect(r).toMatchObject({ code: 'runner_unavailable', controlError: 'unauthorized', configError: true });
    expect(control.refusals).toEqual([{ status: 401, code: 'unauthorized' }]);
    const bad = failed(await run({ control: endpoint(control, { url: `https://localhost:${control.port}/${control.clientKey}` }) }));
    expect(bad.message).toBe(CONTROL_URL_INVALID);
    const t = new ControlTransport(endpoint(control), { hash: 'a'.repeat(64) });
    for (const text of [JSON.stringify(r), JSON.stringify(bad), inspect(t, { depth: 5, showHidden: true }), JSON.stringify(t)]) {
      expect(text).not.toContain(wrong);
      expect(text).not.toContain(control.clientKey);
      expect(text).not.toContain('rpa_ck_');
    }
  });

  it('refuses a target that is not exactly one machine or pool before connecting', async () => {
    const { control } = await service(['win-01']);
    const r = failed(await run({ control: endpoint(control, { machine: 'win-01' }) }));
    expect(r).toMatchObject({ message: CONTROL_TARGET_INVALID, configError: true });
    expect(control.requests).toHaveLength(0);
  });
});

// ---- a scripted service, for what the fake does not do

interface Upgrade { req: IncomingMessage; socket: Duplex; n: number }
const CHANNEL = '0123456789abcdef0123456789abcdef';
const READY = controlReadyMessage({ machine: 'win-01', channel: CHANNEL });

async function scripted(handle: (u: Upgrade) => void) {
  const cert = selfSignedCert('localhost');
  const upgrades: IncomingMessage[] = [];
  const sockets = new Set<Duplex>();
  const server: Server = createHttpsServer({ key: cert.key, cert: cert.cert }, (_q, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    upgrades.push(req);
    sockets.add(socket);
    socket.on('error', () => undefined);
    handle({ req, socket, n: upgrades.length });
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return track({
    url: `wss://localhost:${port}`, ca: cert.cert, clientKey: `rpa_ck_${'A'.repeat(43)}`, upgrades,
    // An upgraded socket is no longer the server's to close: each is destroyed here.
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  });
}
const accept = (u: Upgrade) => u.socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(u.req.headers['sec-websocket-key']))}\r\n\r\n`);
const send = (u: Upgrade, opcode: number, payload: Buffer | string) => u.socket.write(encodeFrame(opcode, Buffer.from(payload), false));
const closeFrame = (code: number, reason = '') => { const p = Buffer.alloc(2 + reason.length); p.writeUInt16BE(code, 0); p.write(reason, 2, 'latin1'); return p; };
function refuse(u: Upgrade, status: number, headers: string, body: string): void {
  u.socket.end(`HTTP/1.1 ${status} X\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}
/** The worker's frames on an accepted upgrade. */
function framesOf(u: Upgrade): { opcode: number; payload: Buffer }[] {
  const got: { opcode: number; payload: Buffer }[] = [];
  const reader = new FrameReader(true, 1 << 20);
  u.socket.on('data', (c: Buffer) => { got.push(...reader.push(c)); });
  return got;
}
const transportFor = (s: { url: string; ca: string; clientKey: string }, clock: ControlClock, more: Partial<ControlEndpoint> = {}) => new ControlTransport(endpoint(s, more), { hash: 'a'.repeat(64) }, clock);
const openError = (t: ControlTransport, timeoutMs = 60_000) => t.open({ timeoutMs }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as ControlConnectError);

describe('the worker leg against a scripted RPA Control', () => {
  it('reads Retry-After as whole seconds up to 3,600, ignores any other form, and sends the wait that is left', async () => {
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 503, 'Retry-After: 99999\r\n', controlErrorAnswer('not_leader', 'not here'));
      else if (u.n === 2) refuse(u, 503, 'Retry-After: 1.5\r\n', controlErrorAnswer('not_leader', 'not here'));
      else { accept(u); send(u, OPCODE.text, READY); }
    });
    const { clock, delays } = manualClock(0);
    const t = transportFor(s, clock);
    const opened = await t.open({ timeoutMs: 10_000_000 });
    opened.socket.destroy();
    // Attempt 1: random 0 and no usable Retry-After, so no wait.
    expect(delays).toEqual([3_600_000]);
    expect(s.upgrades.map((q) => /waitMs=(\d+)/.exec(q.url ?? '')?.[1])).toEqual(['30000', '0', '0']);
    expect(s.upgrades.every((q) => !(q.url ?? '').includes('resume'))).toBe(true);
  });

  it('goes by the status when the body is not RPA Control\'s: a proxy\'s 502 is retried, its 404 stops', async () => {
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 502, 'Content-Type: text/html\r\n', '<html>bad gateway</html>');
      else refuse(u, 404, 'Content-Type: text/html\r\n', '<html>not found</html>');
    });
    const { clock } = manualClock(0);
    const err = await openError(transportFor(s, clock));
    expect(err.detail).toMatchObject({ status: 404 });
    expect(err.code).toBeUndefined();
    expect(err.message).toContain('or a proxy in front of it');
    expect(s.upgrades).toHaveLength(2);
  });

  it('keeps a code it does not know, goes by its status, and shows RPA Control\'s message cleaned and cut', async () => {
    const said = `evil${ESC}[2J${RLO}${BELL}${'z'.repeat(1990)}`;
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 503, '', controlErrorAnswer('brand_new_code', 'later'));
      else refuse(u, 400, '', controlErrorAnswer('another_new_code', said));
    });
    const { clock } = manualClock(0);
    const err = await openError(transportFor(s, clock));
    expect(err.code).toBe('another_new_code');
    expect(s.upgrades).toHaveLength(2);
    expect(err.message).toContain('evil[2J');
    expect(err.message).not.toMatch(/[\x00-\x1f]/);
    expect(err.message.includes(RLO)).toBe(false);
    expect(err.message.length).toBeLessThan(400);
  });

  it('reads an error body sent in chunks', async () => {
    const body = controlErrorAnswer('forbidden', 'no');
    const s = await scripted((u) => {
      u.socket.end(`HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\n${body.slice(0, 5)}\r\n${(body.length - 5).toString(16)}\r\n${body.slice(5)}\r\n0\r\n\r\n`);
    });
    const err = await openError(transportFor(s, manualClock(0).clock));
    expect(err.code).toBe('forbidden');
    expect(err.detail.config).toBe(true);
  });

  it('treats a close after ready as an unknown outcome and never connects again, also for 1012', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); send(u, OPCODE.close, closeFrame(1012)); });
    const r = failed(await run({ control: endpoint(s) }));
    expect(r.code).toBe('runner_unavailable');
    expect(r.message).toContain(CONTROL_OUTCOME_UNKNOWN);
    expect(r.machine).toBe('win-01');
    expect(s.upgrades).toHaveLength(1);
  });

  it('treats a frame that breaks the rules after ready as an unknown outcome too', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); u.socket.write(frame(0x3, Buffer.from('x'), true)); });
    const r = failed(await run({ control: endpoint(s) }));
    expect(r.message).toContain(CONTROL_OUTCOME_UNKNOWN);
    expect(s.upgrades).toHaveLength(1);
  });

  it('a connection after ready is the runner\'s: a close from RPA Control ends its calls', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); send(u, OPCODE.close, closeFrame(1001)); });
    const client = await connectRunner(transportFor(s, manualClock(0).clock), { timeoutMs: 60_000 });
    await expect(client.hello()).rejects.toBeInstanceOf(RunnerDisconnectedError);
    expect(client.endedByPeer).toEqual({ code: 1001 });
  });

  it('answers pings and ignores a message of a type it does not know while it waits', async () => {
    let got: { opcode: number; payload: Buffer }[] = [];
    const s = await scripted((u) => {
      accept(u);
      got = framesOf(u);
      send(u, OPCODE.ping, 'p1');
      send(u, OPCODE.text, JSON.stringify({ type: 'later', x: 1 }));
      u.socket.on('data', () => { if (got.some((f) => f.opcode === OPCODE.pong)) send(u, OPCODE.text, READY); });
    });
    const t = transportFor(s, manualClock(0).clock);
    const opened = await t.open({ timeoutMs: 60_000 });
    opened.socket.destroy();
    expect(t.ready).toEqual({ type: 'ready', machine: 'win-01', channel: CHANNEL });
    expect(got[0]).toMatchObject({ opcode: OPCODE.pong, payload: Buffer.from('p1') });
  });

  it('closes with invalid_message (4400) at a message that does not parse, and stops', async () => {
    let got: { opcode: number; payload: Buffer }[] = [];
    const s = await scripted((u) => { accept(u); got = framesOf(u); send(u, OPCODE.text, '{"type":"ready","machine":"bad name"}'); });
    const err = await openError(transportFor(s, manualClock(0).clock));
    expect(err.action).toBe('stop');
    await vi.waitFor(() => expect(got.find((f) => f.opcode === OPCODE.close)?.payload).toEqual(closeFrame(4400, 'invalid_message')));
    expect(s.upgrades).toHaveLength(1);
  });

  it('closes with 1009 at a message over 1 MiB before ready, and stops', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, 'x'.repeat(CONTROL_LIMITS.maxControlMessageBytes + 1)); });
    const err = await openError(transportFor(s, manualClock(0).clock));
    expect(err).toMatchObject({ action: 'stop' });
    expect(err.code).toBe('too_large');
    expect(s.upgrades).toHaveLength(1);
  });

  it('answers a close code no peer may send with 1002 and retries; a known close code decides without its reason', async () => {
    let first: { opcode: number; payload: Buffer }[] = [];
    const s = await scripted((u) => {
      accept(u);
      if (u.n === 1) { first = framesOf(u); send(u, OPCODE.close, closeFrame(1005)); } else send(u, OPCODE.close, closeFrame(4410, `x${BELL}y`));
    });
    const err = await openError(transportFor(s, manualClock(0).clock));
    await vi.waitFor(() => expect(first.find((f) => f.opcode === OPCODE.close)?.payload).toEqual(closeFrame(1002)));
    expect(err.detail).toMatchObject({ closeCode: 4410 });
    expect(err.code).toBeUndefined();
    expect(err.message).toContain('machine_revoked');
    expect(err.message).not.toContain(BELL);
    expect(s.upgrades).toHaveLength(2);
  });

  it('connects again after RPA Control sent nothing for the silence time while the run waited', async () => {
    const s = await scripted((u) => { accept(u); if (u.n === 2) send(u, OPCODE.text, READY); });
    const { clock, timers } = manualClock(0);
    const t = transportFor(s, clock);
    const opening = t.open({ timeoutMs: 600_000 });
    let silence: { fn: () => void } | undefined;
    await vi.waitFor(() => {
      silence = timers.find((x) => x.live && x.ms === CONTROL_LIMITS.silenceTimeoutMs);
      expect(silence).toBeDefined();
    });
    silence!.fn();
    const opened = await opening;
    opened.socket.destroy();
    expect(s.upgrades).toHaveLength(2);
  });

  it('never sends the client key to a service whose certificate the credential does not trust, and does not retry', async () => {
    const s = await scripted((u) => accept(u));
    const other = selfSignedCert('localhost');
    const err = await openError(transportFor(s, manualClock(0).clock, { ca: other.cert }));
    expect(err).toMatchObject({ action: 'stop', detail: { config: true } });
    expect(err.message).toContain('not trusted');
    expect(s.upgrades).toHaveLength(0);
    expect(err.message).not.toContain('rpa_ck_');
  });

  it('declares the run metadata and the policy hash on the upgrade, and the key only as the bearer', async () => {
    const s = await scripted((u) => refuse(u, 403, '', controlErrorAnswer('forbidden', 'no')));
    await openError(transportFor(s, manualClock(0).clock));
    const h = s.upgrades[0].headers;
    expect(h.authorization).toBe(`Bearer ${s.clientKey}`);
    expect(h['x-rpa-policy-hash']).toBe(POLICY);
    expect(parseRunMetadata(Buffer.from(String(h['x-rpa-run']), 'base64url').toString('utf8'))).toEqual({
      workflowId: 'wf-7', executionId: '1234', mode: 'run', hash: 'a'.repeat(64), keyFingerprint: FINGERPRINT,
    });
    expect(s.upgrades[0].url).toBe('/v1/connect?pool=erp&waitMs=30000');
  });
});
