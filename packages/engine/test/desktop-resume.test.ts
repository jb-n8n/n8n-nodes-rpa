// The resumable data channel in the engine's transport (rpa-control/1, Resumable data channel): runs through the fake
// RPA Control (fake-control.ts), whose machine side is the shared window state machine in front of a fake runner. A drop
// is resumed with resume=<channel> and the channel secret, unseen by the run: no request is sent twice, nothing arrives
// twice, and the lease's heartbeats go on. When the window passes or a resume is refused, the run ends as it does
// today. A channel without the feature, and the direct connection, run as before, byte for byte. The process budget
// gives resume up on the channel over it and holds back the writes of a stalled socket. No test sleeps: the transport's
// clock is a manual one (its sleeps move its time), and the lease's interval is a fake timer where a test needs a beat.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRunner } from '../src/desktop/client.js';
import { controlOutcomeUnknown, ControlTransport, type ControlClock, type ControlEndpoint } from '../src/desktop/control-client.js';
import { RESUME_FEATURE, RESUME_LIMITS, ResumeBudget, resumeBackoffMs } from '../src/desktop/resumable.js';
import { runDesktopTask, type DesktopTaskInput, type DesktopTaskInternal, type DesktopTaskResult } from '../src/desktop/task.js';
import { FrameReader, OPCODE } from '../src/desktop/ws.js';
import { scriptHash, signScript } from '../src/sign.js';
import type { DesktopLocator } from '../src/types.js';
import { FakeControl, type FakeControlOptions } from './fake-control.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner } from './fake-runner.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const POLICY = 'e'.repeat(64);
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const SIGN_IN = {
  surface: 'desktop', name: 'erp-orders', version: 3, app: { exe: 'ErpDemo.exe' },
  steps: [
    { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
    { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
    { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
  ],
};
/** Signs in, then a write (step 4), then one more step: a drop at step 5 comes after a write went out. */
const WITH_WRITE = {
  ...SIGN_IN, name: 'erp-search',
  steps: [
    ...SIGN_IN.steps,
    { intent: 'Search by key', key: { key: 'Enter', target: uia('txtSearch') }, write: true },
    { intent: 'Type a search', fill: { field: uia('txtSearch'), value: 'abc' } },
  ],
};
const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });

let fakes: { close(): Promise<void> }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const f of fakes.splice(0).reverse()) await f.close();
});
const track = <T extends { close(): Promise<void> }>(f: T): T => { fakes.push(f); return f; };

async function service(names: string[], more: Partial<FakeControlOptions> = {}) {
  const runners = await Promise.all(names.map(() => FakeRunner.start()));
  runners.forEach(track);
  const machines = names.map((name, i) => ({ name, pool: 'erp', runner: runners[i] }));
  const control = track(await FakeControl.start({ machines, heartbeatMs: 60_000, ...more }));
  return { control, runners };
}

const endpoint = (c: { url: string; clientKey: string; ca: string }, more: Partial<ControlEndpoint> = {}): ControlEndpoint => ({
  url: c.url, clientKey: c.clientKey, ca: c.ca, pool: 'erp', waitMs: 30_000, policyHash: POLICY, run: { workflowId: 'wf-7', executionId: '1234' }, ...more,
});

/** A clock that never waits: sleeps move its time and are recorded; its timers never fire by themselves. */
function manualClock(random = 0.5) {
  let t = 1_000_000;
  const delays: number[] = [];
  const clock: ControlClock = {
    now: () => t,
    random: () => random,
    sleep: async (ms) => { delays.push(ms); t += ms; },
    setTimer: () => () => undefined,
  };
  return { clock, delays };
}

function run(more: Partial<DesktopTaskInput>, internal: DesktopTaskInternal = {}): Promise<DesktopTaskResult> {
  const script = more.script ?? SIGN_IN;
  return runDesktopTask({
    script, trust: signed(script), vars: { user: DEMO_USER, password: DEMO_PASSWORD }, defaultStepTimeoutMs: 2000, ...more,
  }, { controlClock: manualClock().clock, ...internal });
}
const ok = (r: DesktopTaskResult) => {
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  return r;
};
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};

