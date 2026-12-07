// Desktop runs through RPA Control (the worker leg of rpa-control/1): the engine's transport against the fake service
// (fake-control.ts, in front of fake runners), and against a scripted service for what the fake never does (a close
// after ready, Retry-After forms, answers and frames that break the rules, pings without end). Also the direct
// connection's RunnerClient against a scripted runner, the frame rules of ws.ts and the cleaning of text a peer sends.
// No test sleeps: the transport's clock, timers and random source are injected where a wait matters. One test waits
// for a call's own limit (about 6 s), because that limit is the rule it checks.
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { createServer as createNetServer, Socket as NetSocket, type Socket } from 'node:net';
import { Duplex, Writable } from 'node:stream';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { connectRunner } from '../src/desktop/client.js';
import {
  controlAddressWithoutTls, CONTROL_BUSY_RETRY_MS, CONTROL_BUSY_WAIT_MS, CONTROL_FIRST_HELLO_MS, controlMachineNotReady, CONTROL_NOTHING_RAN, CONTROL_OUTCOME_UNKNOWN, controlOutcomeUnknown, CONTROL_READY_GRACE_MS,
  CONTROL_TARGET_INVALID, CONTROL_URL_INVALID, CONTROL_URL_TRAILING_DOT, ControlConnectError, ControlTransport, type ControlClock, type ControlEndpoint,
} from '../src/desktop/control-client.js';
import {
  CONTROL_BOT_NAME_REFUSED, CONTROL_ERRORS, CONTROL_LIMITS, parseRunMetadata, type ControlRunMode,
} from '../src/desktop/control-protocol.js';
import { controlErrorAnswer, controlReadyMessage } from './control-service.js';
import { peerText } from '../src/desktop/peer-text.js';
import { OLDEST_RUNNER_VERSION, RunnerDisconnectedError, runnerError, RUNNER_ERROR_CODES } from '../src/desktop/protocol.js';
import {
  DEFAULT_CONTROL_LEASE_MS, DESKTOP_ONE_CONNECTION, runDesktopTask, type DesktopControlFacts, type DesktopTaskInput, type DesktopTaskResult,
} from '../src/desktop/task.js';
import {
  acceptKey, encodeFrame, FrameReader, MAX_FRAGMENTS, MAX_PINGS_WHILE_UNSENT, MAX_UNSENT_BYTES, OPCODE, PingAnswers, WS_CLOSE, WsProtocolError,
} from '../src/desktop/ws.js';
import { NAME_LIMIT } from '../src/document-limits.js';
import { scriptHash } from '../src/sign.js';
import { parseDesktopScript } from '../src/steps/parse.js';
import type { DesktopLocator } from '../src/types.js';
import { FakeControl, type FakeControlMachine } from './fake-control.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner } from './fake-runner.js';
import { selfSignedCert, type TestCert } from './fake-runner-cert.js';
import { signedTrust } from './helpers.js';

const ch = (code: number) => String.fromCharCode(code);
const cp = (code: number) => String.fromCodePoint(code);
const ESC = ch(0x1b);
const RLO = ch(0x202e);
const BELL = ch(0x07);
const hasControlChar = (text: string) => [...text].some((c) => c.charCodeAt(0) < 0x20);
/** A client key no other text holds by accident (43 characters of canonical base64url: the last one ends in zero bits). */
const KEY_B = `rpa_ck_${'K7'.repeat(21)}A`;
const KEY_A = `rpa_ck_${'A'.repeat(43)}`;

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

  it('reads a control frame of 125 bytes and a message of exactly its limit; one byte more closes', () => {
    expect(new FrameReader(false, 10).push(encodeFrame(OPCODE.ping, Buffer.alloc(125), false))[0].payload).toHaveLength(125);
    expect(thrown(() => new FrameReader(false, 1000).push(encodeFrame(OPCODE.ping, Buffer.alloc(126), false))).closeCode).toBe(WS_CLOSE.protocolError);
    expect(new FrameReader(false, 10).push(encodeFrame(OPCODE.text, Buffer.alloc(10, 0x61), false))[0].payload).toHaveLength(10);
    expect(thrown(() => new FrameReader(false, 10).push(encodeFrame(OPCODE.text, Buffer.alloc(11, 0x61), false))).closeCode).toBe(WS_CLOSE.tooBig);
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

describe('answering pings', () => {
  it('answers only the latest ping while an answer is unsent, and says to end the connection at a flood', async () => {
    const held: (() => void)[] = [];
    const written: Buffer[] = [];
    const sink = new Writable({ write(chunk: Buffer, _encoding, callback) { written.push(chunk); held.push(() => callback()); } });
    const pings = new PingAnswers(sink, false);
    expect(pings.answer(Buffer.from('first'))).toBe(true);
    for (let i = 0; i < MAX_PINGS_WHILE_UNSENT - 1; i++) expect(pings.answer(Buffer.from(`p${i}`))).toBe(true);
    expect(pings.answer(Buffer.from('latest'))).toBe(true);
    expect(pings.answer(Buffer.from('one too many'))).toBe(false);
    // One answer at a time: what waits is one frame, however many pings came.
    expect(written).toHaveLength(1);
    expect(sink.writableLength).toBeLessThan(32);
    held.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(written.map((w) => new FrameReader(false, 100).push(w)[0].payload.toString())).toEqual(['first', 'one too many']);
  });

  it('says to end the connection when the socket holds more than 64 KiB unsent', () => {
    const stalled = (bytes: number) => {
      const sink = new Writable({ highWaterMark: 1 << 20, write: () => undefined });
      sink.write(Buffer.alloc(bytes));
      return sink;
    };
    expect(MAX_UNSENT_BYTES).toBe(64 * 1024);
    expect(new PingAnswers(stalled(MAX_UNSENT_BYTES), false).answer(Buffer.alloc(0))).toBe(true);
    expect(new PingAnswers(stalled(MAX_UNSENT_BYTES + 1), false).answer(Buffer.alloc(0))).toBe(false);
  });
});

describe('text a peer sends, on its way into a message', () => {
  /** The removed characters that separate words: a run of removed characters holding one reads as a space. */
  const SEPARATORS = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x85, 0x2028, 0x2029]);

  it('loses every character of the refused ranges, lone surrogates, and is cut', () => {
    for (const [from, to] of CONTROL_BOT_NAME_REFUSED) {
      for (const c of new Set([from, to, Math.floor((from + to) / 2)])) expect(peerText(`a${ch(c)}b`, 10), c.toString(16)).toBe(SEPARATORS.has(c) ? 'a b' : 'ab');
    }
    expect(peerText(`x${ch(0xd800)}y${ch(0xdc00)}`, 10)).toBe('xy');
    expect(peerText('abcdef', 3)).toBe('abc');
    const pair = `${ch(0xd83d)}${ch(0xde00)}`;
    expect(peerText(`ab${pair}`, 3)).toBe('ab');
    expect(peerText(`a${pair}b`, 10)).toBe(`a${pair}b`);
  });

  it('drops every invisible, private and unassigned character, one row per class', () => {
    const rows: [string, number][] = [
      ['format (Cf)', 0x0600], ['private use (Co)', 0xe000], ['private use, plane 15 (Co)', 0xf0000], ['unassigned (Cn)', 0x0378], ['lone surrogate (Cs)', 0xdc00],
      ['tag block, first', 0xe0000], ['tag block, a tag letter', 0xe0041], ['tag block, last', 0xe007f], ['variation selector', 0xfe0f], ['variation selector supplement', 0xe0100],
      ['variation selector supplement, last', 0xe01ef], ['combining grapheme joiner', 0x034f], ['Hangul choseong filler', 0x115f], ['Hangul jungseong filler', 0x1160],
      ['Hangul filler', 0x3164], ['halfwidth Hangul filler', 0xffa0], ['blank braille pattern', 0x2800], ['interlinear annotation anchor', 0xfff9],
      ['interlinear annotation terminator', 0xfffb],
    ];
    expect(rows.filter(([, c]) => peerText(`a${cp(c)}b`, 10) !== 'ab').map(([name]) => name)).toEqual([]);
  });

  it('puts one space where a removed separator stood between two visible characters, and none at an edge', () => {
    expect(peerText(`amount${ch(0x09)}120.00`, 50)).toBe('amount 120.00');
    expect(peerText(`total${ch(0x0d)}${ch(0x0a)}due`, 50)).toBe('total due');
    expect(peerText(`a ${ch(0x0a)}b`, 50)).toBe('a b');
    expect(peerText(`${ch(0x0a)}ab${ch(0x0a)}`, 50)).toBe('ab');
    expect(peerText(`a${ESC}b`, 50)).toBe('ab');
  });

  it('a runner\'s error message keeps its first line, cleaned and cut to 500 characters', () => {
    const e = runnerError(RUNNER_ERROR_CODES.policy_refused, `bad${ESC}[31m${RLO}${BELL} app${'x'.repeat(2000)}\nsecond`);
    expect(e.message.startsWith('bad[31m app')).toBe(true);
    expect(e.message).toHaveLength(500);
    expect(hasControlChar(e.message)).toBe(false);
    expect(e.message.includes(RLO)).toBe(false);
  });
});

