// A fake RPA Control for engine tests: the worker leg of rpa-control/1 over TLS, in front of fake desktop runners
// (fake-runner.ts) that stand in for the machines. It checks the request with the protocol's own parser, the client key
// timing-safe, the policy hash when asked to, and the machine or pool; picks a free machine (waiting up to waitMs);
// answers 101 with X-RPA-Machine and X-RPA-Channel; and carries the frames to and from the machine's runner unchanged
// (it opens the runner with the runner's token, as the machine's connector does). Refusals carry the protocol's codes
// and statuses; a replica that does not lead answers 503 with Retry-After: 1.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import {
  CONTROL_ERRORS, CONTROL_HEADERS, CONTROL_LIMITS, CONTROL_PATHS, controlErrorAnswer, ControlProtocolError, parseConnectRequest,
  type ConnectRequest, type ControlErrorCode,
} from '../src/desktop/control-protocol.js';
import { fingerprintOf } from '../src/desktop/client.js';
import { RUNNER_PATH } from '../src/desktop/protocol.js';
import { acceptKey } from '../src/desktop/ws.js';
import type { FakeRunner } from './fake-runner.js';
import { selfSignedCert } from './fake-runner-cert.js';

export interface FakeControlMachine { name: string; pool: string; runner: FakeRunner }

export interface FakeControlOptions {
  machines: FakeControlMachine[];
  /** The client key the fake accepts (default: a new one). */
  clientKey?: string;
  /** The pools the client key reaches (default: every machine's). */
  pools?: string[];
  /** RPA_CONTROL_REQUIRE_POLICY=1: a request without X-RPA-Policy-Hash is refused. */
  requirePolicy?: boolean;
  /** The next this many requests are answered as the replica that does not lead. */
  notLeaderTimes?: number;
}

const REASONS: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 409: 'Conflict', 410: 'Gone', 413: 'Payload Too Large', 502: 'Bad Gateway', 503: 'Service Unavailable',
};

export class FakeControl {
  readonly clientKey: string;
  /** The certificate (PEM) the fake serves, self-signed for "localhost": the CA a client trusts. */
  readonly ca: string;
  port = 0;
  url = '';
  /** Every request that passed the parser, in order. */
  readonly requests: ConnectRequest[] = [];
  /** Every channel opened. */
  readonly channels: { machine: string; channel: string }[] = [];
  /** Every refusal, in order. */
  readonly refusals: { status: number; code: string }[] = [];
  private readonly machines: FakeControlMachine[];
  private readonly pools: Set<string>;
  private readonly revoked = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly sockets = new Set<Duplex>();
  private readonly server: Server;
  private readonly cert = selfSignedCert('localhost');
  private notLeaderTimes: number;

  private constructor(private readonly opts: FakeControlOptions) {
    this.clientKey = opts.clientKey ?? `rpa_ck_${randomBytes(32).toString('base64url')}`;
    this.machines = opts.machines;
    this.pools = new Set(opts.pools ?? opts.machines.map((m) => m.pool));
    this.notLeaderTimes = opts.notLeaderTimes ?? 0;
    this.ca = this.cert.cert;
    this.server = createServer({ key: this.cert.key, cert: this.cert.cert }, (_req, res) => { res.writeHead(404); res.end(); });
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => { void this.onUpgrade(req, socket, head); });
    this.server.on('tlsClientError', () => undefined);
  }

  static async start(opts: FakeControlOptions): Promise<FakeControl> {
    const c = new FakeControl(opts);
    await new Promise<void>((resolve) => c.server.listen(0, '127.0.0.1', resolve));
    c.port = (c.server.address() as { port: number }).port;
    c.url = `wss://localhost:${c.port}`;
    return c;
  }

  /** An admin revokes the machine: a request for it gets machine_revoked. */
  revoke(name: string): void {
    this.revoked.add(name);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private refuse(socket: Duplex, code: ControlErrorCode, message: string): void {
    const status = CONTROL_ERRORS[code].http ?? 500;
    this.refusals.push({ status, code });
    const body = controlErrorAnswer(code, message);
    const retry = code === 'not_leader' ? `Retry-After: ${CONTROL_LIMITS.retryAfterSeconds}\r\n` : '';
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
    let request: ConnectRequest;
    try {
      request = parseConnectRequest(query, req.headers);
    } catch (e) {
      if (!(e instanceof ControlProtocolError)) throw e;
      this.refuse(socket, e.code, e.message);
      return;
    }
    if (!this.keyMatches(request.clientKey)) { this.refuse(socket, 'unauthorized', 'The client key is not valid.'); return; }
    if (this.opts.requirePolicy && request.policyHash === undefined) { this.refuse(socket, 'policy_invalid', 'This service needs the instance policy hash.'); return; }
    this.requests.push(request);
    const t = request.target;
    const candidates = 'machine' in t ? this.machines.filter((m) => m.name === t.machine) : 'pool' in t ? this.machines.filter((m) => m.pool === t.pool) : [];
    if (candidates.length === 0 || candidates.some((m) => !this.pools.has(m.pool))) {
      this.refuse(socket, 'forbidden', 'This client key cannot reach that machine or pool.');
      return;
    }
    if ('machine' in t && this.revoked.has(t.machine)) { this.refuse(socket, 'machine_revoked', 'The machine was revoked.'); return; }
    const deadline = Date.now() + request.waitMs;
    let machine: FakeControlMachine | undefined;
    for (;;) {
      machine = candidates.find((m) => !this.revoked.has(m.name) && !this.busy.has(m.name) && !m.runner.run);
      if (machine || Date.now() >= deadline || socket.destroyed) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!machine) { this.refuse(socket, 'no_free_machine', `No machine was free within ${request.waitMs} ms.`); return; }
    this.busy.add(machine.name);
    let runner: { socket: TLSSocket; rest: Buffer };
    try {
      runner = await openRunner(machine.runner);
    } catch {
      this.busy.delete(machine.name);
      this.refuse(socket, 'internal_error', 'The machine did not open the channel.');
      return;
    }
    const channel = randomBytes(16).toString('hex');
    this.channels.push({ machine: machine.name, channel });
    const name = machine.name;
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key'] ?? ''))}\r\n`
      + `${CONTROL_HEADERS.machine}: ${name}\r\n${CONTROL_HEADERS.channel}: ${channel}\r\n\r\n`,
    );
    this.sockets.add(runner.socket);
    const end = () => { this.busy.delete(name); socket.destroy(); runner.socket.destroy(); };
    runner.socket.on('close', end);
    socket.on('close', end);
    if (runner.rest.length) socket.write(runner.rest);
    if (head.length) runner.socket.write(head);
    socket.pipe(runner.socket);
    runner.socket.pipe(socket);
  }
}

/**
 * Opens the fake runner as the machine's connector does: TLS with the runner's self-signed certificate pinned by its
 * SHA-256 fingerprint (the chain check is replaced by the pin, as in the engine's runner client), then the upgrade with
 * the runner's token.
 */
function openRunner(runner: FakeRunner): Promise<{ socket: TLSSocket; rest: Buffer }> {
  const u = new URL(runner.url);
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: u.hostname, port: Number(u.port), rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate(false)?.raw;
      if (!raw || fingerprintOf(raw) !== runner.fingerprint) { socket.destroy(); reject(new Error('the runner presented another certificate')); return; }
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