type Answer = (method: string, params: Record<string, unknown>) => Promise<unknown>;
/** Runs `before` as the runner receives the n-th call of `method` (1-based), then answers it as the runner would. */
function onCall(runner: FakeRunner, method: string, n: number, before: () => void | Promise<void>): void {
  const r = runner as unknown as { answer: Answer };
  const answer = r.answer.bind(r);
  let calls = 0;
  r.answer = async (m, params) => {
    if (m === method && ++calls === n) await before();
    return answer(m, params);
  };
}
const onAct = (runner: FakeRunner, n: number, before: () => void | Promise<void>) => onCall(runner, 'act', n, before);
/** Holds the runner's answer to the n-th call of `method` until released; `asked` resolves when that call arrived. */
function hold(runner: FakeRunner, method: string, n: number) {
  let release = () => undefined as void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let arrived = () => undefined as void;
  const asked = new Promise<void>((resolve) => { arrived = resolve; });
  onCall(runner, method, n, async () => { arrived(); await released; });
  return { asked, release };
}
const holdAct = (runner: FakeRunner, n: number) => hold(runner, 'act', n);
/** A channel through the fake for a client of the runner's protocol, on the given budget. */
async function channel(control: FakeControl, budget: ResumeBudget, more: Partial<ControlEndpoint> = {}) {
  const t = new ControlTransport(endpoint(control, more), { hash: scriptHash(SIGN_IN) }, manualClock().clock, budget);
  return { transport: t, client: await connectRunner(t, { timeoutMs: 60_000 }) };
}
const acts = (runner: FakeRunner) => runner.methods().filter((m) => m === 'act').length;

describe('a resumable channel resumes a drop, unseen by the run', () => {
  it('a drop mid-act: the act runs once, the run finishes, and the lease\'s heartbeats go on after the resume', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { control, runners } = await service(['win-01'], { resumable: true });
    const runner = runners[0];
    onAct(runner, 1, () => control.dropWorker());
    const held = holdAct(runner, 2);
    const pending = run({ control: endpoint(control), leaseMs: 30_000 });
    await held.asked;
    // The resume happened: act 2 is sent only once act 1's answer arrived, sent again after the resume.
    expect(control.resumable[0].resumes).toBe(1);
    const before = runner.heartbeats;
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(runner.heartbeats).toBeGreaterThan(before), { timeout: 10_000 });
    held.release();
    const r = ok(await pending);
    expect(r).toMatchObject({ machine: 'win-01', channel: control.resumable[0].channel });
    expect(acts(runner)).toBe(3);
    expect(runner.methods().filter((m) => m === 'run.begin')).toHaveLength(1);
    // One connect and one resume, both with the client key, the policy hash and the run metadata, both announcing.
    expect(control.requests.map((q) => q.target)).toEqual([{ pool: 'erp' }, { resume: control.resumable[0].channel }]);
    expect(control.requests[1]).toMatchObject({ policyHash: POLICY, run: control.requests[0].run });
    expect(control.announced).toEqual([RESUME_FEATURE, RESUME_FEATURE]);
    // Every message went as a frame: no text message reached the machine.
    expect(control.resumable[0].fromWorker).not.toContain('text');
    expect(control.resumable[0].fromWorker.filter((k) => k === 'resume')).toHaveLength(1);
    await vi.waitFor(() => expect(control.resumable[0].fromWorker.at(-1)).toBe('end'));
  });

  it('a drop in the middle of a frame: the cut message was never received, and arrives once, whole', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    const runner = runners[0];
    // The answer to the first act is the frame cut in two.
    onAct(runner, 1, () => control.cutNextFrame());
    ok(await run({ control: endpoint(control) }));
    expect(control.resumable[0]).toMatchObject({ cuts: 1, resumes: 1 });
    expect(control.resumable[0].replayed).toBeGreaterThanOrEqual(1);
    expect(acts(runner)).toBe(3);
  });

  it('a drop during a large file answer: the answer is sent again and arrives once', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    const { client } = await channel(control, new ResumeBudget());
    await client.hello();
    await client.call('run.begin', { runId: 'run-1', leaseMs: 60_000 });
    const data = randomBytes(8 * 1024 * 1024);
    writeFileSync(join(runners[0].run!.exportDir, 'report.bin'), data);
    control.cutNextFrame(1024 * 1024);
    const got = await client.call('file.retrieve', { runId: 'run-1', pattern: 'report', timeoutMs: 5000, maxBytes: 16 * 1024 * 1024 });
    expect(Buffer.from(got.base64, 'base64').equals(data)).toBe(true);
    expect(control.resumable[0]).toMatchObject({ cuts: 1, resumes: 1 });
    expect(runners[0].methods().filter((m) => m === 'file.retrieve')).toHaveLength(1);
    await client.close();
    await vi.waitFor(() => expect(control.resumable[0].fromWorker.at(-1)).toBe('end'));
  });

  it('a drop during the resume exchange: it resumes again, within its window', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    control.dropResumeExchanges = 1;
    onAct(runners[0], 2, () => control.dropWorker());
    ok(await run({ control: endpoint(control) }));
    expect(control.resumable[0].resumes).toBe(1);
    expect(control.resumable[0].fromWorker.filter((k) => k === 'resume')).toHaveLength(2);
    expect(control.requests).toHaveLength(3);
    expect(acts(runners[0])).toBe(3);
  });

  it('a resume refused with not_leader is tried again after Retry-After, the floor of the backoff', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    control.resumeRefusals.push('not_leader');
    onAct(runners[0], 2, () => control.dropWorker());
    const { clock, delays } = manualClock(0.5);
    ok(await run({ control: endpoint(control) }, { controlClock: clock }));
    // Attempt 0: half of 500 ms, below the Retry-After of 1 s, which decides.
    expect(delays).toEqual([1000]);
    expect(control.refusals).toEqual([{ status: 503, code: 'not_leader' }]);
    expect(control.resumable[0].resumes).toBe(1);
    expect(acts(runners[0])).toBe(3);
  });

  const LB_PAGE = '<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>';
  for (const answer of [{ status: 502, body: LB_PAGE }, { status: 503 }]) {
    it(`a resume answered ${answer.status} by a load balancer${answer.body ? ' with its page' : ' without a body'} is tried again and accepted`, async () => {
      const { control, runners } = await service(['win-01'], { resumable: true });
      control.resumeForeign.push(answer);
      onAct(runners[0], 2, () => control.dropWorker());
      const { clock, delays } = manualClock(0.5);
      ok(await run({ control: endpoint(control) }, { controlClock: clock }));
      // Attempt 0: half of 500 ms, no Retry-After.
      expect(delays).toEqual([250]);
      expect(control.refusals).toEqual([{ status: answer.status, code: 'foreign' }]);
      expect(control.requests).toHaveLength(3);
      expect(control.resumable[0].resumes).toBe(1);
      expect(acts(runners[0])).toBe(3);
    });
  }
});