describe('the types the node fills and reads', () => {
  it('are pinned, and the close codes this end sends are the protocol\'s', () => {
    expectTypeOf<ControlEndpoint>().toEqualTypeOf<{
      url: string; clientKey: string; ca?: string; machine?: string; pool?: string; waitMs?: number; policyHash?: string;
      run: { workflowId: string; executionId: string; mode?: ControlRunMode; keyFingerprint?: string };
    }>();
    expectTypeOf<DesktopControlFacts>().toEqualTypeOf<{ machine?: string; channel?: string; controlError?: string; outcomeUnknown?: true }>();
    expectTypeOf<DesktopTaskInput>().not.toHaveProperty('controlClock');
    expect(WS_CLOSE.tooBig).toBe(CONTROL_ERRORS.too_large.close);
    expect(WS_CLOSE.goingAway).toBe(1001);
  });
});

// ---- a run through the fake service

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
const signed = (d: unknown) => signedTrust(d, {}, { approvedBy: WHO });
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
const live = (timers: { ms: number; live: boolean }[]) => timers.filter((x) => x.live).map((x) => x.ms);

function run(more: Partial<DesktopTaskInput>, internal: Parameters<typeof runDesktopTask>[1] = {}): Promise<DesktopTaskResult> {
  return runDesktopTask({ script: SIGN_IN, trust: signed(SIGN_IN), vars: { user: DEMO_USER, password: DEMO_PASSWORD }, defaultStepTimeoutMs: 2000, ...more }, internal);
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
    expect(r.outcomeUnknown).toBeUndefined();
    expect(runners[0].requests.find((q) => q.method === 'run.begin')?.params.leaseMs).toBe(DEFAULT_CONTROL_LEASE_MS);
    expect(DEFAULT_CONTROL_LEASE_MS).toBe(60_000);
    const [req] = control.requests;
    expect(req.target).toEqual({ pool: 'erp' });
    expect(req.policyHash).toBe(POLICY);
    expect(req.waitMs).toBeLessThanOrEqual(30_000);
    expect(req.run).toEqual({ workflowId: 'wf-7', executionId: '1234', mode: 'run', bot: 'erp-orders', version: 3, hash: scriptHash(SIGN_IN), keyFingerprint: FINGERPRINT });
  });

  it('sends small messages at once: Nagle is off on the transport\'s TLS socket to RPA Control', async () => {
    const { control } = await service(['win-01']);
    const spy = vi.spyOn(NetSocket.prototype, 'setNoDelay');
    try {
      const r = await run({ control: endpoint(control) });
      if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
      // The transport's own socket: a TLS socket that no server created.
      const own = spy.mock.calls.filter((args, i) => args[0] === true && spy.mock.contexts[i] instanceof TLSSocket && (spy.mock.contexts[i] as { server?: unknown }).server === undefined);
      expect(own.length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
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
    // A name with a control character never gets here: the parser refuses it, as signing does.
    expect(() => parseDesktopScript({ ...SIGN_IN, name: `erp${BELL}orders` })).toThrow(NAME_LIMIT);
    for (const name of ['x'.repeat(CONTROL_LIMITS.maxBotNameChars + 1), `erp${RLO}orders`]) {
      const { control } = await service(['win-01']);
      const doc = { ...SIGN_IN, name };
      expect((await run({ script: doc, trust: signed(doc), control: endpoint(control) })).ok).toBe(true);
      expect(control.requests[0].run.bot).toBeUndefined();
    }
  });

  it('gives no_free_machine (HTTP 409 when RPA Control knows at once) as busy, typed, and does not connect again', async () => {
    const { control, runners } = await service(['win-01']);
    runners[0].holdLock();
    const r = failed(await run({ control: endpoint(control, { waitMs: 0 }) }));
    expect(r).toMatchObject({ code: 'busy', controlError: 'no_free_machine' });
    expect(r.outcomeUnknown).toBeUndefined();
    expect(r.message).toContain('No machine of pool "erp" was free in RPA Control within the wait of 0 s (no_free_machine).');
    expect(control.refusals).toEqual([{ status: 409, code: 'no_free_machine' }]);
    expect(control.requests).toHaveLength(1);
  });

  it('gives no_free_machine as a close (4503) after the wait the same way', async () => {
    const { control, runners } = await service(['win-01']);
    runners[0].holdLock();
    const r = failed(await run({ control: endpoint(control, { waitMs: 200 }) }));
    expect(r).toMatchObject({ code: 'busy', controlError: 'no_free_machine' });
    expect(r.outcomeUnknown).toBeUndefined();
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
    const r3 = failed(await pending);
    expect(r3).toMatchObject({ code: 'runner_unavailable', controlError: 'machine_revoked' });
    expect(r3.outcomeUnknown).toBeUndefined();
    expect(c2.refusals).toEqual([{ close: 4410, code: 'machine_revoked' }]);
    expect(c2.requests).toHaveLength(1);
    expect(runners[0].tcpConnections).toBe(0);
  });

  it('sends run.begin again on the same machine while its runner answers busy for a moment, and keeps the machine', async () => {
    const { control, runners } = await service(['win-01', 'win-02']);
    runners[0].errorFor['run.begin'] = { code: RUNNER_ERROR_CODES.runner_busy, message: 'another run holds the runner' };
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      // The third run.begin is taken: the runner had finished closing the run before.
      if (requests.filter((q) => q.method === 'run.begin').length === 3) delete runners[0].errorFor['run.begin'];
      return n;
    };
    const { clock, delays } = manualClock(0.5);
    const r = await run({ control: endpoint(control) }, { controlClock: clock });
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r.machine).toBe('win-01');
    // One connection: the run kept the machine RPA Control gave it, and never went back to its line.
    expect(control.opens).toEqual(['win-01']);
    expect(control.requests).toHaveLength(1);
    expect(runners[0].methods().filter((m) => m === 'run.begin')).toHaveLength(3);
    expect(delays).toEqual([CONTROL_BUSY_RETRY_MS, CONTROL_BUSY_RETRY_MS]);
  });

  it('closes with runner_busy when the runner stays busy for CONTROL_BUSY_WAIT_MS, backs off and runs on the next machine', async () => {
    const { control, runners } = await service(['win-01', 'win-02']);
    runners[0].errorFor['run.begin'] = { code: RUNNER_ERROR_CODES.runner_busy, message: 'another run holds the runner' };
    const { clock, delays } = manualClock(0.5);
    const r = await run({ control: endpoint(control) }, { controlClock: clock });
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r.machine).toBe('win-02');
    // The fake skips a machine only after a close with 4423 from the worker.
    expect(control.opens).toEqual(['win-01', 'win-02']);
    // run.begin at 0 s and then every second up to CONTROL_BUSY_WAIT_MS, then the reconnect's back-off.
    const tries = CONTROL_BUSY_WAIT_MS / CONTROL_BUSY_RETRY_MS + 1;
    expect(runners[0].methods()).toEqual(['hello', ...Array<string>(tries).fill('run.begin')]);
    expect(delays).toEqual([...Array<number>(tries - 1).fill(CONTROL_BUSY_RETRY_MS), 500]);
    expect(control.requests).toHaveLength(2);
  });

  it('does not connect again when the runner answers busy after a step ran: the step\'s failure is the result', async () => {
    const { control, runners } = await service(['win-01']);
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      // The second act (step 2) is answered busy; the first ran.
      if (requests.filter((q) => q.method === 'act').length === 2) runners[0].errorFor.act = { code: RUNNER_ERROR_CODES.runner_busy, message: 'another run holds the runner' };
      return n;
    };
    const r = failed(await run({ control: endpoint(control) }));
    expect(r.code).toBe('busy');
    expect(r.message).toContain('Type the password');
    expect(r.outcomeUnknown).toBeUndefined();
    expect(control.requests).toHaveLength(1);
    expect(control.opens).toEqual(['win-01']);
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
    expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01' });
    expect(r.message).toContain(controlOutcomeUnknown('win-01'));
    expect(controlOutcomeUnknown('win-01')).toBe('the connection through RPA Control to machine "win-01" ended or stopped answering during the run, so its outcome is unknown; it is not run again by itself');
    expect(control.requests).toHaveLength(1);
    expect(control.channels).toHaveLength(1);
  });

  it('gives an act the machine never answers an unknown outcome, and does not connect again', async () => {
    const { control, runners } = await service(['win-01']);
    const runner = runners[0] as unknown as { answer(method: string, params: Record<string, unknown>): Promise<unknown> };
    const answer = runner.answer.bind(runner);
    runner.answer = (method, params) => (method === 'act' ? new Promise(() => undefined) : answer(method, params));
    const r = failed(await run({ control: endpoint(control), defaultStepTimeoutMs: 100 }));
    expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01' });
    expect(r.message).toContain('did not answer act');
    expect(r.message).toContain(CONTROL_OUTCOME_UNKNOWN);
    expect(control.requests).toHaveLength(1);
  }, 20_000);

  /**
   * The machine's runner answers hello only when the test releases it (`asked` resolves when hello arrived). The waits
   * that matter are the engine's own timers: the test moves fake time over them instead of sleeping, and turns real
   * timers back on before the run goes on.
   */
  function holdHello(runner: FakeRunner) {
    const r = runner as unknown as { answer(method: string, params: Record<string, unknown>): Promise<unknown> };
    const answer = r.answer.bind(r);
    let release = () => undefined as void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let arrived = () => undefined as void;
    const asked = new Promise<void>((resolve) => { arrived = resolve; });
    r.answer = async (method, params) => {
      if (method === 'hello') { arrived(); await released; }
      return answer(method, params);
    };
    return { asked, release };
  }

  it('waits for the first hello after ready while the machine signs its bot user in: an answer after 45 s runs', async () => {
    const { control, runners } = await service(['win-01']);
    const hello = holdHello(runners[0]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pending: Promise<DesktopTaskResult>;
    try {
      pending = run({ control: endpoint(control), budgetMs: 300_000 }, { controlClock: manualClock(0).clock });
      await hello.asked;
      await vi.advanceTimersByTimeAsync(45_000);
      hello.release();
    } finally {
      vi.useRealTimers();
    }
    const r = await pending;
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r.machine).toBe('win-01');
    expect(CONTROL_FIRST_HELLO_MS).toBe(120_000);
  });

  it('a machine whose runner never answers the first hello fails at 120 s: it did not get ready, and nothing ran', async () => {
    const { control, runners } = await service(['win-01']);
    const hello = holdHello(runners[0]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pending: Promise<DesktopTaskResult>;
    let settled = false;
    try {
      pending = run({ control: endpoint(control), budgetMs: 300_000 }, { controlClock: manualClock(0).clock });
      void pending.then(() => { settled = true; });
      await hello.asked;
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_HELLO_MS - 1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    const r = failed(await pending);
    expect(r).toMatchObject({ code: 'runner_unavailable', machine: 'win-01' });
    expect(r.outcomeUnknown).toBeUndefined();
    expect(r.message).toBe(`${controlMachineNotReady('win-01', 120)} (${CONTROL_NOTHING_RAN})`);
    expect(controlMachineNotReady('win-01', 120)).toBe(
      'Machine "win-01" did not get ready within 120 s: its desktop runner did not answer through RPA Control. The machine signs its bot user in and starts the runner first; check that it can, on the machine itself.',
    );
    expect(runners[0].methods()).toEqual(['hello']);
  });

  it('never waits for the first hello past the run\'s time', async () => {
    const { control, runners } = await service(['win-01']);
    const hello = holdHello(runners[0]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pending: Promise<DesktopTaskResult>;
    try {
      pending = run({ control: endpoint(control), budgetMs: 40_000 }, { controlClock: manualClock(0).clock });
      await hello.asked;
      await vi.advanceTimersByTimeAsync(41_000);
    } finally {
      vi.useRealTimers();
    }
    // The wait for hello and the run's time end together: whichever is said first, the run ended at its time.
    const r = failed(await pending);
    expect(['runner_unavailable', 'incomplete']).toContain(r.code);
    expect(r.message).toMatch(/within 40 s|budget of 40000 ms ran out/);
    expect(runners[0].methods()).toEqual(['hello']);
  });

  it('connects again 250 ms after each 503 not_leader, without waiting for its Retry-After: k refusals cost k × 250 ms', async () => {
    const { control } = await service(['win-01'], { notLeaderTimes: 3 });
    const { clock, delays } = manualClock(0);
    const t = new ControlTransport(endpoint(control), { hash: 'a'.repeat(64) }, clock);
    const client = await connectRunner(t, { timeoutMs: 60_000 });
    expect(delays).toEqual([250, 250, 250]);
    expect(t.attempts).toBe(4);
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
    // Attempt 0: 500 ms of backoff, so Retry-After: 1 decides, plus 0.5 of its random part (1,250 ms); attempt 1: the
    // backoff's 1,000 ms is not shorter than 1 s, so it stands; attempt 2: 2 s; attempt 3 would end past 5 s.
    expect(delays).toEqual([1250, 1000, 2000]);
    expect((err as Error).message).toContain('Gave up after 4 attempts');
  });

  it('stops at unauthorized; the client key reaches no result, also when the runner echoes it', async () => {
    const { control, runners } = await service(['win-01']);
    const wrong = `rpa_ck_${'Q'.repeat(43)}`;
    const r = failed(await run({ control: endpoint(control, { clientKey: wrong }) }));
    expect(r).toMatchObject({ code: 'runner_unavailable', controlError: 'unauthorized', configError: true });
    expect(control.refusals).toEqual([{ status: 401, code: 'unauthorized' }]);
    const bad = failed(await run({ control: endpoint(control, { url: `https://localhost:${control.port}/${control.clientKey}` }) }));
    expect(bad.message).toBe(CONTROL_URL_INVALID);
    runners[0].errorFor['run.begin'] = { code: RUNNER_ERROR_CODES.desktop_unavailable, message: `the workstation is locked for ${control.clientKey}` };
    const echoed = failed(await run({ control: endpoint(control) }));
    expect(echoed.message).toContain('the workstation is locked for [secret]');
    for (const text of [JSON.stringify(r), JSON.stringify(bad), JSON.stringify(echoed)]) {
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

  it('refuses a URL with port 0 or a host with a final dot before connecting', () => {
    const ca = selfSignedCert('localhost').cert;
    const rows: [string, string | undefined][] = [
      ['https://control.example:0', CONTROL_URL_INVALID],
      ['https://control.example.', CONTROL_URL_TRAILING_DOT],
      ['wss://control.example.:8443', CONTROL_URL_TRAILING_DOT],
      ['https://control.example:8443', undefined],
      ['wss://control.example', undefined],
    ];
    for (const [url, message] of rows) {
      const make = () => new ControlTransport(endpoint({ url, clientKey: KEY_A, ca }), { hash: 'a'.repeat(64) });
      if (message === undefined) expect(make, url).not.toThrow();
      else expect(make, url).toThrow(message);
    }
  });
});

// ---- a scripted service, for what the fake does not do

interface Upgrade { req: IncomingMessage; socket: Duplex; n: number }
interface Scripted { url: string; ca: string; clientKey: string; port: number; fingerprint: string; upgrades: IncomingMessage[]; sockets: Set<Duplex>; close(): Promise<void> }
type Frames = { opcode: number; payload: Buffer }[];
const CHANNEL = '0123456789abcdef0123456789abcdef';
const READY = controlReadyMessage({ machine: 'win-01', channel: CHANNEL });

async function scripted(handle: (u: Upgrade) => void, cert: TestCert = selfSignedCert('localhost')): Promise<Scripted> {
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
    url: `wss://localhost:${port}`, ca: cert.cert, clientKey: KEY_A, port, fingerprint: cert.fingerprint, upgrades, sockets,
    // An upgraded socket is no longer the server's to close: each is destroyed here.
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  });
}
const acceptOf = (u: Upgrade) => acceptKey(String(u.req.headers['sec-websocket-key']));
const ANSWER_101 = (u: Upgrade) => ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptOf(u)}`];
const accept = (u: Upgrade) => u.socket.write(`${ANSWER_101(u).join('\r\n')}\r\n\r\n`);
const send = (u: Upgrade, opcode: number, payload: Buffer | string) => u.socket.write(encodeFrame(opcode, Buffer.from(payload), false));
const closeFrame = (code: number, reason = '') => { const p = Buffer.alloc(2 + reason.length); p.writeUInt16BE(code, 0); p.write(reason, 2, 'latin1'); return p; };
function refuse(u: Upgrade, status: number, headers: string, body: string): void {
  u.socket.end(`HTTP/1.1 ${status} X\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}
