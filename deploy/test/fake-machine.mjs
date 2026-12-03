#!/usr/bin/env node
// A fake Windows machine in a container, for the RPA Control end-to-end test (deploy/test/control-e2e.sh): RPA Control's
// reference machine (images/control/protocol/fake-machine.mjs) with a software key, enrolled with a token, then kept
// connected on the machine leg. Its runner answers what a desktop run of the test's steps asks: hello, run.begin,
// run.heartbeat and run.end (the reference runner), app.launch, resolve, act and the window calls. A read answers with
// the machine's own name, so a run's output names the machine whose runner it reached. A target whose automationId is
// "slow" resolves only after most of the step's timeout, so a test can hold a machine busy; one whose automationId
// starts with "long-" takes a second to read, so a run of many such steps is long enough to fail RPA Control over in
// the middle of it. The machine announces the resumable data channel and speaks its frames (as the RPA Supervisor's
// connector does), so a run survives the loss of the RPA Control replica that relayed it.
//
// Settings (environment): RPA_E2E_CONTROL_URL (https://host:port of RPA Control), RPA_E2E_MACHINE_NAME,
// RPA_E2E_TOKEN_FILE (the enrollment token, never in the environment), RPA_E2E_CA_FILE (the PEM certificate of the
// authority that made RPA Control's certificate: the only one trusted). Logs one line per event of the machine (the
// tests take each line's time from the container runtime): never the token, a key, a signature or a channel secret.
// Each step the runner runs is one
// line "step <automationId> run <runId>", which the test counts: a step that ran twice shows twice. Node 22, no
// dependencies.
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { FakeMachine, InProcessRunner } from '../../images/control/protocol/fake-machine.mjs';
import { CONTROL_PATHS } from '../../images/control/protocol/limits.mjs';
import { RESUME_FEATURE } from '../../images/control/protocol/resumable.mjs';

const env = process.env;
const url = env.RPA_E2E_CONTROL_URL ?? '';
const name = env.RPA_E2E_MACHINE_NAME ?? '';
const say = (line) => process.stdout.write(`[${name || 'machine'}] ${line}\n`);
const stop = (line) => {
  process.stderr.write(`[${name || 'machine'}] ${line}\n`);
  process.exit(1);
};
if (!/^https:\/\/[a-z0-9.-]+:[0-9]+$/.test(url)) stop('RPA_E2E_CONTROL_URL must be https://<host>:<port>');
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) stop('RPA_E2E_MACHINE_NAME must be a machine name');
const read = (setting) => {
  try {
    return readFileSync(env[setting] ?? '', 'utf8').trim();
  } catch (err) {
    return stop(`${setting}: the file could not be read (${err.code ?? 'error'})`);
  }
};
const token = read('RPA_E2E_TOKEN_FILE');
const ca = read('RPA_E2E_CA_FILE');

/** How long a "slow" target takes to resolve, at most. */
const SLOW_MS = 25_000;
/** How long a "long-" target takes to read. */
const LONG_STEP_MS = 1_000;
const NO_RUN = -32008;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Every method but hello and run.begin needs the run that holds the runner, as the real runner does. */
const needRun = (p, runner) => {
  if (!runner.run || p.runId !== runner.run.runId) throw InProcessRunner.error(NO_RUN, 'no_run', 'no_run: no active run with this runId');
};
const automationId = (target) => target?.path?.at(-1)?.automationId;
const WINDOW = { title: 'RPA end-to-end test', exe: 'Notepad.exe' };

const runner = new InProcessRunner({
  methods: {
    'app.launch': (p, r) => {
      needRun(p, r);
      return { pid: 4242 };
    },
    resolve: async (p, r) => {
      needRun(p, r);
      if (automationId(p.target) === 'slow') await sleep(Math.min(SLOW_MS, Math.max(0, (p.timeoutMs ?? 0) - 5_000)));
      return { candidate: 0 };
    },
    act: async (p, r) => {
      needRun(p, r);
      const id = automationId(p.target);
      say(`step ${typeof id === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(id) ? id : '-'} run ${p.runId}`);
      if (typeof id === 'string' && id.startsWith('long-')) await sleep(LONG_STEP_MS);
      return p.action === 'read' ? { text: name } : {};
    },
    isVisible: (p, r) => {
      needRun(p, r);
      return { visible: true };
    },
    snapshot: (p, r) => {
      needRun(p, r);
      return { window: WINDOW, nodes: [] };
    },
    windows: (p, r) => {
      needRun(p, r);
      return { windows: [{ ...WINDOW, automationId: '', className: 'Notepad', foreground: true }] };
    },
  },
});

const machine = new FakeMachine({ runner, tls: { ca }, maxStartDelayMs: 0, features: [RESUME_FEATURE], frames: true });

/** POST /v1/enroll: its status and, for a refusal, the protocol's error code only. */
function enrollOnce(body) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(CONTROL_PATHS.enroll, url), {
      method: 'POST', ca, timeout: 15_000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('no answer within 15 s'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

const errorCode = (text) => {
  try {
    const code = JSON.parse(text).error;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'no error code';
  } catch {
    return 'no error code';
  }
};

/** Enrolls, trying again for a minute while RPA Control is not reachable or answers 429 or 5xx. */
async function enroll() {
  const body = machine.enrollBody({ baseUrl: url, token, name });
  const until = Date.now() + 60_000;
  for (;;) {
    let why;
    try {
      const r = await enrollOnce(body);
      if (r.status === 200) return JSON.parse(r.text);
      why = `HTTP ${r.status} ${errorCode(r.text)}`;
      if (r.status !== 429 && r.status < 500) stop(`enrollment refused: ${why}`);
    } catch (err) {
      why = err.code ?? 'connection failed';
    }
    if (Date.now() > until) stop(`enrollment failed for a minute: ${why}`);
    say(`enrollment not answered yet (${why}), trying again`);
    await sleep(2_000);
  }
}

const answer = await enroll();
if (answer.name !== name || answer.status !== 'active' || typeof answer.machineId !== 'string') {
  stop(`enrollment answered name ${answer.name}, status ${answer.status}: expected ${name}, active`);
}
machine.machineId = answer.machineId;
say(`enrolled in pool ${answer.pool} as ${answer.machineId}`);

machine.on('welcome', (m) => say(`welcome: ${m.name} in pool ${m.pool}`));
machine.on('open', (channel) => say(`open ${channel}`));
machine.on('channel', (channel) => say(`data channel ${channel} open`));
machine.on('channelClosed', (channel) => say(`data channel ${channel} closed`));
machine.on('channelError', (err) => say(`data channel failed: ${err.code ?? err.name}${err.status ? ` ${err.status}` : ''}`));
machine.on('dataOpenRetry', (r) => say(`data channel ${r.channel} answered ${r.status}: opening it again in ${r.waitMs} ms (attempt ${r.attempt})`));
machine.on('held', (channel) => say(`data channel ${channel} dropped: held for a resume`));
machine.on('resume', (channel) => say(`resume asked for ${channel}`));
machine.on('resumed', (channel) => say(`data channel ${channel} resumed`));
machine.on('close', (info) => say(`machine leg closed: ${info.code} ${info.reason || ''}${info.sentByMachine ? ' (by the machine)' : ''}`));
machine.on('reconnecting', (r) => say(`connecting again (${r.action}) in ${r.delayMs} ms`));
machine.on('parked', (p) => say(`parked: ${p.code}`));
machine.on('revoked', () => say('revoked'));
machine.start(url);

const shutdown = () => {
  machine.close();
  setTimeout(() => process.exit(0), 200).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