describe('a resume that cannot happen ends the run as today', () => {
  it('a resume answered 404 by a load balancer with its page stops after one attempt', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    control.resumeForeign.push({ status: 404, body: '<html><body><h1>404 Not Found</h1></body></html>' });
    onAct(runners[0], 2, () => control.dropWorker());
    const { clock, delays } = manualClock(0.5);
    const r = failed(await run({ control: endpoint(control) }, { controlClock: clock }));
    expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01' });
    expect(r.message).toContain(controlOutcomeUnknown('win-01'));
    expect(control.requests).toHaveLength(2);
    expect(delays).toEqual([]);
    expect(control.resumable[0].resumes).toBe(0);
    expect(acts(runners[0])).toBe(2);
  });

  it('the window passes: the run ends with an unknown outcome, saying a write went out, and nothing is sent again', async () => {
    const { control, runners } = await service(['win-01'], { resumable: true });
    for (let i = 0; i < 100; i++) control.resumeRefusals.push('not_leader');
    onAct(runners[0], 5, () => control.dropWorker());
    const { clock, delays } = manualClock(0.5);
    const r = failed(await run({ script: WITH_WRITE, control: endpoint(control), leaseMs: 10_000 }, { controlClock: clock }));
    expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, submitted: true, machine: 'win-01' });
    expect(r.message).toContain(controlOutcomeUnknown('win-01'));
    // Each wait at least the Retry-After of 1 s, at most 5 s; the attempts stop once the 10 s lease has passed.
    expect(delays.length).toBeGreaterThanOrEqual(3);
    for (const d of delays) expect(d).toBeGreaterThanOrEqual(1000);
    for (const d of delays) expect(d).toBeLessThanOrEqual(RESUME_LIMITS.resumeBackoffMaxMs);
    expect(delays.reduce((a, b) => a + b, 0)).toBeLessThan(10_000);
    expect(control.requests.length).toBe(1 + delays.length + 1);
    expect(control.resumable[0].resumes).toBe(0);
    expect(acts(runners[0])).toBe(5);
  });

  for (const code of ['channel_unknown', 'resume_refused', 'resume_lost'] as const) {
    it(`${code} stops at once: one resume, the run ends with an unknown outcome`, async () => {
      const { control, runners } = await service(['win-01'], { resumable: true });
      if (code === 'channel_unknown') control.resumeRefusals.push(code);
      else control.machineRefusals.push(code);
      onAct(runners[0], 2, () => control.dropWorker());
      const { clock, delays } = manualClock(0.5);
      const r = failed(await run({ control: endpoint(control) }, { controlClock: clock }));
      expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01' });
      expect(r.message).toContain(controlOutcomeUnknown('win-01'));
      expect(control.requests).toHaveLength(2);
      expect(delays).toEqual([]);
      expect(control.resumable[0].resumes).toBe(0);
      expect(acts(runners[0])).toBe(2);
    });
  }
});