const forbidden = (u: Upgrade) => refuse(u, 403, '', controlErrorAnswer('forbidden', 'no'));
/** The worker's frames on an accepted upgrade. */
function framesOf(u: Upgrade): Frames {
  const got: Frames = [];
  const reader = new FrameReader(true, 1 << 20);
  u.socket.on('data', (c: Buffer) => { got.push(...reader.push(c)); });
  return got;
}
const closeSent = (got: Frames) => got.find((f) => f.opcode === OPCODE.close)?.payload;
const SCRIPTED_HELLO = { protocol: 1, runner: { version: `${OLDEST_RUNNER_VERSION}-scripted`, os: 'Windows Server 2022 (scripted)', session: { interactive: true, locked: false } } };
/**
 * The machine's runner after `ready`: answers hello, and at the first call of `at` (hello or run.begin) does `end`
 * instead of answering it.
 */
function runnerUntil(u: Upgrade, at: 'hello' | 'run.begin', end: (u: Upgrade) => void): void {
  const reader = new FrameReader(true, 1 << 20);
  let ended = false;
  u.socket.on('data', (c: Buffer) => {
    for (const f of reader.push(c)) {
      if (ended || f.opcode !== OPCODE.text) continue;
      const q = JSON.parse(f.payload.toString('utf8')) as { id: number; method: string };
      if (q.method === at) { ended = true; end(u); continue; }
      if (q.method === 'hello') send(u, OPCODE.text, JSON.stringify({ jsonrpc: '2.0', id: q.id, result: SCRIPTED_HELLO }));
    }
  });
}
const transportFor = (s: { url: string; ca: string; clientKey: string }, clock: ControlClock, more: Partial<ControlEndpoint> = {}) => new ControlTransport(endpoint(s, more), { hash: 'a'.repeat(64) }, clock);
const openError = (t: ControlTransport, timeoutMs = 60_000) => t.open({ timeoutMs }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as ControlConnectError);
/** Resolves when the other end of a server socket is gone: its FIN, a reset, or the close. */
const peerEnded = (sock: Duplex) => new Promise<void>((resolve) => {
  if (sock.destroyed || sock.readableEnded) { resolve(); return; }
  sock.once('end', () => resolve());
  sock.once('close', () => resolve());
  sock.once('error', () => resolve());
  sock.resume();
});
/** The first upgrade as `first` scripts it, every later one refused (403 forbidden): what open() made of it. */
async function firstAttempt(first: (u: Upgrade) => void): Promise<{ upgrades: number; ready: boolean }> {
  const s = await scripted((u) => (u.n === 1 ? first(u) : forbidden(u)));
  const ready = await transportFor(s, manualClock(0).clock).open({ timeoutMs: 60_000 }).then((o) => { o.socket.destroy(); return true; }, () => false);
  return { upgrades: s.upgrades.length, ready };
}
/** Pings without end, reading nothing: 64 KiB of empty pings each time the socket drains. */
function flood(u: Upgrade): void {
  u.socket.pause();
  const pings = Buffer.alloc(64 * 1024);
  for (let i = 0; i < pings.length; i += 2) pings[i] = 0x89;
  const pump = () => {
    while (!u.socket.destroyed && u.socket.writable && u.socket.write(pings));
    if (!u.socket.destroyed) u.socket.once('drain', pump);
  };
  pump();
}
/**
 * The worker's writes on its sockets to `port` while watching: how many, and the most the socket held unsent after any
 * of them. The watch sits on Duplex.prototype.write, the function every socket writes through: net's connect gives a
 * socket its own `write`, copied from there, so a watch on TLSSocket.prototype would see none of them.
 */
