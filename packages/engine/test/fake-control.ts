// A fake RPA Control for engine tests: the worker leg of rpa-control/1 over TLS, in front of fake desktop runners
// (fake-runner.ts) that stand in for the machines. In the order the service checks a request: the path, leadership
// (503 with Retry-After: 1), the client key (looked up, timing-safe, before anything else of the request is parsed),
// the key's cap on waiting connects (rate_limited), the rest of the request with the protocol's own parser, the policy
// hash when asked to (present, nothing more), the scope, a revoked machine; then it answers 101 at once, pings while
// the worker waits, serves the line first come first served, opens the machine's runner (as the machine's connector
// does, with the runner's token), sends `ready`, and carries messages both ways. A machine that does not open in time
// is skipped until its next heartbeat and the waiter goes back to the head of the line; a worker that leaves the line
// is removed before any machine is opened for it; a machine is reserved from the open until the channel closes. A
// close from either side ends the other with 1001 and an empty reason, never the peer's code; a worker's runner_busy
// (4423) skips the machine until its next heartbeat. When the wait ends the worker's connection closes with
// no_free_machine (4503). Frames are relayed one by one with back pressure: when one side's socket is full, reading
// from the other pauses until it drains, so the fake never holds a whole data-channel message.
//
// With `resumable`, the fake also plays RPA Control and the machine of a resumable data channel (rpa-control/1,
// Resumable data channel): a worker that announces the feature gets channelFeatures and a channelSecret in `ready`, and
// the machine's side of the channel is a ResumableWindow (the shared state machine) in front of the runner's
// connection, which stays open while the worker's connection is down. resume=<channel> is routed by the fake's own
// record of the channel; tests drop, cut, stall and refuse through the hooks below.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, type PeerCertificate, type TLSSocket } from 'node:tls';
import { CONTROL_ERRORS, CONTROL_LIMITS, CONTROL_PATHS, ControlProtocolError, type ControlErrorCode } from '../src/desktop/control-protocol.js';
import {
  controlErrorAnswer, controlNameKey, controlReadyMessage, parseClientKey, parseConnectRequest, type ControlConnectRequest,
} from './control-service.js';
import { fingerprintOf, MAX_MESSAGE_BYTES } from '../src/desktop/client.js';
import { RUNNER_PATH } from '../src/desktop/protocol.js';
import {
  decodeResumableFrame, encodeResumableFrame, RESUME_ERRORS, RESUME_FEATURE, RESUME_LIMITS, ResumableChannelError, ResumableWindow,
} from '../src/desktop/resumable.js';
import { acceptKey, encodeFrame, FrameReader, OPCODE } from '../src/desktop/ws.js';
import type { FakeRunner } from './fake-runner.js';
import { selfSignedCert } from './fake-runner-cert.js';

export interface FakeControlMachine {
  name: string;
  pool: string;
  runner: FakeRunner;
  /** The machine does not answer an open (its runner never opens). */
  dead?: boolean;
  /** The machine opens its runner only this long after it was picked (a slow open). */
  openDelayMs?: number;
}

export interface FakeControlOptions {
  machines: FakeControlMachine[];
  /** The client key the fake accepts (default: a new one). */
  clientKey?: string;
  /** The pools the client key reaches (default: every machine's). */
  pools?: string[];
  /** RPA_CONTROL_REQUIRE_POLICY=1: a request without X-RPA-Policy-Hash is refused (only its presence is checked). */
  requirePolicy?: boolean;
  /** The next this many requests are answered as the replica that does not lead. */
  notLeaderTimes?: number;
  /** The key's cap on connects waiting in the line at once (rate_limited beyond it). */
  maxWaiting?: number;
  /** How often the fake pings a waiting worker (default: the protocol's 20 s). */
  pingMs?: number;
  /** How long a machine has to open after it was picked (default: the protocol's 10 s). */
  openTimeoutMs?: number;
  /** How often the machines' heartbeats arrive: a skipped machine is offered again after the next one. */
  heartbeatMs?: number;
  /** The features the machines declare, sent to the worker in `ready`. */
  features?: string[];
  /** RPA Control and its machines support the resumable channel: a worker that announces it gets one. */
  resumable?: boolean;
  /** How long the machine waits before it acknowledges what it received below 1 MiB (default: the protocol's 1 s). */
  ackDelayMs?: number;
}