/** The frames a client wrote, from the bytes it sent after the upgrade. */
function clientFrames(bytes: Buffer): { opcode: number; payload: Buffer }[] {
  return new FrameReader(true, 1 << 26).push(bytes);
}

describe('without the feature, nothing changes', () => {
  it('a ready without channelFeatures: text messages as before, the same bytes reach the runner, and a drop is not resumed', async () => {
    const { control, runners } = await service(['win-01'], { features: [RESUME_FEATURE] });
    ok(await run({ control: endpoint(control) }));
    expect(control.announced).toEqual([RESUME_FEATURE]);
    const sent = clientFrames(Buffer.concat(control.wire.get(control.channels[0].channel)!));
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.every((f) => f.opcode === OPCODE.text || f.opcode === OPCODE.close)).toBe(true);
    const texts = sent.filter((f) => f.opcode === OPCODE.text).map((f) => f.payload.toString('utf8'));
    for (const t of texts) expect(JSON.parse(t)).toMatchObject({ jsonrpc: '2.0', method: expect.any(String) });
    // The runner got exactly those messages, in order.
    const raw = Buffer.concat(runners[0].bytes[0]);
    const atRunner = clientFrames(raw.subarray(raw.indexOf('\r\n\r\n') + 4)).filter((f) => f.opcode === OPCODE.text).map((f) => f.payload.toString('utf8'));
    expect(atRunner).toEqual(texts);

    onAct(runners[0], 1, () => runners[0].dropConnections());
    const r = failed(await run({ control: endpoint(control) }));
    expect(r).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true });
    expect(control.requests).toHaveLength(2);
    expect(control.requests.every((q) => !('resume' in q.target))).toBe(true);
  });

  it('the direct connection: text messages only, no feature announced, and a drop is not resumed', async () => {
    const runner = track(await FakeRunner.start());
    onAct(runner, 1, () => runner.dropConnections());
    failed(await run({ runner: runner.endpoint }));
    expect(runner.tcpConnections).toBe(1);
    const raw = Buffer.concat(runner.bytes[0]);
    const head = raw.subarray(0, raw.indexOf('\r\n\r\n')).toString('latin1');
    expect(head.toLowerCase()).not.toContain('x-rpa-features');
    const sent = clientFrames(raw.subarray(raw.indexOf('\r\n\r\n') + 4));
    expect(sent.length).toBeGreaterThan(2);
    expect(sent.every((f) => f.opcode === OPCODE.text)).toBe(true);
  });
});

