import { createHmac, timingSafeEqual } from 'node:crypto';
import { request } from 'node:https';
import { inspect } from 'node:util';

/**
 * The direct route of audit events: from this n8n process straight to the receiver the instance policy names (audit.url),
 * over HTTPS, in the format RPA Control delivers its own events in (docs/reference/audit-events.md): POST, JSON lines
 * (`application/x-ndjson`, one event per line, each ending with a line feed), `X-RPA-Signature: sha256=<hex>` (the
 * HMAC-SHA256 of the body's bytes with the key of audit.hmacKeyFile), accepted on any 2xx answer.
 *
 * In memory: events wait in this process only. A failed delivery is tried again after a wait that doubles from
 * minBackoffMs to maxBackoffMs, for retryMs from the moment an event was made; then the event is dropped. At most
 * maxWaiting events wait (the oldest are dropped first). Every drop is counted, and the count rides on the next event
 * that is sent (`dropped`), so the receiver sees how many are missing where its `seq` numbers have a gap. Events that
 * wait when the process stops are lost: only audit.required (event.ts) makes an action wait for its event.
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

/** Where events go: the receiver's address, its host (the only part shown), and the HMAC key (no JSON or inspection shows it). */
export interface AuditTarget {
  readonly url: string;
  readonly host: string;
  readonly key: string;
}

/** An AuditTarget whose key and address no JSON, String() or util.inspect shows. */
export function auditTarget(url: string, host: string, key: string): AuditTarget {
  const target = { host } as AuditTarget;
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

/** Why a request was not accepted: a status, or a code. Never a message, an answer or the address. */
export interface PostFailure {
  status?: number;
  code?: string;
}

/**
 * POSTs a body to the target over HTTPS. Resolves on a 2xx answer; rejects with a PostFailure otherwise: { status } for
 * another answer (a redirect included: it is not followed), or { code } for no answer in time (ETIMEDOUT), a TLS or
 * network error (its code), or an address that is not https:// (ENOTHTTPS). The answer's body is not read.
 */
export function postBatch(target: AuditTarget, body: Buffer, opts: { timeoutMs?: number; ca?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (f: PostFailure) => reject(f);
    let url: URL;
    try {
      url = new URL(target.url);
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
        [SIGNATURE_HEADER]: signBody(target.key, body),
        'User-Agent': 'rpa-node',
      },
      minVersion: 'TLSv1.2',
      ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })), opts.timeoutMs ?? DIRECT_DELIVERY.requestTimeoutMs);
    req.on('response', (res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      // The answer's body is never read: the status is the answer.
      res.on('error', () => undefined);
      res.destroy();
      if (status >= 200 && status < 300) resolve();
      else fail({ status });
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
}

const sameTarget = (a: AuditTarget, b: AuditTarget) => a === b || (a.url === b.url && a.key === b.key);

/** The delivery of one process: a queue in memory, one request at a time, in the order events were made. */
export class DirectRoute {
  /** Counts of this process: events delivered, failed attempts, events dropped. */
  readonly stats = { delivered: 0, failures: 0, dropped: 0 };
  private readonly queue: Entry[] = [];
  private sending: Entry[] | undefined;
  /** Drops not yet reported to the receiver: added to the next event that is sent. */
  private pendingDropped = 0;
  private attempts = 0;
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

  /** Stops: nothing more is sent, and every waiting event is dropped. */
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
    // Oldest first: the events past their time are at the front.
    while (this.queue.length > 0 && now - this.queue[0].at >= this.o.retryMs) this.drop(this.queue.shift()!);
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
        this.urgent = false;
        this.stats.delivered += batch.length;
        for (const e of batch) e.settle(true);
        this.schedule(0);
      },
      (failure: PostFailure) => {
        this.sending = undefined;
        // Back to the front, in their order: the events behind them wait, so the receiver gets them in order.
        this.queue.unshift(...batch);
        if (failure?.status === 413 && batch.length > 1) {
          // Too large for the receiver: an answer, not an outage. Sent again at once in halves.
          this.limit = { events: Math.max(1, Math.floor(batch.length / 2)), bytes: Math.max(1, Math.floor(bytes / 2)) };
          this.schedule(0);
          return;
        }
        this.attempts++;
        this.stats.failures++;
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