const REASONS: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 409: 'Conflict', 410: 'Gone', 413: 'Payload Too Large', 429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable',
};

interface Waiter {
  socket: Duplex;
  request: ControlConnectRequest;
  candidates: FakeControlMachine[];
  deadline: number;
  done: boolean;
  pinger: NodeJS.Timeout;
  expiry: NodeJS.Timeout;
  /** Reads the worker's frames while it waits (pongs and a close only). */
  onData?: (chunk: Buffer) => void;
  /** The worker announced the resumable channel (X-RPA-Features). */
  announced: boolean;
}

const REFUSAL_STATUS: Record<string, number> = { channel_unknown: RESUME_ERRORS.channel_unknown.http };

export class FakeControl {
  readonly clientKey: string;
  /** The certificate (PEM) the fake serves, self-signed for "localhost": the CA a client trusts. */
  readonly ca: string;
  port = 0;
  url = '';
  /** Every request that passed the parser, in order. */
  readonly requests: ControlConnectRequest[] = [];
  /** Every channel opened. */
  readonly channels: { machine: string; channel: string }[] = [];
  /** Every refusal, in order: before the upgrade (status) or after it (close). */
  readonly refusals: { status?: number; close?: number; code: string }[] = [];
  /** Every open the fake tried, in order (the machine's name). */
  readonly opens: string[] = [];
  /** Every byte the worker sent after `ready`, per channel (all its connections, resumes included). */
  readonly wire = new Map<string, Buffer[]>();
  /** The X-RPA-Features value of every request, in order (undefined: none). */
  readonly announced: (string | undefined)[] = [];
  /** Every resumable channel, in the order opened. */
  readonly resumable: FakeResumeChannel[] = [];
  /** The next resume requests are refused with these codes, one each (over HTTP, as RPA Control refuses). */
  readonly resumeRefusals: string[] = [];
  /** The next resume requests get these answers from something in front of RPA Control (a load balancer), one each. */
  readonly resumeForeign: { status: number; body?: string }[] = [];
  /** The machine refuses the next `resume` frames with these codes, one each. */
  readonly machineRefusals: ('resume_refused' | 'resume_lost')[] = [];
  /** The next this many `resume` frames end their connection instead of an answer (a drop during the exchange). */
  dropResumeExchanges = 0;
  /** Armed by cutNextFrame: the next data frame to a worker of at least this size is cut off by a drop. */
  cutAtBytes: number | undefined;
  private readonly machines: FakeControlMachine[];
  private readonly pools: Set<string>;
  private readonly revoked = new Set<string>();
  /** Reserved from the open until the channel closes. */
  private readonly reserved = new Set<string>();
  /** Not offered again until the next heartbeat. */
  private readonly skipped = new Set<string>();
  private readonly line: Waiter[] = [];
  private readonly sockets = new Set<Duplex>();
  private readonly server: Server;
  private readonly cert = selfSignedCert('localhost');
  private readonly heartbeats: NodeJS.Timeout;
  private readonly ticker: NodeJS.Timeout;
  private notLeaderTimes: number;
  private pumping = false;