function workerWrites(port: number) {
  let count = 0;
  let max = 0;
  const write = Duplex.prototype.write;
  const spy = vi.spyOn(Duplex.prototype, 'write').mockImplementation(function (this: Duplex, ...args: unknown[]) {
    const ok = Reflect.apply(write, this, args) as boolean;
    if (this instanceof TLSSocket && this.remotePort === port) {
      count++;
      max = Math.max(max, this.writableLength);
    }
    return ok;
  } as never);
  return { get count() { return count; }, get max() { return max; }, restore: () => spy.mockRestore() };
}

describe('the worker leg against a scripted RPA Control', () => {
  it('reads Retry-After of any length up to 3,600 s, ignores any other form, and stops once the wait for a machine is over', async () => {
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 429, 'Retry-After: 1.5\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
      else refuse(u, 429, 'Retry-After: 99999999999\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
    });
    const { clock, delays } = manualClock(0);
    const err = await openError(transportFor(s, clock, { waitMs: 3_600_000 }), 10_000_000);
    // Attempt 1: random 0 and no usable Retry-After, so no wait; attempt 2: 99999999999 read as 3,600 s, which ends
    // exactly when the wait for a machine does, so no third attempt.
    expect(delays).toEqual([3_600_000]);
    expect(s.upgrades).toHaveLength(2);
    expect(err).toMatchObject({ action: 'stop', detail: { code: 'rate_limited', retryAfterSeconds: 3600 } });
    expect(err.message).toContain('the wait for a free machine (3600 s) was over');
    expect(s.upgrades.map((q) => /waitMs=(\d+)/.exec(q.url ?? '')?.[1])).toEqual(['3600000', '3600000']);
    expect(s.upgrades.every((q) => !(q.url ?? '').includes('resume'))).toBe(true);
  });

  it('takes two Retry-After headers as none: the backoff alone decides', async () => {
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 429, 'Retry-After: 5\r\nRetry-After: 5\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
      else if (u.n === 2) refuse(u, 429, 'Retry-After: 5\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
      else { accept(u); send(u, OPCODE.text, READY); }
    });
    const { clock, delays } = manualClock(0.5);
    const opened = await transportFor(s, clock, { waitMs: 30_000 }).open({ timeoutMs: 600_000 });
    opened.socket.destroy();
    // Attempt 0: half of the 1 s backoff; attempt 1: the one Retry-After, 5 s, plus 0.5 of its random part (2.5 s).
    expect(delays).toEqual([500, 6250]);
  });

  it('sends the wait for a machine that is left on each later attempt, not the whole wait again', async () => {
    const s = await scripted((u) => {
      if (u.n === 1) refuse(u, 429, 'Retry-After: 10\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
      else if (u.n === 2) refuse(u, 429, 'Retry-After: 5\r\n', controlErrorAnswer('rate_limited', 'over a cap'));
      else { accept(u); send(u, OPCODE.text, READY); }
    });
    const { clock, delays } = manualClock(0);
    const opened = await transportFor(s, clock, { waitMs: 30_000 }).open({ timeoutMs: 600_000 });
    opened.socket.destroy();
    // 30 s at the first attempt; 10 s later 20 s are left, and 5 s after that 15 s.
    expect(delays).toEqual([10_000, 5_000]);
    expect(s.upgrades.map((q) => /waitMs=(\d+)/.exec(q.url ?? '')?.[1])).toEqual(['30000', '20000', '15000']);
  });

  it('does not wait past the wait for a machine: a Retry-After that ends after it stops at once', async () => {
    const s = await scripted((u) => refuse(u, 429, 'Retry-After: 60\r\n', controlErrorAnswer('rate_limited', 'over a cap')));
    const { clock, delays } = manualClock(0);
    const err = await openError(transportFor(s, clock, { waitMs: 30_000 }), 600_000);
    expect(delays).toEqual([]);
    expect(s.upgrades).toHaveLength(1);
    expect(err).toMatchObject({ action: 'stop', detail: { code: 'rate_limited' } });
  });

  it('after four 503 not_leader in a row, waits by the leader backoff: at most 5 s, its Retry-After the floor', async () => {
    const s = await scripted((u) => {
      if (u.n <= 9) refuse(u, 503, '', controlErrorAnswer('not_leader', 'not here'));
      else { accept(u); send(u, OPCODE.text, READY); }
    });
    const { clock, delays } = manualClock(0.99);
    const opened = await transportFor(s, clock, { waitMs: 600_000 }).open({ timeoutMs: 600_000 });
    opened.socket.destroy();
    // Four times 250 ms plus 0.99 of its random half; then 0.99 of 0.5 s, 1 s, 2 s, 4 s and 5 s (the cap) from there on.
    expect(delays).toEqual([373, 373, 373, 373, 495, 990, 1980, 3960, 4950]);
    expect(s.upgrades).toHaveLength(10);
    const floor = await scripted((u) => (u.n <= 6 ? refuse(u, 503, 'Retry-After: 1\r\n', controlErrorAnswer('not_leader', 'not here')) : (accept(u), send(u, OPCODE.text, READY))));
    const low = manualClock(0);
    (await transportFor(floor, low.clock, { waitMs: 600_000 }).open({ timeoutMs: 600_000 })).socket.destroy();
    expect(low.delays).toEqual([250, 250, 250, 250, 1000, 1000]);
  });

  it('another refusal ends a row of not_leader and backs off as before; not_leader does not lengthen that back off', async () => {
    const s = await scripted((u) => {
      if (u.n === 5) refuse(u, 429, '', controlErrorAnswer('rate_limited', 'over a cap'));
      else if (u.n <= 6) refuse(u, 503, 'Retry-After: 1\r\n', controlErrorAnswer('not_leader', 'not here'));
      else { accept(u); send(u, OPCODE.text, READY); }
    });
    const { clock, delays } = manualClock(0.5);
    (await transportFor(s, clock, { waitMs: 600_000 }).open({ timeoutMs: 600_000 })).socket.destroy();
    // Four quick tries (250 ms plus half of its random half); the 429 at the back off's attempt 0 (half of 1 s); the
    // not_leader after it starts a new row.
    expect(delays).toEqual([312, 312, 312, 312, 500, 312]);
  });

  it('stops a row of not_leader at the wait for a free machine and at the run\'s time', async () => {
    const notLeader = (u: Upgrade) => refuse(u, 503, 'Retry-After: 1\r\n', controlErrorAnswer('not_leader', 'not here'));
    const waited = await scripted(notLeader);
    const a = manualClock(0);
    const err = await openError(transportFor(waited, a.clock, { waitMs: 2_500 }), 600_000);
    // 4 × 250 ms and 1 s bring it to 2 s; one more second would end past the 2.5 s wait.
    expect(a.delays).toEqual([250, 250, 250, 250, 1000]);
    expect(waited.upgrades).toHaveLength(6);
    expect(err).toMatchObject({ action: 'stop', detail: { code: 'not_leader' } });
    expect(err.message).toContain('the wait for a free machine (3 s) was over');
    const timed = await scripted(notLeader);
    const b = manualClock(0);
    const late = await openError(transportFor(timed, b.clock, { waitMs: 600_000 }), 1_100);
    expect(b.delays).toEqual([250, 250, 250, 250]);
    expect(timed.upgrades).toHaveLength(5);
    expect(late.message).toContain('the run\'s time was up');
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
    expect(hasControlChar(err.message)).toBe(false);
    expect(err.message.includes(RLO)).toBe(false);
    expect(err.message.length).toBeLessThan(400);
  });

  it('masks the client key a refusal echoes, in the error open() throws and in the run\'s result', async () => {
    const s = await scripted((u) => refuse(u, 400, '', controlErrorAnswer('brand_new_code', `you sent ${String(u.req.headers.authorization)}`)));
    const err = await openError(transportFor(s, manualClock(0).clock, { clientKey: KEY_B }));
    expect(s.upgrades[0].headers.authorization).toBe(`Bearer ${KEY_B}`);
    expect(err.message).toContain('you sent Bearer [secret]');
    for (const text of [err.message, JSON.stringify(err.detail), inspect(err, { depth: 5, showHidden: true })]) expect(text).not.toContain(KEY_B);
    const r = failed(await run({ control: endpoint(s, { clientKey: KEY_B }) }));
    expect(r.controlError).toBe('brand_new_code');
    expect(JSON.stringify(r)).not.toContain(KEY_B);
  });

  it('masks a machine name RPA Control sends that equals the client key, in the facts and in the message that names it', async () => {
    const s = await scripted((u) => {
      accept(u);
      send(u, OPCODE.text, controlReadyMessage({ machine: KEY_B, channel: CHANNEL }));
      runnerUntil(u, 'run.begin', (x) => send(x, OPCODE.close, closeFrame(1000)));
    });
    const r = failed(await run({ control: endpoint(s, { clientKey: KEY_B }) }));
    expect(r).toMatchObject({ machine: '[secret]', channel: CHANNEL, outcomeUnknown: true });
    expect(r.message).toContain(controlOutcomeUnknown('[secret]'));
    expect(JSON.stringify(r)).not.toContain(KEY_B);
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

  const ENDS: [string, (u: Upgrade) => void][] = [
    ['the connection breaks without a close frame', (u) => u.socket.destroy()],
    ['close 1000', (u) => send(u, OPCODE.close, closeFrame(1000))],
    ['close 1011', (u) => send(u, OPCODE.close, closeFrame(1011))],
    ['close 1012', (u) => send(u, OPCODE.close, closeFrame(1012))],
    ['a frame that breaks the rules', (u) => u.socket.write(frame(0x3, Buffer.from('x'), true))],
  ];

  it('once run.begin was sent, a broken connection, closes 1000, 1011 and 1012 and a broken frame each end the run once with an unknown outcome that names the machine', async () => {
    const got: unknown[] = [];
    for (const [name, end] of ENDS) {
      const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); runnerUntil(u, 'run.begin', end); });
      const r = failed(await run({ control: endpoint(s) }));
      got.push({ name, code: r.code, outcomeUnknown: r.outcomeUnknown, said: r.message.includes(controlOutcomeUnknown('win-01')), machine: r.machine, upgrades: s.upgrades.length });
    }
    expect(got).toEqual(ENDS.map(([name]) => ({ name, code: 'runner_unavailable', outcomeUnknown: true, said: true, machine: 'win-01', upgrades: 1 })));
  });

  it('before run.begin was sent, the same ends say that nothing ran, and the outcome is not unknown', async () => {
    const got: unknown[] = [];
    for (const [name, end] of ENDS) {
      // The end comes at the worker's first call through the machine: hello.
      const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); runnerUntil(u, 'hello', end); });
      const r = failed(await run({ control: endpoint(s) }));
      got.push({
        name, code: r.code, outcomeUnknown: r.outcomeUnknown, nothingRan: r.message.includes(`(${CONTROL_NOTHING_RAN})`), unknown: r.message.includes(CONTROL_OUTCOME_UNKNOWN),
        machine: r.machine, upgrades: s.upgrades.length,
      });
    }
    expect(got).toEqual(ENDS.map(([name]) => ({ name, code: 'runner_unavailable', outcomeUnknown: undefined, nothingRan: true, unknown: false, machine: 'win-01', upgrades: 1 })));
    expect(CONTROL_NOTHING_RAN).toBe('no step was sent to the machine, so nothing ran');
  });

  it('decides a known close code without a reason as its row: the engine code, controlError, one connection', async () => {
    const rows: [number, string, string, boolean][] = [
      [4503, 'busy', 'no_free_machine', false],
      [4410, 'runner_unavailable', 'machine_revoked', false],
      [4401, 'runner_unavailable', 'unauthorized', true],
    ];
    const got: unknown[] = [];
    for (const [close] of rows) {
      const s = await scripted((u) => { accept(u); send(u, OPCODE.close, closeFrame(close)); });
      const r = failed(await run({ control: endpoint(s) }));
      got.push([close, r.code, r.controlError, r.configError === true, s.upgrades.length, r.outcomeUnknown]);
    }
    expect(got).toEqual(rows.map((row) => [...row, 1, undefined]));
  });

  it('a connection after ready is the runner\'s: a close from RPA Control ends its calls', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); send(u, OPCODE.close, closeFrame(1001)); });
    const client = await connectRunner(transportFor(s, manualClock(0).clock), { timeoutMs: 60_000 });
    await expect(client.hello()).rejects.toBeInstanceOf(RunnerDisconnectedError);
    expect(client.endedByPeer).toEqual({ code: 1001 });
  });

  it('answers pings and ignores a message of a type it does not know while it waits', async () => {
    let got: Frames = [];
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

  it('ends a connection that floods pings before ready, holding at most one answer, and connects again', async () => {
    const s = await scripted((u) => { if (u.n === 1) { accept(u); flood(u); } else forbidden(u); });
    const writes = workerWrites(s.port);
    try {
      const err = await openError(transportFor(s, manualClock(0).clock));
      expect(err.code).toBe('forbidden');
      expect(s.upgrades).toHaveLength(2);
      // The watch saw the worker's writes (the upgrade requests and the pongs), and none left 64 KiB unsent.
      expect(writes.count).toBeGreaterThan(2);
      expect(writes.max).toBeGreaterThan(0);
      expect(writes.max).toBeLessThan(MAX_UNSENT_BYTES);
    } finally {
      writes.restore();
    }
  });

  it('ends a connection that floods pings after ready, holding at most one answer: run.begin was not sent, so nothing ran', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.text, READY); flood(u); });
    const writes = workerWrites(s.port);
    try {
      const r = failed(await run({ control: endpoint(s) }));
      expect(r).toMatchObject({ code: 'runner_unavailable' });
      expect(r.outcomeUnknown).toBeUndefined();
      expect(r.message).toContain(CONTROL_NOTHING_RAN);
      expect(s.upgrades).toHaveLength(1);
      // The upgrade request and at least one pong were seen (hello too, unless the flood ended the connection while the
      // bytes that came with ready were read), and none left 64 KiB unsent.
      expect(writes.count).toBeGreaterThanOrEqual(2);
      expect(writes.max).toBeGreaterThan(0);
      expect(writes.max).toBeLessThan(MAX_UNSENT_BYTES);
    } finally {
      writes.restore();
    }
  });

  it('closes with invalid_message (4400) at a message that does not parse, and stops', async () => {
    let got: Frames = [];
    const s = await scripted((u) => { accept(u); got = framesOf(u); send(u, OPCODE.text, '{"type":"ready","machine":"bad name"}'); });
    const err = await openError(transportFor(s, manualClock(0).clock));
    expect(err.action).toBe('stop');
    await vi.waitFor(() => expect(closeSent(got)).toEqual(closeFrame(4400, 'invalid_message')));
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
    let first: Frames = [];
    const s = await scripted((u) => {
      accept(u);
      if (u.n === 1) { first = framesOf(u); send(u, OPCODE.close, closeFrame(1005)); } else send(u, OPCODE.close, closeFrame(4410, `x${BELL}y`));
    });
    const err = await openError(transportFor(s, manualClock(0).clock));
    await vi.waitFor(() => expect(closeSent(first)).toEqual(closeFrame(1002)));
    expect(err.detail).toMatchObject({ closeCode: 4410 });
    expect(err.code).toBe('machine_revoked');
    expect(err.message).toContain('machine_revoked');
    expect(err.message).not.toContain(BELL);
    expect(s.upgrades).toHaveLength(2);
  });

  it('retries or stops before ready as the reconnect rule says, one row per way the first connection fails', async () => {
    const message = (text: string) => (u: Upgrade) => { accept(u); send(u, OPCODE.text, text); };
    const rows: [string, (u: Upgrade) => void, 'retry' | 'stop' | 'ready'][] = [
      ['the connection ends after the 101', (u) => { accept(u); u.socket.end(); }, 'retry'],
      ['the connection breaks after the 101', (u) => { accept(u); u.socket.destroy(); }, 'retry'],
      ['the connection breaks before an answer', (u) => u.socket.destroy(), 'retry'],
      // A refusal that breaks off before its body ends is no answer, whatever its status.
      ['a refusal that ends before its Content-Length', (u) => u.socket.end('HTTP/1.1 403 X\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{"error":"forb'), 'retry'],
      ['a chunked refusal that ends before its last chunk', (u) => u.socket.end('HTTP/1.1 403 X\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n40\r\n{"error":"forb'), 'retry'],
      ['a wrong Sec-WebSocket-Accept', (u) => { u.socket.write(`${[...ANSWER_101(u).slice(0, 3), 'Sec-WebSocket-Accept: x'].join('\r\n')}\r\n\r\n`); send(u, OPCODE.text, READY); }, 'stop'],
      ['a binary message', (u) => { accept(u); send(u, OPCODE.binary, READY); }, 'stop'],
      ['a ready without its channel', message(JSON.stringify({ type: 'ready', machine: 'win-01' })), 'stop'],
      ['an array', message('[]'), 'stop'],
      ['a number', message('1'), 'stop'],
      ['null', message('null'), 'stop'],
      ['a message of a type it does not know, then ready', (u) => { accept(u); send(u, OPCODE.text, JSON.stringify({ type: 'later' })); send(u, OPCODE.text, READY); }, 'ready'],
    ];
    const got: unknown[] = [];
    for (const [name, first] of rows) got.push({ name, ...(await firstAttempt(first)) });
    expect(got).toEqual(rows.map(([name, , outcome]) => ({ name, upgrades: outcome === 'retry' ? 2 : 1, ready: outcome === 'ready' })));
  });

  it('takes only a strict 101: each header once, HTTP/1.1, the upgrade token, no extension or sub-protocol, a head within 16 KiB', async () => {
    const answer = (lines: (u: Upgrade) => string[]) => (u: Upgrade) => { u.socket.write(`${lines(u).join('\r\n')}\r\n\r\n`); send(u, OPCODE.text, READY); };
    const [status, upgrade, connection, acceptLine] = [0, 1, 2, 3];
    const rows: [string, (u: Upgrade) => void, 'retry' | 'stop' | 'ready'][] = [
      ['a valid 101 with more connection tokens', answer((u) => ANSWER_101(u).map((l, i) => (i === connection ? 'Connection: keep-alive, Upgrade' : l))), 'ready'],
      ['HTTP/1.0', answer((u) => ANSWER_101(u).map((l, i) => (i === status ? 'HTTP/1.0 101 Switching Protocols' : l))), 'stop'],
      ['Upgrade twice', answer((u) => [...ANSWER_101(u), ANSWER_101(u)[upgrade]]), 'stop'],
      ['Connection twice', answer((u) => [...ANSWER_101(u), ANSWER_101(u)[connection]]), 'stop'],
      ['the right Sec-WebSocket-Accept, then a wrong one', answer((u) => [...ANSWER_101(u), 'Sec-WebSocket-Accept: x']), 'stop'],
      ['a wrong Sec-WebSocket-Accept, then the right one', answer((u) => [...ANSWER_101(u).slice(0, acceptLine), 'Sec-WebSocket-Accept: x', ANSWER_101(u)[acceptLine]]), 'stop'],
      ['Connection without the upgrade token', answer((u) => ANSWER_101(u).map((l, i) => (i === connection ? 'Connection: keep-alive' : l))), 'stop'],
      ['an extension', answer((u) => [...ANSWER_101(u), 'Sec-WebSocket-Extensions: permessage-deflate']), 'stop'],
      ['a sub-protocol', answer((u) => [...ANSWER_101(u), 'Sec-WebSocket-Protocol: rpa']), 'stop'],
      ['a head over 16 KiB, sent in two parts', (u) => {
        const [first, ...rest] = ANSWER_101(u);
        u.socket.write(`${first}\r\nX-Pad: ${'a'.repeat(10_000)}\r\n`);
        setImmediate(() => { u.socket.write(`X-Pad: ${'a'.repeat(10_000)}\r\n${rest.join('\r\n')}\r\n\r\n`); send(u, OPCODE.text, READY); });
      }, 'retry'],
    ];
    const got: unknown[] = [];
    for (const [name, first] of rows) got.push({ name, ...(await firstAttempt(first)) });
    expect(got).toEqual(rows.map(([name, , outcome]) => ({ name, upgrades: outcome === 'retry' ? 2 : 1, ready: outcome === 'ready' })));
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

  it('ends the wait for ready at the wait for a machine plus its grace, though pings keep coming, and stops', async () => {
    const s = await scripted((u) => { accept(u); send(u, OPCODE.ping, 'p'); });
    const { clock, timers } = manualClock(0);
    const opening = openError(transportFor(s, clock, { waitMs: 30_000 }), 600_000);
    let limit: { fn: () => void } | undefined;
    await vi.waitFor(() => {
      limit = timers.find((x) => x.live && x.ms === 30_000 + CONTROL_READY_GRACE_MS);
      expect(limit).toBeDefined();
    });
    limit!.fn();
    const err = await opening;
    expect(err.action).toBe('stop');
    expect(err.message).toContain('No machine was ready');
    expect(s.upgrades).toHaveLength(1);
    expect(live(timers)).toEqual([]);
  });

  it('stops at once, as a configuration error, at an address that answers without TLS (a plain listener)', async () => {
    let connections = 0;
    const sockets = new Set<Socket>();
    const plain = createNetServer((sock) => {
      connections++;
      sockets.add(sock);
      sock.on('error', () => undefined);
      sock.once('data', () => sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    track({ close: () => new Promise<void>((resolve) => { for (const c of sockets) c.destroy(); plain.close(() => resolve()); }) });
    const url = `https://localhost:${(plain.address() as { port: number }).port}`;
    const t = transportFor({ url, ca: selfSignedCert('localhost').cert, clientKey: KEY_A }, manualClock(0.5).clock);
    const err = await openError(t);
    expect(err).toMatchObject({ action: 'stop', detail: { config: true } });
    expect(err.message).toBe(controlAddressWithoutTls(url, 'ERR_SSL_WRONG_VERSION_NUMBER'));
    expect(err.message).toBe(
      `RPA Control at ${url}: the address answers without TLS (ERR_SSL_WRONG_VERSION_NUMBER). Use RPA Control's https:// address: the one its certificate names, not a plain http listener or port.`,
    );
    expect(t.attempts).toBe(1);
    expect(connections).toBe(1);
    const r = failed(await run({ control: endpoint({ url, ca: selfSignedCert('localhost').cert, clientKey: KEY_A }) }));
    expect(r).toMatchObject({ code: 'runner_unavailable', configError: true });
  });

  it('retries a host name that does not resolve within the wait, and the last message says it did not resolve', async () => {
    const t = transportFor({ url: 'https://rpa-control.invalid', ca: selfSignedCert('localhost').cert, clientKey: KEY_A }, manualClock(0.5).clock, { waitMs: 2_000 });
    const err = await openError(t);
    expect(err.action).toBe('stop');
    expect(err.message).toMatch(/^Could not connect to RPA Control at https:\/\/rpa-control\.invalid:443: the name rpa-control\.invalid did not resolve \((ENOTFOUND|EAI_AGAIN)\)\. Gave up after 3 attempts: the wait for a free machine \(2 s\) was over\.$/);
    expect(t.attempts).toBe(3);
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

  it('refuses a certificate the CA trusts but issued for another name, before a byte of the request is written', async () => {
    const cert = selfSignedCert('other.example');
    let bytes = 0;
    const conns: Socket[] = [];
    const server = createTlsServer({ key: cert.key, cert: cert.cert }, (sock) => { sock.on('data', (d: Buffer) => { bytes += d.length; }); });
    server.on('connection', (sock: Socket) => { conns.push(sock); sock.on('error', () => undefined); });
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    track({ close: () => new Promise<void>((resolve) => { for (const c of conns) c.destroy(); server.close(() => resolve()); }) });
    const { port } = server.address() as { port: number };
    const err = await openError(transportFor({ url: `https://localhost:${port}`, ca: cert.cert, clientKey: KEY_A }, manualClock(0).clock));
    expect(err).toMatchObject({ action: 'stop', detail: { config: true } });
    expect(err.message).toContain('not trusted');
    expect(conns.length).toBeGreaterThanOrEqual(1);
    expect(bytes).toBe(0);
  });

  it('declares the run metadata and the policy hash on the upgrade, and the key only as the bearer', async () => {
    const s = await scripted((u) => forbidden(u));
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

describe('cancelling the wait for a machine', () => {
  it('before it starts: rejects and connects nowhere', async () => {
    const s = await scripted((u) => accept(u));
    const { clock, timers } = manualClock(0);
    const ac = new AbortController();
    ac.abort();
    await expect(transportFor(s, clock).open({ timeoutMs: 60_000, signal: ac.signal })).rejects.toThrow('aborted');
    expect(s.upgrades).toHaveLength(0);
    expect(live(timers)).toEqual([]);
  });

  it('while TLS is not answered: rejects, leaves no timer, and the connection ends', async () => {
    const held: Socket[] = [];
    const server = createNetServer((sock) => { held.push(sock); sock.on('error', () => undefined); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    track({ close: () => new Promise<void>((resolve) => { for (const h of held) h.destroy(); server.close(() => resolve()); }) });
    const { port } = server.address() as { port: number };
    const { clock, timers } = manualClock(0);
    const ac = new AbortController();
    const opening = transportFor({ url: `https://127.0.0.1:${port}`, ca: selfSignedCert('localhost').cert, clientKey: KEY_A }, clock).open({ timeoutMs: 60_000, signal: ac.signal });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    ac.abort();
    await expect(opening).rejects.toThrow('aborted');
    expect(live(timers)).toEqual([]);
    await peerEnded(held[0]);
  });

  it('while the upgrade is not answered: rejects, leaves no timer, and the connection ends', async () => {
    const s = await scripted(() => undefined);
    const { clock, timers } = manualClock(0);
    const ac = new AbortController();
    const opening = transportFor(s, clock).open({ timeoutMs: 60_000, signal: ac.signal });
    await vi.waitFor(() => expect(s.upgrades).toHaveLength(1));
    ac.abort();
    await expect(opening).rejects.toThrow('aborted');
    expect(live(timers)).toEqual([]);
    await peerEnded([...s.sockets][0]);
  });

  it('while it backs off: rejects and connects no more', async () => {
    const s = await scripted((u) => refuse(u, 429, 'Retry-After: 5\r\n', controlErrorAnswer('rate_limited', 'over a cap')));
    const { clock, timers } = manualClock(0);
    const slept: number[] = [];
    const waiting: ControlClock = {
      ...clock,
      sleep: (ms, signal) => new Promise<void>((_resolve, reject) => {
        slept.push(ms);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    };
    const ac = new AbortController();
    const opening = transportFor(s, waiting).open({ timeoutMs: 60_000, signal: ac.signal });
    await vi.waitFor(() => expect(slept).toEqual([5000]));
    ac.abort();
    await expect(opening).rejects.toThrow('aborted');
    expect(s.upgrades).toHaveLength(1);
    expect(live(timers)).toEqual([]);
  });

  it('while it waits for ready: rejects, closes with 1001, leaves no timer, and the connection ends', async () => {
    let got: Frames = [];
    const s = await scripted((u) => { accept(u); got = framesOf(u); });
    const { clock, timers } = manualClock(0);
    const ac = new AbortController();
    const opening = transportFor(s, clock).open({ timeoutMs: 60_000, signal: ac.signal });
    await vi.waitFor(() => expect(live(timers)).toContain(CONTROL_LIMITS.silenceTimeoutMs));
    ac.abort();
    await expect(opening).rejects.toThrow('aborted');
    expect(live(timers)).toEqual([]);
    await vi.waitFor(() => expect(closeSent(got)).toEqual(closeFrame(WS_CLOSE.goingAway)));
    await peerEnded([...s.sockets][0]);
  });
});

describe('the direct connection (RunnerClient) against a scripted runner', () => {
  const direct = (s: Scripted) => ({ url: s.url, token: 'tok-direct', fingerprint: s.fingerprint });

  it('answers a close code no peer may send with 1002', async () => {
    let got: Frames = [];
    const s = await scripted((u) => { accept(u); got = framesOf(u); u.socket.once('data', () => send(u, OPCODE.close, closeFrame(1005))); });
    const client = await connectRunner(direct(s), { timeoutMs: 10_000 });
    await expect(client.hello()).rejects.toBeInstanceOf(RunnerDisconnectedError);
    await vi.waitFor(() => expect(closeSent(got)).toEqual(closeFrame(WS_CLOSE.protocolError)));
    expect(client.endedByPeer).toEqual({});
  });

  it('sends a close frame, 1002 or 1009, when the runner breaks the frame rules, then ends the connection', async () => {
    const rows: [string, Buffer, number][] = [
      ['an opcode the protocol does not define', frame(0x3, Buffer.from('x'), true), WS_CLOSE.protocolError],
      ['a frame header declaring 2^40 bytes', Buffer.from([0x81, 127, 0, 0, 1, 0, 0, 0, 0, 0]), WS_CLOSE.tooBig],
    ];
    for (const [name, bad, code] of rows) {
      let got: Frames = [];
      const s = await scripted((u) => { accept(u); got = framesOf(u); u.socket.once('data', () => u.socket.write(bad)); });
      const client = await connectRunner(direct(s), { timeoutMs: 10_000 });
      await expect(client.hello(), name).rejects.toBeInstanceOf(RunnerDisconnectedError);
      await vi.waitFor(() => expect(closeSent(got), name).toEqual(closeFrame(code)));
      expect(client.endedByPeer, name).toEqual({});
    }
  });

  it('fails pending calls at the runner\'s close frame, while the connection is still open', async () => {
    // The runner sends its close and then reads nothing more, so its side of the connection never ends.
    let closeSentAt = 0;
    const s = await scripted((u) => {
      accept(u);
      u.socket.once('data', () => { send(u, OPCODE.close, closeFrame(1000)); closeSentAt = Date.now(); u.socket.pause(); });
    });
    const client = await connectRunner(direct(s), { timeoutMs: 10_000 });
    await expect(client.hello()).rejects.toBeInstanceOf(RunnerDisconnectedError);
    // Well within the 2 s after which this end destroys the socket itself: the close frame failed the call, not that.
    expect(Date.now() - closeSentAt).toBeLessThan(500);
    expect(client.closed).toBe(true);
    expect(client.endedByPeer).toEqual({ code: 1000 });
  });
});

describe('failure evidence through RPA Control', () => {
  it('a failed step\'s picture goes through the machine\'s look, which never gets the client key to cover', async () => {
    const { control, runners } = await service(['win-01']);
    const doc = { ...SIGN_IN, steps: [...SIGN_IN.steps.slice(0, 2), { intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 }] };
    const r = failed(await run({ script: doc, trust: signed(doc), control: endpoint(control), secretVars: ['password'], evidence: 'take' }));
    expect(r.evidence).toBe('picture');
    const looks = runners[0]!.requests.filter((q) => q.method === 'look');
    expect(looks).toHaveLength(1);
    const mask = looks[0]!.params.mask as string[];
    expect(mask).toEqual(expect.arrayContaining([DEMO_PASSWORD, DEMO_USER]));
    expect(mask).not.toContain(control.clientKey);
    expect(JSON.stringify(runners[0]!.requests)).not.toContain(control.clientKey);
  });
});