describe('the engine\'s budget', () => {
  it('channels together over the budget: the one over gives up resume and its run finishes; the other keeps resume', async () => {
    const budget = new ResumeBudget(16 * 1024);
    // The machines acknowledge only with their answers, so a request kept unanswered stays kept.
    const { control, runners } = await service(['win-01', 'win-02'], { resumable: true, ackDelayMs: 600_000 });
    const pad = 'x'.repeat(9000);
    // A: a request of about 9 KB the runner holds, so A keeps it.
    const heldA = hold(runners[0], 'hello', 2);
    const a = await channel(control, budget, { pool: undefined, machine: 'win-01' });
    await a.client.hello();
    const answerA = a.client.call('hello', { pad } as never);
    await heldA.asked;
    // B: the same request does not fit next to A's; B gives resume up, and its run goes on to the end.
    const b = await channel(control, budget, { pool: undefined, machine: 'win-02' });
    await b.client.hello();
    await b.client.call('run.begin', { runId: 'run-b', leaseMs: 60_000 });
    await b.client.call('hello', { pad } as never);
    await b.client.call('run.end', { runId: 'run-b' });
    await b.client.close();
    const [chA, chB] = control.resumable;
    expect(chB.fromWorker).toContain('noresume');
    await vi.waitFor(() => expect(chB.fromWorker.at(-1)).toBe('end'));
    expect(chA.fromWorker).not.toContain('noresume');
    // A still resumes: its connection drops while its request is held, and the answer arrives once.
    chA.worker!.destroy();
    heldA.release();
    await answerA;
    expect(chA.resumes).toBe(1);
    expect(runners[0].methods()).toEqual(['hello', 'hello']);
    await a.client.close();
    await vi.waitFor(() => expect(budget.used).toBe(0));
  });

  it('a stalled socket holds its channel\'s writes back, and the process stays within the budget', async () => {
    const budget = new ResumeBudget(1024 * 1024);
    const { control } = await service(['win-01'], { resumable: true, ackDelayMs: 600_000 });
    const { client } = await channel(control, budget);
    await client.hello();
    const worker = control.resumable[0].worker!;
    worker.pause();
    const pad = 'x'.repeat(256 * 1024);
    const calls = Array.from({ length: 128 }, () => client.call('hello', { pad } as never, 60_000));
    await vi.waitFor(() => expect(budget.waiting).toBe(1), { timeout: 20_000 });
    expect(budget.used).toBeLessThanOrEqual(budget.limit);
    expect(control.resumable[0].fromWorker).not.toContain('noresume');
    worker.resume();
    const answers = await Promise.all(calls);
    expect(answers).toHaveLength(128);
    expect(budget.peak).toBeLessThanOrEqual(budget.limit);
    // The channel went over the budget while it kept frames: it gave resume up once, and kept running.
    expect(control.resumable[0].fromWorker.filter((k) => k === 'noresume')).toHaveLength(1);
    await client.close();
    await vi.waitFor(() => expect(budget.used).toBe(0));
  }, 60_000);

  it('waits for resumes with full jitter from 500 ms to 5 s, Retry-After as the floor', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((attempt) => resumeBackoffMs({ attempt, random: 0.999 }))).toEqual([499, 999, 1998, 3996, 4995, 4995, 4995]);
    expect(resumeBackoffMs({ attempt: 0, random: 0 })).toBe(0);
    expect(resumeBackoffMs({ attempt: 3, random: 0.5, retryAfterSeconds: 3 })).toBe(3000);
    expect(resumeBackoffMs({ attempt: 3, random: 0.999, retryAfterSeconds: 1 })).toBe(3996);
  });
});

describe('the channel secret', () => {
  it('appears in no log, error, result or printed object', async () => {
    const out: string[] = [];
    const capture = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' ')); };
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(capture);
    const write = (chunk: unknown) => { out.push(String(chunk)); return true; };
    vi.spyOn(process.stdout, 'write').mockImplementation(write as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(write as never);

    const { control, runners } = await service(['win-01', 'win-02'], { resumable: true });
    onAct(runners[0], 1, () => control.dropWorker());
    const resumed = ok(await run({ control: endpoint(control) }));
    control.machineRefusals.push('resume_refused');
    onAct(runners[1], 1, () => control.dropWorker());
    const refused = failed(await run({ control: endpoint(control, { pool: undefined, machine: 'win-02' }) }));

    const t = new ControlTransport(endpoint(control), { hash: scriptHash(SIGN_IN) }, manualClock().clock, new ResumeBudget());
    const client = await connectRunner(t, { timeoutMs: 60_000 });
    await client.hello();
    const printed = [inspect(t, { depth: 8, showHidden: true }), inspect(client, { depth: 8, showHidden: true }), JSON.stringify(t.ready)];
    await client.close();

    const secrets = control.resumable.map((c) => c.secret);
    expect(secrets).toHaveLength(3);
    const seen = [...out, JSON.stringify(resumed), inspect(resumed, { depth: 10 }), JSON.stringify(refused), inspect(refused, { depth: 10 }), refused.message, ...printed].join('\n');
    for (const s of secrets) expect(seen).not.toContain(s);
    expect(control.resumable[0].resumes).toBe(1);
  });
});