  private constructor(private readonly opts: FakeControlOptions) {
    this.clientKey = opts.clientKey ?? `rpa_ck_${randomBytes(32).toString('base64url')}`;
    this.machines = opts.machines;
    this.pools = new Set((opts.pools ?? opts.machines.map((m) => m.pool)).map(controlNameKey));
    this.notLeaderTimes = opts.notLeaderTimes ?? 0;
    this.ca = this.cert.cert;
    this.server = createServer({ key: this.cert.key, cert: this.cert.cert }, (_req, res) => { res.writeHead(404); res.end(); });
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => { void this.onUpgrade(req, socket, head); });
    this.server.on('tlsClientError', () => undefined);
    this.heartbeats = setInterval(() => { this.skipped.clear(); this.pump(); }, opts.heartbeatMs ?? CONTROL_LIMITS.heartbeatIntervalMs);
    // The runners' locks change without telling the fake (another n8n's run ending): look again now and then.
    this.ticker = setInterval(() => this.pump(), 25);
  }

  static async start(opts: FakeControlOptions): Promise<FakeControl> {
    const c = new FakeControl(opts);
    await new Promise<void>((resolve) => c.server.listen(0, '127.0.0.1', resolve));
    c.port = (c.server.address() as { port: number }).port;
    c.url = `wss://localhost:${c.port}`;
    return c;
  }

  /** An admin revokes the machine: a request for it gets machine_revoked, and so does a worker waiting for it. */
  revoke(name: string): void {
    this.revoked.add(controlNameKey(name));
    for (const w of [...this.line]) {
      const t = w.request.target;
      if ('machine' in t && controlNameKey(t.machine) === controlNameKey(name)) this.endWait(w, 'machine_revoked');
    }
  }

  /** Workers waiting in the line now. */
  get waiting(): number {
    return this.line.length;
  }

  /** The network drops every worker connection of a resumable channel; the machines keep their runners. */
  dropWorker(): void {
    for (const c of this.resumable) c.worker?.destroy();
  }

  /** The next data frame of at least `bytes` to a worker arrives in part only: its connection drops in the middle. */
  cutNextFrame(bytes = 0): void {
    this.cutAtBytes = bytes;
  }

  /** @internal The channel's machine: whether the next frame of this size is the one to cut (and disarms). */
  takeCut(bytes: number): boolean {
    if (this.cutAtBytes === undefined || bytes < this.cutAtBytes) return false;
    this.cutAtBytes = undefined;
    return true;
  }

  /** @internal A resumable channel ended: its machine is free again. */
  release(name: string): void {
    this.reserved.delete(controlNameKey(name));
    this.pump();
  }

  /** @internal Tracks a socket so that close() ends it. */
  own(socket: Duplex): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeats);
    clearInterval(this.ticker);
    for (const w of this.line.splice(0)) { clearInterval(w.pinger); clearTimeout(w.expiry); }
    for (const s of this.sockets) s.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private refuse(socket: Duplex, code: ControlErrorCode | 'channel_unknown', message: string): void {
    const status = REFUSAL_STATUS[code] ?? CONTROL_ERRORS[code as ControlErrorCode].http ?? 500;
    this.refusals.push({ status, code });
    const body = controlErrorAnswer(code, message);
    const retry = status === 503 || status === 429 ? `Retry-After: ${CONTROL_LIMITS.retryAfterSeconds}\r\n` : '';
    socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${retry}Connection: close\r\n\r\n${body}`);
  }

  private keyMatches(given: string): boolean {
    const a = createHash('sha256').update(given).digest();
    const b = createHash('sha256').update(this.clientKey).digest();
    return timingSafeEqual(a, b);
  }

  private async onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    const [path, query = ''] = (req.url ?? '').split(/\?(.*)/s);
    if (path !== CONTROL_PATHS.connect) { this.refuse(socket, 'invalid_message', 'Unknown path.'); return; }
    if (this.notLeaderTimes > 0) {
      this.notLeaderTimes--;
      this.refuse(socket, 'not_leader', 'This replica does not lead; try again.');
      return;
    }
    // The key first: a caller without a valid one learns nothing about the rest of its request.
    let key: string;
    try {
      key = parseClientKey(req.headers);
    } catch {
      this.refuse(socket, 'unauthorized', 'The client key is not valid.');
      return;
    }
    if (!this.keyMatches(key)) { this.refuse(socket, 'unauthorized', 'The client key is not valid.'); return; }
    if (this.opts.maxWaiting !== undefined && this.line.length >= this.opts.maxWaiting) {
      this.refuse(socket, 'rate_limited', 'Too many connects of this client key are waiting.');
      return;
    }
    let request: ControlConnectRequest;
    try {
      request = parseConnectRequest(query, req.headers);
    } catch (e) {
      if (!(e instanceof ControlProtocolError)) throw e;
      this.refuse(socket, e.code, e.message);
      return;
    }
    if (this.opts.requirePolicy && request.policyHash === undefined) { this.refuse(socket, 'policy_invalid', 'This service needs the policy hash.'); return; }
    this.requests.push(request);
    const features = req.headers['x-rpa-features'];
    this.announced.push(typeof features === 'string' ? features : undefined);
    const announced = typeof features === 'string' && features.split(',').some((t) => t.replace(/^[ \t]+|[ \t]+$/g, '') === RESUME_FEATURE);
    const t = request.target;
    if ('resume' in t) {
      if (!this.opts.resumable) { this.refuse(socket, 'invalid_message', 'Resuming a channel is not accepted in this version.'); return; }
      const code = this.resumeRefusals.shift();
      if (code !== undefined) { this.refuse(socket, code as ControlErrorCode, 'Refused for the test.'); return; }
      const foreign = this.resumeForeign.shift();
      if (foreign) {
        this.refusals.push({ status: foreign.status, code: 'foreign' });
        const body = foreign.body ?? '';
        const type = body ? 'Content-Type: text/html\r\n' : '';
        socket.end(`HTTP/1.1 ${foreign.status} ${REASONS[foreign.status] ?? 'Error'}\r\n${type}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }
      // Routed by the fake's own record of the channel, for this client key (the only one), while it has not ended.
      const channel = this.resumable.find((c) => c.channel === t.resume && !c.ended);
      if (!channel) { this.refuse(socket, 'channel_unknown', 'No such channel.'); return; }
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key'] ?? ''))}\r\n\r\n`);
      socket.write(encodeFrame(OPCODE.text, Buffer.from(JSON.stringify({ type: 'ready', machine: channel.machine, channel: channel.channel, channelFeatures: [RESUME_FEATURE] })), false));
      channel.connect(socket, head);
      return;
    }
    const candidates = 'machine' in t
      ? this.machines.filter((m) => controlNameKey(m.name) === controlNameKey(t.machine))
      : this.machines.filter((m) => controlNameKey(m.pool) === controlNameKey(t.pool));
    if (candidates.length === 0 || candidates.some((m) => !this.pools.has(controlNameKey(m.pool)))) {
      this.refuse(socket, 'forbidden', 'This client key cannot reach that machine or pool.');
      return;
    }
    if ('machine' in t && this.revoked.has(controlNameKey(t.machine))) { this.refuse(socket, 'machine_revoked', 'The machine was revoked.'); return; }
    if (request.waitMs === 0 && !candidates.some((m) => this.free(m))) { this.refuse(socket, 'no_free_machine', 'No machine was free.'); return; }

    // Accepted: 101 at once, then pings while the worker waits in the line.
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key'] ?? ''))}\r\n\r\n`);
    const waiter: Waiter = {
      socket, request, candidates, deadline: Date.now() + request.waitMs, done: false, announced,
      pinger: setInterval(() => socket.write(encodeFrame(OPCODE.ping, Buffer.alloc(0), false)), this.opts.pingMs ?? CONTROL_LIMITS.pingIntervalMs),
      expiry: setTimeout(() => this.endWait(waiter, 'no_free_machine'), request.waitMs),
    };
    // A worker that leaves the line is removed before any machine is opened for it.
    socket.on('close', () => this.leave(waiter));
    // While it waits, the worker may only answer pings (and close).
    const reader = new FrameReader(true, CONTROL_LIMITS.maxPreAuthMessageBytes);
    const onData = (chunk: Buffer) => {
      try {
        for (const f of reader.push(chunk)) if (f.opcode === OPCODE.close) socket.destroy();
      } catch {
        socket.destroy();
      }
    };
    socket.on('data', onData);
    if (head.length) onData(head);
    waiter.onData = onData;
    this.line.push(waiter);
    this.pump();
  }

  private free(m: FakeControlMachine): boolean {
    const name = controlNameKey(m.name);
    return !this.revoked.has(name) && !this.reserved.has(name) && !this.skipped.has(name) && !m.runner.run;
  }

  private leave(w: Waiter): void {
    clearInterval(w.pinger);
    clearTimeout(w.expiry);
    const at = this.line.indexOf(w);
    if (at >= 0) this.line.splice(at, 1);
  }

  /** Ends a wait with an error: the worker's connection closes with the code's close code and the code as reason. */
  private endWait(w: Waiter, code: ControlErrorCode): void {
    if (w.done) return;
    w.done = true;
    this.leave(w);
    const close = CONTROL_ERRORS[code].close!;
    this.refusals.push({ close, code });
    closeWith(w.socket, close, code);
  }

  /** First come, first served: the first waiter one of whose machines is free gets it. */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const w of [...this.line]) {
        if (w.done || w.socket.destroyed) { this.leave(w); continue; }
        const machine = w.candidates.find((m) => this.free(m));
        if (!machine) continue;
        this.leave(w);
        void this.open(w, machine);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async open(w: Waiter, machine: FakeControlMachine): Promise<void> {
    const name = controlNameKey(machine.name);
    this.reserved.add(name);
    this.opens.push(machine.name);
    let runner: { socket: TLSSocket; rest: Buffer };
    try {
      const opening = machine.dead ? new Promise<never>(() => undefined)
        : machine.openDelayMs ? new Promise<void>((r) => setTimeout(r, machine.openDelayMs)).then(() => openRunner(machine.runner))
          : openRunner(machine.runner);
      runner = await withTimeout(opening, this.opts.openTimeoutMs ?? CONTROL_LIMITS.openTimeoutMs);
    } catch {
      // Not opened in time: the machine is skipped until its next heartbeat, the waiter goes back to the head.
      this.reserved.delete(name);
      this.skipped.add(name);
      if (!w.done && !w.socket.destroyed) {
        this.line.unshift(w);
        w.pinger = setInterval(() => w.socket.write(encodeFrame(OPCODE.ping, Buffer.alloc(0), false)), this.opts.pingMs ?? CONTROL_LIMITS.pingIntervalMs);
        w.expiry = setTimeout(() => this.endWait(w, 'no_free_machine'), Math.max(0, w.deadline - Date.now()));
      }
      this.pump();
      return;
    }
    if (w.done || w.socket.destroyed) {
      // The worker left while the machine opened: the reservation ends with the channel it never used.
      this.reserved.delete(name);
      runner.socket.destroy();
      this.pump();
      return;
    }
    w.done = true;
    const channel = randomBytes(16).toString('hex');
    this.channels.push({ machine: machine.name, channel });
    this.sockets.add(runner.socket);
    w.socket.off('data', w.onData!);
    const wire: Buffer[] = [];
    this.wire.set(channel, wire);
    w.socket.on('data', (c: Buffer) => wire.push(c));
    if (this.opts.resumable && w.announced) {
      const secret = `rpa_ch_${randomBytes(32).toString('base64url')}`;
      const ready = { type: 'ready', machine: machine.name, channel, ...(this.opts.features ? { features: this.opts.features } : {}), channelFeatures: [RESUME_FEATURE], channelSecret: secret };
      w.socket.write(encodeFrame(OPCODE.text, Buffer.from(JSON.stringify(ready)), false));
      this.resumable.push(new FakeResumeChannel(this, machine.name, channel, secret, runner, w.socket, this.opts.ackDelayMs ?? RESUME_LIMITS.ackDelayMs));
      return;
    }
    w.socket.write(encodeFrame(OPCODE.text, Buffer.from(controlReadyMessage({ machine: machine.name, channel, features: this.opts.features })), false));
    let ended = false;
    const end = (worker: { code: number }, machineSide: { code: number }) => {
      if (ended) return;
      ended = true;
      this.reserved.delete(name);
      closeWith(w.socket, worker.code, '');
      closeWith(runner.socket, machineSide.code, '', true);
      this.pump();
    };
    w.socket.on('close', () => end({ code: 1001 }, { code: 1001 }));
    runner.socket.on('close', () => end({ code: 1001 }, { code: 1001 }));
    // Worker to machine: client frames, masked again for the runner; a close is not forwarded.
    relay(w.socket, true, (frame) => {
      if (frame.opcode === OPCODE.close) {
        if (frame.payload.length >= 2 && frame.payload.readUInt16BE(0) === CONTROL_ERRORS.runner_busy.close) this.skipped.add(name);
        end({ code: 1000 }, { code: 1001 });
        return;
      }
      if (frame.opcode === OPCODE.ping) { w.socket.write(encodeFrame(OPCODE.pong, frame.payload, false)); return; }
      if (frame.opcode === OPCODE.pong) return;
      forward(w.socket, runner.socket, encodeFrame(frame.opcode, frame.payload, true));
    }, () => end({ code: 1002 }, { code: 1001 }));
    // Machine to worker: server frames; a close is not forwarded.
    relay(runner.socket, false, (frame) => {
      if (frame.opcode === OPCODE.close) { end({ code: 1001 }, { code: 1000 }); return; }
      if (frame.opcode === OPCODE.ping) { runner.socket.write(encodeFrame(OPCODE.pong, frame.payload, true)); return; }
      if (frame.opcode === OPCODE.pong) return;
      forward(runner.socket, w.socket, encodeFrame(frame.opcode, frame.payload, false));
    }, () => end({ code: 1001 }, { code: 1002 }), runner.rest);
    runner.socket.resume();
  }
}

