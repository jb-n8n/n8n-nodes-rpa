import { createHmac, timingSafeEqual, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { inspect } from 'node:util';
import { loadControlProtocol, notLeaderDelayMs } from '../control.js';

/**
 * The delivery of the node's audit events from this n8n process, by one of two routes the instance policy chooses (one
 * queue, two ways to send it), over HTTPS, in the format RPA Control delivers its own events in
 * (docs/reference/audit-events.md): POST, JSON lines (`application/x-ndjson`, one event per line, each ending with a
 * line feed), accepted on any 2xx answer.
 * - The direct route (audit.hmacKeyFile): straight to the receiver at audit.url, with `X-RPA-Signature: sha256=<hex>`
 *   (the HMAC-SHA256 of the body's bytes with the key of audit.hmacKeyFile).
 * - The route through RPA Control (audit.clientKeyFile): to its /v1/audit, with `Authorization: Bearer` and the audit
 *   key. A 200 means RPA Control stored the events; it delivers them to the receiver with its own, and keeps them until
 *   then. With certificate fingerprints in services.control for that address, one of them must be in the chain the
 *   server shows, checked before anything is sent.
 *
 * In memory: events wait in this process only. A failed delivery is tried again after a wait that doubles from
 * minBackoffMs to maxBackoffMs; on the direct route for retryMs from the moment an event was made, then the event is
 * dropped. Through RPA Control an event waits until it is stored (RPA Control answers, or answers again after a
 * restart, an outage or a 429 for too many events waiting there), but a request RPA Control refuses as malformed or too
 * large (400, 413) is split, down to one event, and that one event is dropped. A 503 from RPA Control is its replica
 * that does not lead (not_leader, the only 503 of its protocol): asked again on a new connection by the protocol's rule
 * for not_leader (control.ts notLeaderDelayMs), soon, and without lengthening the backoff; after a minute of nothing but
 * 503, every 30 s or so until another answer comes. At most maxWaiting events
 * wait (the oldest are dropped first). Every drop is counted, and the count rides on the next event that is sent
 * (`dropped`), so the receiver sees how many are missing where its `seq` numbers have a gap. Events that wait when the
 * process stops are lost on either route: only audit.required (event.ts) makes an action wait for its event.
 *
 * What this never does: follow a redirect (a 3xx is a failed attempt), wait more than requestTimeoutMs for an answer,
 * read the answer's body, send anything but https://, or put the key, the address's path or an answer into a log, an
 * error or a property JSON shows. It logs nothing at all.
 */

/** The signature header of every delivery. */
export const SIGNATURE_HEADER = 'X-RPA-Signature';

/** The numbers of the direct route, as the events page states them. */
export const DIRECT_DELIVERY = Object.freeze({
  /** How long an event is tried, from the moment it was made. */
  retryMs: 60_000,
  /** Events that wait at most, the batch being sent included. */
  maxWaiting: 1_000,
  /** Events in one request at most. */
  batchEvents: 100,
  /** Bytes in one request at most. */
  batchBytes: 1024 * 1024,
  /** A larger event is dropped (counted) instead of sent. */
  maxEventBytes: 64 * 1024,
  /** One request: no answer within this is a failed attempt. */
  requestTimeoutMs: 5_000,
  /** The first wait after a failed attempt; it doubles with each further one. */
  minBackoffMs: 1_000,
  /** The longest wait between two attempts. */
  maxBackoffMs: 16_000,
});

/** RPA Control's path for audit events (rpa-control/1, CONTROL_PATHS.audit). */
export const CONTROL_AUDIT_PATH = '/v1/audit';

/**
 * Where events go: the address, its host (the only part shown), the key (the HMAC key, or the audit key through RPA
 * Control; no JSON or inspection shows it or the address), the route, and the fingerprints one of which the server's
 * chain must hold (through RPA Control, when services.control lists some).
 */
export interface AuditTarget {
  readonly url: string;
  readonly host: string;
  readonly key: string;
  readonly via: 'receiver' | 'control';
  readonly pins: readonly string[];
}

/** An AuditTarget whose key and address no JSON, String() or util.inspect shows. */
export function auditTarget(url: string, host: string, key: string, opts: { via?: 'receiver' | 'control'; pins?: readonly string[] } = {}): AuditTarget {
  const target = { host, via: opts.via ?? 'receiver', pins: Object.freeze([...(opts.pins ?? [])]) } as AuditTarget;
  Object.defineProperty(target, 'url', { value: url, enumerable: false });
  Object.defineProperty(target, 'key', { value: key, enumerable: false });
  Object.defineProperty(target, 'toString', { value: () => '[audit receiver]', enumerable: false });
  Object.defineProperty(target, inspect.custom, { value: () => `{ host: ${host}, url: [hidden], key: [hidden] }`, enumerable: false });
  return Object.freeze(target);
}

/** The X-RPA-Signature value of a body: sha256= and the HMAC-SHA256 of its bytes with the key, in lowercase hex. */
export function signBody(key: string, body: Buffer): string {
  return `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
}

/** Whether `header` is the signature of `body` with `key` (compared in constant time): the receiver's check. */
export function verifySignature(key: string, body: Buffer, header: unknown): boolean {
  const m = /^sha256=([0-9a-f]{64})$/.exec(typeof header === 'string' ? header : '');
  if (!m) return false;
  return timingSafeEqual(createHmac('sha256', key).update(body).digest(), Buffer.from(m[1], 'hex'));
}

/**
 * Why a request was not accepted: a status (with its Retry-After as sent), or a code. Never a message, an answer or the
 * address.
 */
export interface PostFailure {
  status?: number;
  retryAfter?: string;
  code?: string;
}

/** The SHA-256 fingerprint of a certificate, 64 lowercase hex digits. */
const fingerprintOf = (cert: PeerCertificate): string | undefined => {
  try {
    return new X509Certificate(cert.raw).fingerprint256.replace(/:/g, '').toLowerCase();
  } catch {
    return undefined;
  }
};

/**
 * The server's check with pinned fingerprints: the host name as always, then one certificate of the chain the server
 * showed (its own, or one that issued it) must have one of the fingerprints. Runs in the handshake, before a byte of the
 * request is sent.
 */
export function pinnedServerCheck(pins: readonly string[]) {
  return (host: string, cert: PeerCertificate): Error | undefined => {
    const wrong = checkServerIdentity(host, cert);
    if (wrong) return wrong;
    const seen = new Set<PeerCertificate>();
    for (let c: PeerCertificate | undefined = cert; c && !seen.has(c); c = (c as { issuerCertificate?: PeerCertificate }).issuerCertificate) {
      seen.add(c);
      const fp = fingerprintOf(c);
      if (fp !== undefined && pins.includes(fp)) return undefined;
    }
    return Object.assign(new Error('no pinned certificate in the chain'), { code: 'EPINNED' });
  };
}

/**
 * POSTs a body to the target over HTTPS. Resolves on a 2xx answer; rejects with a PostFailure otherwise: { status } for
 * another answer (a redirect included: it is not followed), or { code } for no answer in time (ETIMEDOUT), a TLS or
 * network error (its code; EPINNED: no pinned certificate in the chain), or an address that is not https:// (ENOTHTTPS).
 * The answer's body is not read.
 */
export function postBatch(target: AuditTarget, body: Buffer, opts: { timeoutMs?: number; ca?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (f: PostFailure) => reject(f);
    let url: URL;
    try {
      url = target.via === 'control' ? new URL(CONTROL_AUDIT_PATH, target.url) : new URL(target.url);
    } catch {
      fail({ code: 'EINVALIDURL' });
      return;
    }
    if (url.protocol !== 'https:') {
      fail({ code: 'ENOTHTTPS' });
      return;
    }
    const req = request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-ndjson',
        'Content-Length': String(body.length),
        ...(target.via === 'control' ? { Authorization: `Bearer ${target.key}` } : { [SIGNATURE_HEADER]: signBody(target.key, body) }),
        'User-Agent': 'rpa-node',
      },
      minVersion: 'TLSv1.2',
      ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
      ...(target.pins.length > 0 ? { checkServerIdentity: pinnedServerCheck(target.pins), agent: false as const } : {}),
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })), opts.timeoutMs ?? DIRECT_DELIVERY.requestTimeoutMs);
    req.on('response', (res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      // The answer's body is never read: the status is the answer.
      res.on('error', () => undefined);
      res.destroy();
      const retryAfter = res.headers['retry-after'];
      if (status >= 200 && status < 300) resolve();
      else fail({ status, ...(typeof retryAfter === 'string' ? { retryAfter } : {}) });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      fail({ code: typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'error' });
    });
    req.end(body);
  });
}

/** An event waiting: its target, the event, when it was made, and how its sender learns whether it was accepted. */
interface Entry {
  target: AuditTarget;
  event: Record<string, unknown>;
  at: number;
  settle: (accepted: boolean) => void;
}

export interface DirectRouteOptions {
  /** The clock events are aged by (ms). Default Date.now. */
  now?: () => number;
  /** A CA certificate (PEM) to trust besides the system's: for tests only (an operator uses NODE_EXTRA_CA_CERTS). */
  ca?: string;
  retryMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  /** A number in [0, 1): the random part of a wait after a 503 from RPA Control. Default Math.random. */
  random?: () => number;
}

const sameTarget = (a: AuditTarget, b: AuditTarget) => a === b || (a.url === b.url && a.key === b.key && a.via === b.via && a.pins.join() === b.pins.join());

/** The delivery of one process: a queue in memory, one request at a time, in the order events were made. */
export class DirectRoute {
  /** Counts of this process: events delivered, failed attempts, events dropped. */
  readonly stats = { delivered: 0, failures: 0, dropped: 0 };
  private readonly queue: Entry[] = [];
  private sending: Entry[] | undefined;
  /** Drops not yet reported to the receiver: added to the next event that is sent. */
  private pendingDropped = 0;
  private attempts = 0;
  /** 503 answers from RPA Control in a row (its replica that does not lead): they do not count in attempts. */
  private notLeader = 0;
  /** When the first of those 503 answers came, on the clock `now`: after a minute of them the waits are longer. */
  private leaderlessSince: number | undefined;
  /** An event that is waited for arrived while a request was in flight: the next attempt is at once. */
  private urgent = false;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  /** The largest batch: halved on each 413 answer, for the life of the process. */
  private limit: { events: number; bytes: number } = { events: DIRECT_DELIVERY.batchEvents, bytes: DIRECT_DELIVERY.batchBytes };
  private closed = false;
  private readonly o: Required<Omit<DirectRouteOptions, 'ca'>> & { ca?: string };

  constructor(options: DirectRouteOptions = {}) {
    this.o = {
      now: options.now ?? Date.now,
      retryMs: options.retryMs ?? DIRECT_DELIVERY.retryMs,
      minBackoffMs: options.minBackoffMs ?? DIRECT_DELIVERY.minBackoffMs,
      maxBackoffMs: options.maxBackoffMs ?? DIRECT_DELIVERY.maxBackoffMs,
      requestTimeoutMs: options.requestTimeoutMs ?? DIRECT_DELIVERY.requestTimeoutMs,
      random: options.random ?? Math.random,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    };
  }

  /** Events waiting, the batch being sent included. */
  get waiting(): number {
    return this.queue.length + (this.sending?.length ?? 0);
  }

  /**
   * Queues one event for the target. Resolves true once the receiver accepted it, false when it was dropped (too old,
   * too many waiting, too large). Never rejects. The caller decides how long to wait for it (event.ts).
   */
  send(target: AuditTarget, event: Record<string, unknown>, opts: { now?: boolean } = {}): Promise<boolean> {
    return new Promise<boolean>((settle) => {
      const entry: Entry = { target, event, at: this.o.now(), settle };
      let size: number;
      try {
        size = Buffer.byteLength(`${JSON.stringify(event)}\n`, 'utf8');
      } catch {
        size = Number.POSITIVE_INFINITY;
      }
      if (this.closed || size > DIRECT_DELIVERY.maxEventBytes) {
        this.drop(entry);
        return;
      }
      this.queue.push(entry);
      while (this.waiting > DIRECT_DELIVERY.maxWaiting && this.queue.length > 0) this.drop(this.queue.shift()!);
      if (opts.now) this.hurry();
      this.schedule(0);
    });
  }

  /** Tries the waiting events now (tests, and the stop). Resolves when that attempt has ended. */
  async deliverNow(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.pump();
  }

  /**
   * Stops: nothing more is sent, and every waiting event is dropped. The events of a request in flight are settled when
   * that request ends: accepted if the receiver took them, dropped otherwise (never left waiting).
   */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const e of this.queue.splice(0)) this.drop(e);
  }

  /**
   * An event someone waits for (audit.required): the next attempt is now, not after a backoff. A pending backoff is
   * cancelled; a request in flight is not doubled, but the attempt after it comes at once whatever it answers. One
   * request at a time and the order of the events stay as they are.
   */
  private hurry(): void {
    if (this.sending !== undefined) {
      this.urgent = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private drop(e: Entry): void {
    const carried = typeof e.event.dropped === 'number' ? e.event.dropped : 0;
    this.pendingDropped += 1 + carried;
    this.stats.dropped++;
    e.settle(false);
  }

  private schedule(ms: number): void {
    if (this.closed || this.timer !== undefined || this.sending !== undefined || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pump();
    }, ms);
    this.timer.unref?.();
  }

  private pump(): Promise<void> {
    if (this.closed || this.sending !== undefined) return Promise.resolve();
    const now = this.o.now();
    // Oldest first: the events past their time are at the front. Through RPA Control an event has no time limit.
    while (this.queue.length > 0 && this.queue[0].target.via === 'receiver' && now - this.queue[0].at >= this.o.retryMs) this.drop(this.queue.shift()!);
    if (this.queue.length === 0) {
      this.attempts = 0;
      return Promise.resolve();
    }
    const target = this.queue[0].target;
    const batch: Entry[] = [];
    let bytes = 0;
    for (const e of this.queue) {
      if (!sameTarget(e.target, target) || batch.length >= this.limit.events) break;
      if (batch.length === 0 && this.pendingDropped > 0) {
        // The count of the events dropped so far rides on the next event sent, and stays on it if it is sent again.
        e.event.dropped = (typeof e.event.dropped === 'number' ? e.event.dropped : 0) + this.pendingDropped;
        this.pendingDropped = 0;
      }
      const size = Buffer.byteLength(`${JSON.stringify(e.event)}\n`, 'utf8');
      if (batch.length > 0 && bytes + size > this.limit.bytes) break;
      batch.push(e);
      bytes += size;
    }
    this.queue.splice(0, batch.length);
    this.sending = batch;
    const body = Buffer.from(batch.map((e) => `${JSON.stringify(e.event)}\n`).join(''), 'utf8');
    this.inFlight = postBatch(target, body, { timeoutMs: this.o.requestTimeoutMs, ...(this.o.ca !== undefined ? { ca: this.o.ca } : {}) }).then(
      () => {
        this.sending = undefined;
        this.attempts = 0;
        this.notLeader = 0;
        this.leaderlessSince = undefined;
        this.urgent = false;
        this.stats.delivered += batch.length;
        for (const e of batch) e.settle(true);
        this.schedule(0);
      },
      (failure: PostFailure) => {
        this.sending = undefined;
        // Back to the front, in their order: the events behind them wait, so the receiver gets them in order.
        this.queue.unshift(...batch);
        if (this.closed) {
          // Stopped while this request was in flight: no attempt follows, so its events are dropped as the waiting ones were.
          for (const e of this.queue.splice(0)) this.drop(e);
          return;
        }
        const notLeader = target.via === 'control' && failure?.status === 503;
        if (!notLeader) {
          // Any other answer, or none, ends a row of 503 answers.
          this.notLeader = 0;
          this.leaderlessSince = undefined;
        }
        // RPA Control refuses a request it cannot store (400, 413) the same way every time: split, then dropped alone.
        const refusedByControl = target.via === 'control' && (failure?.status === 400 || failure?.status === 413);
        if ((failure?.status === 413 || refusedByControl) && batch.length > 1) {
          // Too large for the receiver: an answer, not an outage. Sent again at once in halves.
          this.limit = { events: Math.max(1, Math.floor(batch.length / 2)), bytes: Math.max(1, Math.floor(bytes / 2)) };
          this.schedule(0);
          return;
        }
        if (refusedByControl) {
          // That event was the one refused: it is dropped (counted), and the batches go back to their full size (RPA
          // Control takes as many events in one request as this sends).
          this.drop(this.queue.shift()!);
          this.limit = { events: DIRECT_DELIVERY.batchEvents, bytes: DIRECT_DELIVERY.batchBytes };
          this.schedule(0);
          return;
        }
        this.stats.failures++;
        if (notLeader) {
          // RPA Control's replica that does not lead: with two behind a Service, the next new connection most likely
          // reaches the leader. postBatch reads no body and closes every connection, so the next try is a new one.
          // After a minute of nothing but 503 no replica leads, and the next tries come every 30 s or so until one does.
          const row = this.notLeader++;
          this.leaderlessSince ??= this.o.now();
          const leaderlessMs = this.o.now() - this.leaderlessSince;
          const urgent = this.urgent;
          this.urgent = false;
          void loadControlProtocol()
            .then((protocol) => {
              const asked = failure.retryAfter === undefined ? null : protocol.retryAfterSeconds([failure.retryAfter]);
              return notLeaderDelayMs(protocol, row, { ...(asked === null ? {} : { retryAfterSeconds: asked }), random: this.o.random(), leaderlessMs });
            })
            // Without the protocol module (it did not load): the first wait of the backoff.
            .catch(() => this.o.minBackoffMs)
            .then((wait) => this.schedule(urgent ? 0 : wait));
          return;
        }
        this.attempts++;
        const backoff = Math.min(this.o.maxBackoffMs, this.o.minBackoffMs * 2 ** Math.min(this.attempts - 1, 20));
        this.schedule(this.urgent ? 0 : backoff);
        this.urgent = false;
      },
    ).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }
}

let route: DirectRoute | undefined;
/** The direct route of this process: one per n8n process (a main instance, each worker, each webhook processor). */
export function directRoute(): Pick<DirectRoute, 'send'> {
  route ??= new DirectRoute();
  return route;
}