/** What the machine keeps of a data frame it sent: its bytes, set once the window gave it its seq. */
interface Held { frame?: Buffer }

/**
 * The machine's side of one resumable channel, with RPA Control's relay folded in: the runner's connection stays open
 * while the worker's is down; every runner message becomes a data frame the window numbers and keeps; a worker's data
 * frame is handed to the runner once. A new connection for the channel must start with `resume` and the secret.
 */
export class FakeResumeChannel {
  readonly window: ResumableWindow<Held>;
  /** The worker's connection the channel runs on now (undefined while it is down). */
  worker: Duplex | undefined;
  /** The kind of every frame from the worker, in order (`text` for a text message, which is not a frame). */
  readonly fromWorker: string[] = [];
  /** Resumes accepted. */
  resumes = 0;
  /** Data frames sent again after a resume. */
  replayed = 0;
  /** Data frames cut by a drop in the middle. */
  cuts = 0;
  ended = false;
  #ackTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly control: FakeControl, readonly machine: string, readonly channel: string, readonly secret: string,
    private readonly runner: { socket: TLSSocket; rest: Buffer }, worker: Duplex, private readonly ackDelayMs: number,
  ) {
    this.window = new ResumableWindow<Held>({ secret });
    this.connect(worker, Buffer.alloc(0), true);
    runner.socket.on('close', () => this.end());
    relay(runner.socket, false, (f) => {
      if (f.opcode === OPCODE.close) { this.end(); return; }
      if (f.opcode === OPCODE.ping) { runner.socket.write(encodeFrame(OPCODE.pong, f.payload, true)); return; }
      if (f.opcode === OPCODE.pong) return;
      this.fromRunner(f.opcode === OPCODE.text, f.payload);
    }, () => this.end(), runner.rest);
    runner.socket.resume();
  }

  /** A worker's connection for this channel: the first one, or one that must resume. */
  connect(socket: Duplex, head: Buffer, first = false): void {
    this.control.own(socket);
    if (first) this.worker = socket;
    const wire = this.control.wire.get(this.channel)!;
    if (!first) socket.on('data', (c: Buffer) => wire.push(c));
    const reader = new FrameReader(true, RESUME_LIMITS.maxFrameBytes);
    const onData = (chunk: Buffer) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const f of frames) {
        if (socket.destroyed) return;
        if (f.opcode === OPCODE.close) { closeWith(socket, 1000, ''); this.lost(socket); return; }
        if (f.opcode === OPCODE.ping) { socket.write(encodeFrame(OPCODE.pong, f.payload, false)); continue; }
        if (f.opcode === OPCODE.pong) continue;
        if (f.opcode === OPCODE.text) { this.fromWorker.push('text'); this.refuse(socket, 'invalid_message'); return; }
        this.fromSocket(socket, f.payload);
      }
    };
    socket.on('data', onData);
    socket.on('close', () => this.lost(socket));
    if (head.length) onData(head);
  }

  /** A connection went: the channel's own is a drop (it waits for a resume, or ends when it cannot resume). */
  private lost(socket: Duplex): void {
    if (socket !== this.worker) return;
    this.worker = undefined;
    if (this.ended) return;
    if (!this.window.drop().resume) this.end();
  }

  private fromSocket(socket: Duplex, message: Buffer): void {
    let frame;
    try {
      frame = decodeResumableFrame(message);
    } catch (e) {
      this.refuse(socket, e instanceof ResumableChannelError && e.code === 'too_large' ? 'too_large' : 'invalid_message');
      return;
    }
    this.fromWorker.push(frame.kind);
    if (socket !== this.worker) {
      // A new connection: `resume` first, else refused; a refused resume changes nothing on the channel.
      if (frame.kind !== 'resume') { this.refuse(socket, 'invalid_message'); return; }
      if (this.control.dropResumeExchanges > 0) { this.control.dropResumeExchanges--; socket.destroy(); return; }
      const forced = this.control.machineRefusals.shift();
      if (forced) { this.refuse(socket, forced); return; }
      let r;
      try {
        r = this.window.resume(frame.lastReceived, frame.secret);
      } catch (e) {
        const code = e instanceof ResumableChannelError && (e.code === 'resume_refused' || e.code === 'resume_lost') ? e.code : 'invalid_message';
        this.refuse(socket, code);
        return;
      }
      const old = this.worker;
      this.worker = socket;
      old?.destroy();
      this.resumes++;
      this.write(encodeResumableFrame({ kind: 'resumed', lastReceived: r.lastReceived }));
      for (const seq of r.replay) {
        this.replayed++;
        this.write(this.window.kept(seq)!.frame!);
      }
      return;
    }
    try {
      switch (frame.kind) {
        case 'data': {
          if (this.window.receive(frame.seq, frame.ack, message.length) === 'deliver') {
            const text = typeof frame.payload === 'string';
            this.runner.socket.write(encodeFrame(text ? OPCODE.text : OPCODE.binary, text ? Buffer.from(frame.payload as string) : Buffer.from(frame.payload as Uint8Array), true));
          }
          this.ackIfDue();
          return;
        }
        case 'ack':
          this.window.ack(frame.ack);
          return;
        case 'noresume':
          this.window.peerGaveUp();
          return;
        case 'end':
        case 'refuse':
          closeWith(socket, 1000, '');
          this.end();
          return;
        default:
          this.refuse(socket, 'invalid_message');
      }
    } catch {
      this.refuse(socket, 'invalid_message');
    }
  }

  /** A runner message: numbered and kept by the window, and sent when the worker's connection is up. */
  private fromRunner(text: boolean, payload: Buffer): void {
    if (this.ended) return;
    const held: Held = {};
    const sent = this.window.send(10 + payload.length, held);
    if (this.window.state().phase === 'ended') { this.end(); return; }
    if (sent.noresume) this.write(encodeResumableFrame({ kind: 'noresume' }));
    held.frame = encodeResumableFrame({ kind: 'data', seq: sent.seq, ack: sent.ack, payload: text ? payload.toString('utf8') : payload });
    this.write(held.frame, true);
  }

  private write(frame: Buffer, data = false): void {
    const worker = this.worker;
    if (!worker || worker.destroyed || this.window.state().phase !== 'open') return;
    const ws = encodeFrame(OPCODE.binary, frame, false);
    if (data && this.control.takeCut(frame.length)) {
      this.cuts++;
      worker.write(ws.subarray(0, Math.floor(ws.length / 2)), () => worker.destroy());
      return;
    }
    worker.write(ws);
  }

  private ackIfDue(): void {
    const due = this.window.ackDue();
    if (due === 'now') { this.sendAck(); return; }
    if (due === 'soon' && !this.#ackTimer) this.#ackTimer = setTimeout(() => this.sendAck(), this.ackDelayMs);
  }

  private sendAck(): void {
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    if (this.ended || !this.worker || this.window.ackDue() === 'none') return;
    this.write(encodeResumableFrame({ kind: 'ack', ack: this.window.takeAck() }));
  }

  private refuse(socket: Duplex, code: string): void {
    if (socket.destroyed) return;
    socket.write(encodeFrame(OPCODE.binary, encodeResumableFrame({ kind: 'refuse', code }), false));
    closeWith(socket, code === 'invalid_message' ? 4400 : code === 'too_large' ? 1009 : 1000, socket === this.worker ? code : '');
    if (socket === this.worker) this.end();
  }

  /** The channel is over: the machine closes its runner connection and the worker's, and is free again. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.#ackTimer);
    this.window.end();
    closeWith(this.runner.socket, 1000, '', true);
    if (this.worker) closeWith(this.worker, 1000, '');
    this.control.release(this.machine);
  }
}

/** Reads frames from `socket` (masked when `fromClient`) and hands each to `onFrame`; a protocol breach calls onBreach. */
function relay(socket: Duplex, fromClient: boolean, onFrame: (f: { opcode: number; payload: Buffer }) => void, onBreach: () => void, rest?: Buffer): void {
  const reader = new FrameReader(fromClient, MAX_MESSAGE_BYTES);
  const onData = (chunk: Buffer) => {
    let frames;
    try {
      frames = reader.push(chunk);
    } catch {
      onBreach();
      return;
    }
    for (const f of frames) onFrame(f);
  };
  socket.on('data', onData);
  if (rest?.length) onData(rest);
}

/** Writes a frame to `to`; when its buffer is full, `from` is not read until `to` drains (back pressure). */
function forward(from: Duplex, to: Duplex, frame: Buffer): void {
  if (to.write(frame) || from.isPaused()) return;
  from.pause();
  to.once('drain', () => from.resume());
}

/** Sends a close frame (masked toward a server) and ends the socket. */
function closeWith(socket: Duplex, code: number, reason: string, masked = false): void {
  if (socket.destroyed) return;
  const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2);
  socket.end(encodeFrame(OPCODE.close, payload, masked));
  setTimeout(() => socket.destroy(), 500).unref();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e: unknown) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

/**
 * Opens the fake runner as the machine's connector does: TLS that trusts only the runner's self-signed certificate and
 * pins its SHA-256 fingerprint (the pin stands in for the host name, which the certificate does not carry), then the
 * upgrade with the runner's token.
 */
function openRunner(runner: FakeRunner): Promise<{ socket: TLSSocket; rest: Buffer }> {
  const u = new URL(runner.url);
  return new Promise((resolve, reject) => {
    const pinned = (_host: string, cert: PeerCertificate) =>
      cert.raw && fingerprintOf(cert.raw) === runner.fingerprint ? undefined : new Error('the runner presented another certificate');
    const socket = tlsConnect({ host: u.hostname, port: Number(u.port), ca: runner.cert.cert, checkServerIdentity: pinned }, () => {
      socket.write(
        `GET ${RUNNER_PATH} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${runner.token}\r\n\r\n`,
      );
    });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf('\r\n\r\n');
      if (at < 0) return;
      socket.off('data', onData);
      socket.pause();
      if (!/^HTTP\/1\.1 101 /.test(head.toString('latin1'))) { socket.destroy(); reject(new Error('the runner refused the upgrade')); return; }
      resolve({ socket, rest: head.subarray(at + 4) });
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}
