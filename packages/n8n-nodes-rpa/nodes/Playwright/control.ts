// RPA Control (rpa-control/1, docs/reference/rpa-control-protocol.md) as the node sees it: the RPA Control credential
// read into an endpoint, and the check its credential test runs. Which addresses are accepted and what a client key
// looks like are decided by RPA Control's own protocol module (images/control/protocol/messages.mjs: audienceOf and
// parseSecret), which scripts/copy-assets.mjs ships in dist/control, so the node, RPA Control and the Windows machines
// accept the same addresses. It is loaded on first use, as the engine is (engine.ts).
//
// The Client Key field holds the key with the address of the RPA Control it belongs to (rpa_ck_…@host[:port]), and the
// key goes to that address only: a credential whose RPA Control URL is another address is refused before any request.
// Both requests of the test go to one resolved address, with no proxy (agent: false), no redirect followed and TLS
// verified (with the credential's CA Certificate alone when it is filled); plain http only for localhost and 127.0.0.1.
// The key is never in a message, and the endpoint holds it as a property JSON and logs do not show. A message shows a
// word of an answer only when it is one of the protocol's error codes.
//
// RPA Queue (the work queues, rpaQueueApi) speaks the same protocol from the same code base. Its credential has the same
// three fields and goes through the same code here: the address binding (rpaControlConfig), the TLS options and the send.
// Only its name in the texts, its list in the instance policy (services.queue) and its credential test differ. That
// test asks without the key, before the key goes anywhere, whether the address answers as RPA Control
// (answersAsRpaControl).
import { randomBytes, X509Certificate } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { ConfigError, type CredentialData } from './config.js';

/** The credential type (a stored identifier). */
export const RPA_CONTROL_CREDENTIAL = 'rpaControlApi';
/** The RPA Queue credential type (a stored identifier). */
export const RPA_QUEUE_CREDENTIAL = 'rpaQueueApi';

/** A service a client key goes to: RPA Control (the Windows machines) or RPA Queue (the work queues). */
export interface RpaService {
  /** Its credential type (a stored identifier). */
  readonly credential: typeof RPA_CONTROL_CREDENTIAL | typeof RPA_QUEUE_CREDENTIAL;
  /** Its name, as every text says it. */
  readonly name: 'RPA Control' | 'RPA Queue';
  /** Its list in the instance policy (services.control, services.queue). */
  readonly policy: 'control' | 'queue';
  /** The host of an example address. */
  readonly example: string;
  /** What a refused Client Key adds about the setup command, which writes the field ('' when it does not make this credential). */
  readonly setupWrites: string;
  /**
   * Whether its URL may be wss:// or ws://: RPA Control's, whose worker leg is a WebSocket. RPA Queue has none, and its
   * URL is https:// (http:// for localhost and 127.0.0.1) only.
   */
  readonly webSocket: boolean;
}
export const RPA_CONTROL: RpaService = Object.freeze({
  credential: RPA_CONTROL_CREDENTIAL, name: 'RPA Control', policy: 'control', example: 'rpa.example.com', setupWrites: ', or let npx n8n-nodes-rpa setup --control write it', webSocket: true,
});
export const RPA_QUEUE: RpaService = Object.freeze({
  credential: RPA_QUEUE_CREDENTIAL, name: 'RPA Queue', policy: 'queue', example: 'queue.example.com', setupWrites: ', or let npx n8n-nodes-rpa setup --queue write it', webSocket: false,
});
/** The service of an endpoint (rpaControlConfig names it); one made without it is RPA Control's. */
export const serviceOf = (endpoint: { readonly service?: RpaService }): RpaService => endpoint.service ?? RPA_CONTROL;

/** What the node uses of RPA Control's protocol module (dist/control/messages.mjs, limits.mjs and resumable.mjs). */
export interface ControlProtocol {
  /** The host and port of an RPA Control URL, or throws: the address rule every peer of rpa-control/1 applies. */
  audienceOf(url: string): string;
  /** The secret as given when it has the format of its kind, or throws (the message never holds the value). */
  parseSecret(kind: 'clientKey', secret: unknown): string;
  /** An error answer's code and message, or throws. */
  parseErrorAnswer(text: unknown): { error: string; message: string };
  /** The protocol's paths: `connect` is the worker leg, `machines` the machine list, `review` the items in review. */
  paths: { readonly connect: string; readonly machines: string; readonly review: string };
  /** The protocol's error codes (CONTROL_ERRORS): the only words of an answer a message shows. */
  errors: ReadonlySet<string>;
  /** The protocol's wait before the next try (reconnectDelayMs): full-jitter backoff, with a Retry-After as its floor. */
  reconnectDelayMs(input: { action: 'retry'; attempt: number; retryAfterSeconds?: number; random: number }): number;
  /** A Retry-After's whole seconds from the values of the answer's headers, or null when it has none the protocol reads. */
  retryAfterSeconds(values: string[]): number | null;
  /**
   * The wait before a request answered 503 not_leader is sent again on a new connection (notLeaderAgainMs):
   * notLeaderRetryMs plus its random part, or null when the next try would not start within limitMs of the first.
   */
  notLeaderAgainMs(input: { status: number; code: string | null; elapsedMs: number; limitMs: number; random: number }): number | null;
  /** The leader backoff (resumable.mjs leaderBackoffMs): full jitter up to 5 s, with a Retry-After as its floor. */
  leaderBackoffMs(input: { attempt: number; random: number; retryAfterSeconds?: number }): number;
  /** The work queue routes: paths, parsers and limits (queue-client.ts). */
  queue: QueueProtocol;
}

/** A work queue item as a claim hands it out; a peeked one has no lock fields. */
export interface QueueItem {
  id: string;
  reference?: string;
  payload: Record<string, unknown>;
  attempt: number;
  /** How often the item was deferred. */
  deferrals: number;
  lockToken?: string;
  lockedUntil?: string;
  lockSeconds?: number;
}
/** An item's state after complete, extend or defer. `status` and `failureKind` are kept as RPA Control says them. */
export interface QueueItemState {
  id: string;
  status: string;
  /** Whether RPA Queue does nothing more with the item by itself (done, failed or review), also for a status this node does not know. */
  final: boolean;
  attempt: number;
  /** How often the item was deferred. */
  deferrals: number;
  failureKind?: string;
  lockedUntil?: string;
  lockSeconds?: number;
  deferUntil?: string;
}
export interface QueueAddItem { reference?: string; payload: Record<string, unknown>; priority?: number; deferUntil?: string }

/**
 * The work queue messages, from the protocol module of RPA Queue and RPA Control: the path builders, a parser for every
 * body the node sends (checked before it is sent, so a refusal names the field here and not in the service) and for every answer, and
 * the limits. Each parser throws a ControlProtocolError ({ code, field }) whose message never holds a value.
 */
export interface QueueProtocol {
  queuePath(queue: string, action: 'next' | 'items'): string;
  itemPath(id: string, action: 'complete' | 'extend' | 'defer'): string;
  parseAdd(text: string): { items: QueueAddItem[] };
  parseAddAnswer(text: string): { added: { index: number; id: string }[]; skipped: { index: number; reference: string; id: string }[] };
  parseClaim(text: string): unknown;
  parseClaimAnswer(text: string): { items: QueueItem[] };
  parseComplete(text: string): unknown;
  parseExtend(text: string): unknown;
  parseDefer(text: string): unknown;
  parseItemAnswer(text: string): QueueItemState;
  /**
   * The read of one item (GET /v1/items/<id> or GET /v1/queues/<queue>/items?reference=<text>) from its path and query, as
   * the service reads it: the node checks the path and query it built with it before sending.
   */
  parseItemRead(path: string, query: string): { id: string; payload: boolean } | { queue: string; reference: string; payload: boolean };
  /** Whether a value has one of the protocol's formats (CONTROL_FORMATS: queueItemId, name, queueEnumValue, time, …). */
  matchesFormat(format: string, value: unknown): boolean;
  next: { readonly maxItems: number; readonly maxWaitMs: number; readonly minLockSeconds: number; readonly maxLockSeconds: number; readonly maxLimit: number };
  limits: {
    readonly maxPayloadBytes: number; readonly maxResultBytes: number; readonly maxErrorChars: number; readonly maxClaimAnswerBytes: number;
    readonly maxAddItems: number; readonly maxAddBytes: number; readonly maxReferenceChars: number; readonly maxPriority: number;
    readonly minDeferSeconds: number; readonly maxDeferSeconds: number; readonly maxReviewItems: number; readonly maxDeferrals: number;
  };
}

/** Where the module is beside this file once built (dist/nodes/Playwright → dist/control). A constant, as in engine.ts. */
const CONTROL_DIR = '../../control/';
const loaded = new Map<string, Promise<ControlProtocol>>();

/**
 * Loads RPA Control's protocol module on first use. `dir` is the folder that holds messages.mjs, limits.mjs and
 * resumable.mjs, as an import specifier: the setup command, bundled into dist/setup.mjs, gives its own.
 */
export function loadControlProtocol(dir: string = CONTROL_DIR): Promise<ControlProtocol> {
  let protocol = loaded.get(dir);
  if (!protocol) {
    protocol = Promise.all([import(`${dir}messages.mjs`), import(`${dir}limits.mjs`), import(`${dir}resumable.mjs`)]).then(([messages, limits, resumable]) => ({
      audienceOf: messages.audienceOf,
      parseSecret: messages.parseSecret,
      parseErrorAnswer: messages.parseErrorAnswer,
      paths: { connect: limits.CONTROL_PATHS.connect, machines: limits.CONTROL_PATHS.machines, review: limits.CONTROL_PATHS.review },
      errors: new Set(Object.keys(limits.CONTROL_ERRORS)),
      reconnectDelayMs: messages.reconnectDelayMs,
      retryAfterSeconds: messages.retryAfterSeconds,
      notLeaderAgainMs: messages.notLeaderAgainMs,
      leaderBackoffMs: resumable.leaderBackoffMs,
      queue: {
        queuePath: messages.queuePath, itemPath: messages.itemPath,
        parseAdd: messages.parseQueueAdd, parseAddAnswer: messages.parseQueueAddAnswer, parseClaim: messages.parseQueueClaim,
        parseClaimAnswer: messages.parseQueueClaimAnswer, parseComplete: messages.parseQueueComplete, parseExtend: messages.parseQueueExtend,
        parseDefer: messages.parseQueueDefer, parseItemAnswer: messages.parseQueueItemAnswer,
        parseItemRead: messages.parseItemRead, matchesFormat: messages.matchesFormat,
        next: limits.QUEUE_NEXT, limits: limits.QUEUE_LIMITS,
      },
    }));
    // A failed import is not kept: the next call tries again.
    protocol.catch(() => loaded.delete(dir));
    loaded.set(dir, protocol);
  }
  return protocol;
}

/** The RPA Control credential, checked. */
export interface RpaControlEndpoint {
  /** https://host:port (http:// only for localhost and 127.0.0.1): /healthz and the HTTP API. */
  readonly origin: string;
  /** wss://host:port (ws:// as origin is http://): the worker leg. */
  readonly wsOrigin: string;
  /** The host and port, as the protocol's address rule derives them. */
  readonly audience: string;
  /** The CA Certificate's PEM certificates, when it is filled: then they are the only authorities trusted. */
  readonly ca?: string;
  /** The SHA-256 fingerprint of each certificate in `ca`, in its order (what the instance policy's pins are compared with). */
  readonly caFingerprints?: readonly string[];
  /** The client key alone (without the address it belongs to), as it goes in Authorization. Not enumerable: JSON, logs and copies of the endpoint do not show it. */
  readonly clientKey: string;
  /** The service whose credential this is (absent: RPA Control). Not enumerable, as the key: an endpoint's JSON is its address. */
  readonly service?: RpaService;
}

/** What is said of a credential's field, by its service (RPA Control's texts are the constants below). */
export const urlRefused = (s: RpaService) =>
  s.webSocket
    ? `The ${s.name} URL in the ${s.name} credential is refused: give ${s.name}'s host name with https:// or wss://, such as https://${s.example}. Plain http:// and ws:// only for localhost and 127.0.0.1; no user name or password, IP address in another form than four decimal numbers, IPv6 address, path, query or fragment.`
    : `The ${s.name} URL in the ${s.name} credential is refused: give ${s.name}'s host name with https://, such as https://${s.example}. Plain http:// only for localhost and 127.0.0.1; no user name or password, IP address in another form than four decimal numbers, IPv6 address, path, query or fragment.`;
export const urlMissing = (s: RpaService) => `The ${s.name} credential needs the ${s.name} URL, such as https://${s.example}.`;
export const keyMissing = (s: RpaService) => `The ${s.name} credential needs the Client Key that ${s.name} made for this n8n, with the address it belongs to: rpa_ck_…@${s.example}.`;
export const keyUnbound = (s: RpaService) =>
  `The Client Key in the ${s.name} credential needs the address of the ${s.name} it belongs to after it: write it as rpa_ck_…@${s.example} (with :port when the port is not 443)${s.setupWrites}. The credential sends the key to that address only.`;
export const keyAddressRefused = (s: RpaService) =>
  `The address after the @ in the Client Key of the ${s.name} credential is not a host name with an optional port, such as ${s.example} or ${s.example}:8443.`;
export const caRefused = (s: RpaService) =>
  `The CA Certificate in the ${s.name} credential is not a PEM certificate: paste the certificate authority's certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.`;
export const caPrivateKey = (s: RpaService) =>
  `The CA Certificate in the ${s.name} credential holds a private key: remove it, and paste only the certificate authority's certificate.`;

export const RPA_CONTROL_URL_REFUSED = urlRefused(RPA_CONTROL);
export const RPA_CONTROL_URL_MISSING = urlMissing(RPA_CONTROL);
export const RPA_CONTROL_KEY_MISSING = keyMissing(RPA_CONTROL);
export const RPA_CONTROL_KEY_UNBOUND = keyUnbound(RPA_CONTROL);
export const RPA_CONTROL_KEY_ADDRESS_REFUSED = keyAddressRefused(RPA_CONTROL);
/** A client key stored for another address than the URL's: nothing is sent. */
export const rpaControlKeyElsewhere = (bound: string, audience: string, s: RpaService = RPA_CONTROL) =>
  `This client key belongs to ${bound}, not to ${audience} (the ${s.name} URL): the credential sends a client key only to the address it belongs to. Give that address, or the client key made for ${audience}.`;
export const RPA_CONTROL_CA_REFUSED = caRefused(RPA_CONTROL);
export const RPA_CONTROL_CA_PRIVATE_KEY = caPrivateKey(RPA_CONTROL);

/** Why a client key is refused, by what it looks like; never any part of it. */
export function clientKeyRefused(key: string, s: RpaService = RPA_CONTROL): string {
  const what = `The Client Key in the ${s.name} credential`;
  if (key.startsWith('rpa_ak_')) return `${what} is ${s.name}'s admin key, which never goes into n8n: make a client key for this n8n in ${s.name}, and paste that.`;
  if (key.startsWith('rpa_et_')) return `${what} is an enrollment token, which enrolls a Windows machine: make a client key for this n8n in ${s.name}, and paste that.`;
  return `${what} is not a client key: one starts with rpa_ck_ and has 50 characters, not counting the @ and the address after it. Copy it again from where ${s.name} showed it.`;
}

/**
 * The value fn returns, or undefined when it throws. A refusal is then thrown outside the catch block (the community
 * lint reads every throw in a catch as an error n8n should wrap).
 */
export function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

const labels = (s: RpaService) => ({ url: `${s.name} URL`, clientKey: 'Client Key', ca: 'CA Certificate' });
/** What may follow the @ of a stored client key: a host name and an optional port (the audience rule reads the rest). */
const BOUND_ADDRESS = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * The CA Certificate's certificates as PEM, each one read as an X.509 certificate, with the SHA-256 fingerprint of each,
 * or a ConfigError.
 */
function caCertificates(text: string, s: RpaService): { pem: string; fingerprints: string[] } {
  if (/PRIVATE KEY/.test(text)) throw new ConfigError(caPrivateKey(s));
  const blocks = text.match(PEM_CERTIFICATE) ?? [];
  if (!blocks.length || text.replace(PEM_CERTIFICATE, '').trim()) throw new ConfigError(caRefused(s));
  const certificates = blocks.map((block) => attempt(() => new X509Certificate(block)));
  if (certificates.some((c) => c === undefined)) throw new ConfigError(caRefused(s));
  return { pem: blocks.join('\n'), fingerprints: certificates.map((c) => (c as X509Certificate).fingerprint256) };
}

/**
 * The RPA Control credential (rpaControlApi) → endpoint, or a ConfigError that names the field and never shows its
 * value. The fields take no expression (noDataExpression): n8n drops the "=" of such a field on a run, so an expression
 * arrives as its own text and is refused by name. Item data never chooses where the client key goes.
 *
 * The Client Key is stored as rpa_ck_…@host[:port] (no port: 443). Its address, read with the same audience rule,
 * must be the RPA Control URL's audience, so a key goes only to the address it was stored for: changing the URL alone
 * gives a credential that sends nothing. Every caller gets its endpoint here.
 *
 * `service`: whose credential it is. The RPA Queue credential (rpaQueueApi) has the same fields and the same rules,
 * read here by the same code; only the texts name RPA Queue, and the endpoint says which service it is (serviceOf).
 */
export function rpaControlConfig(data: CredentialData, protocol: ControlProtocol, service: RpaService = RPA_CONTROL): RpaControlEndpoint {
  const s = service;
  for (const [field, label] of Object.entries(labels(s))) {
    const v = data[field];
    if (typeof v === 'string' && (v.trimStart().startsWith('=') || v.includes('{{'))) {
      throw new ConfigError(`${label} in the ${s.name} credential must be typed in, not set with an expression.`);
    }
  }
  const url = typeof data.url === 'string' ? data.url.trim() : '';
  if (!url) throw new ConfigError(urlMissing(s));
  const audience = attempt(() => protocol.audienceOf(url));
  if (audience === undefined) throw new ConfigError(urlRefused(s));
  // The address alone: a path would be dropped silently (the protocol's paths are absolute), so it is refused.
  const after = /^[^:]+:\/\/[^/?#]*(.*)$/s.exec(url)?.[1];
  if (after !== '' && after !== '/') throw new ConfigError(urlRefused(s));
  // The host connected to is the host checked: a numeric form the URL parser reads as another address (0x7f000001 is
  // 127.0.0.1) is refused.
  const host = audience.slice(0, audience.lastIndexOf(':'));
  if (attempt(() => new URL(`http://${audience}`).hostname) !== host) throw new ConfigError(urlRefused(s));
  const scheme = url.slice(0, url.indexOf(':')).toLowerCase();
  // RPA Queue has no worker leg: its URL is https:// (http:// for localhost and 127.0.0.1), never wss:// or ws://.
  if (!s.webSocket && scheme !== 'https' && scheme !== 'http') throw new ConfigError(urlRefused(s));
  const tls = scheme === 'https' || scheme === 'wss';

  const stored = typeof data.clientKey === 'string' ? data.clientKey.trim() : '';
  if (!stored) throw new ConfigError(keyMissing(s));
  const at = stored.indexOf('@');
  const key = at < 0 ? stored : stored.slice(0, at);
  if (attempt(() => protocol.parseSecret('clientKey', key)) === undefined) throw new ConfigError(clientKeyRefused(key, s));
  if (at < 0) throw new ConfigError(keyUnbound(s));
  const address = stored.slice(at + 1);
  const bound = BOUND_ADDRESS.test(address) ? attempt(() => protocol.audienceOf(`https://${address}`)) : undefined;
  if (bound === undefined) throw new ConfigError(keyAddressRefused(s));
  if (bound !== audience) throw new ConfigError(rpaControlKeyElsewhere(bound, audience, s));

  const caText = typeof data.ca === 'string' ? data.ca.trim() : '';
  const certificates = caText ? caCertificates(caText, s) : undefined;
  const endpoint = {
    origin: `${tls ? 'https' : 'http'}://${audience}`,
    wsOrigin: `${tls ? 'wss' : 'ws'}://${audience}`,
    audience,
    ...(certificates ? { ca: certificates.pem, caFingerprints: certificates.fingerprints } : {}),
  };
  Object.defineProperty(endpoint, 'service', { value: s, enumerable: false });
  return Object.defineProperty(endpoint, 'clientKey', { value: key, enumerable: false }) as RpaControlEndpoint;
}

/**
 * The address the instance policy checks (services.control, or services.queue for an RPA Queue credential), from a
 * credential rpaControlConfig accepted: its URL as typed (the policy compares scheme, host and port), and the SHA-256
 * fingerprint of every certificate of its CA Certificate, each of which the connection trusts.
 */
export function controlAddress(data: CredentialData, endpoint: RpaControlEndpoint): { url: string; caFingerprints: string[] } {
  return { url: String(data.url).trim(), caFingerprints: [...(endpoint.caFingerprints ?? [])] };
}

/** How long each request of the credential test waits for an answer. */
export const RPA_CONTROL_TEST_TIMEOUT_MS = 10_000;
/** The most of an answer's body read: the timer covers the body too, so a slow or endless body ends either way. */
export const MAX_ANSWER_BYTES = 65_536;
/**
 * How long a call waits in all for a replica that does not lead (503 not_leader): a takeover finishes within 10 seconds,
 * so the waits stop at about 15. The waits are notLeaderDelayMs's.
 */
export const RPA_CONTROL_LEADER_WAIT_MS = 15_000;
/**
 * 503 not_leader answers in a row that are asked again after the protocol's notLeaderRetryMs; later ones of the row wait
 * by the leader backoff (docs/reference/rpa-control-protocol.md, Errors). With two replicas behind a Service, a new
 * connection reaches the one that does not lead about half of the time, at any time, not only during a takeover. A
 * call has 15 s in all (RPA_CONTROL_LEADER_WAIT_MS), and each new connection is an even chance, so 12 quick tries (under
 * 5 s) and then the leader backoff give about 17 tries, which leaves under 1 call in 100,000 without a leader when no
 * takeover is under way. The expected number of tries stays 2, so the load on the service does not change; during a
 * takeover a waiting call sends 12 requests in its first 5 s. A worker's connect in the engine keeps 4 quick tries: it
 * waits for minutes (the run's time and the wait for a free machine), not 15 s, so its leader backoff has room for
 * many more tries.
 */
export const NOT_LEADER_QUICK_TRIES = 12;
/** What is said when the replicas were still changing over after that. */
export const rpaControlReplicasChanging = (at: string, s: RpaService = RPA_CONTROL) => `${s.name} at ${at}: its replicas are changing over (not_leader). Try again in a minute.`;

export interface RpaControlCheckOptions {
  /** How long each request waits for its whole answer, body included. */
  timeoutMs?: number;
  /** Waits while RPA Control answers 503 not_leader (tests give their own clock, with `now` and `random`). */
  sleep?: (ms: number) => Promise<void>;
  /** The clock, in milliseconds, that the wait for a leader is counted on. */
  now?: () => number;
  /** A number in [0, 1): the jitter of each wait. */
  random?: () => number;
  /** Resolves the host name once for both requests (tests count the calls). */
  resolve?: (host: string) => Promise<{ address: string; family: number }>;
}

/**
 * An answer: its status, its Retry-After as sent, at most the read part of its body, and the sentence about the key
 * exchange of the connection that carried it (keyExchangeSentence).
 */
export interface Answer { status: number; retryAfter?: string; body: string; keyExchange: string }

/** What a TLS 1.3 test says when the runtime names no group: Node.js 22 names classical groups only. */
export const KEY_EXCHANGE_NOT_NAMED =
  ' Key exchange: not named by this Node.js version (Node.js 22 names classical groups only; Node.js 24.19 or later names every group).';

/**
 * The sentence a test adds about the key exchange of the TLS connection that carried a request, from Node's
 * getEphemeralKeyInfo() on its socket: the group's name, post-quantum when it is an ML-KEM group (X25519MLKEM768 and
 * the other hybrids). On TLS 1.3 without a name, KEY_EXCHANGE_NOT_NAMED: Node.js 22 returns {} for a hybrid group
 * (Node.js 24.19 and later name it), and nothing is inferred from that. Empty for plain http and for TLS 1.2 without a
 * name.
 */
export function keyExchangeSentence(socket: unknown): string {
  const tls = socket as { getEphemeralKeyInfo?: () => unknown; getProtocol?: () => unknown } | null | undefined;
  const report = tls?.getEphemeralKeyInfo;
  if (typeof report !== 'function') return '';
  const info = attempt(() => report.call(socket));
  const name = typeof info === 'object' && info !== null ? (info as { name?: unknown }).name : undefined;
  if (typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    return ` Key exchange: ${name} (${/MLKEM/i.test(name) ? 'post-quantum' : 'not post-quantum'}).`;
  }
  const protocol = typeof tls?.getProtocol === 'function' ? attempt(() => tls.getProtocol?.call(socket)) : undefined;
  return protocol === 'TLSv1.3' ? KEY_EXCHANGE_NOT_NAMED : '';
}

/**
 * A lookup that resolves the host name once and gives that address to every request that asks: both requests of the
 * test reach the same address. The name still decides SNI, the certificate check and Host.
 */
export function pinnedLookup(resolve: NonNullable<RpaControlCheckOptions['resolve']>): LookupFunction {
  let pinned: Promise<{ address: string; family: number }> | undefined;
  return ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    pinned ??= resolve(hostname);
    pinned.then(
      ({ address, family }) => (options?.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
      (error) => callback(error),
    );
  }) as unknown as LookupFunction;
}

/** One request to an RPA Control endpoint (send). */
export interface ControlRequest {
  method: 'GET' | 'POST';
  /** The protocol's path: it replaces any path of the endpoint, which has none. */
  path: string;
  headers: OutgoingHttpHeaders;
  /** A JSON body (POST), sent as application/json. */
  body?: string;
  /** How long the whole exchange may take, the answer's body included. */
  timeoutMs: number;
  lookup: LookupFunction;
  /** The most of an answer's body read (MAX_ANSWER_BYTES unless given). */
  maxBytes?: number;
  /** Ends the request at once (a trigger that stops): it then fails with the code ABORTED. */
  signal?: AbortSignal;
}

/**
 * One request to the endpoint's own address (the one its client key is bound to: rpaControlConfig): no proxy, no
 * redirect followed (an answer 3xx is an answer like any other, and its Location is never read), TLS verified (with the
 * credential's CA Certificate alone when it is filled), at most maxBytes of body read. Every request the node and the
 * RPA Queue Trigger make to RPA Control or RPA Queue goes through here.
 */
export function send(endpoint: RpaControlEndpoint, r: ControlRequest): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const url = new URL(r.path, endpoint.origin);
    const tls = url.protocol === 'https:';
    const body = r.body === undefined ? undefined : Buffer.from(r.body, 'utf8');
    const headers = body === undefined ? r.headers : { ...r.headers, 'Content-Type': 'application/json', 'Content-Length': String(body.length) };
    const options = { method: r.method, headers, agent: false as const, lookup: r.lookup, ...(tls ? { rejectUnauthorized: true, ...(endpoint.ca ? { ca: endpoint.ca } : {}) } : {}) };
    const maxBytes = r.maxBytes ?? MAX_ANSWER_BYTES;
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer'), { code: 'TIMEOUT' })), r.timeoutMs);
    const onAbort = () => req.destroy(Object.assign(new Error('stopped'), { code: 'ABORTED' }));
    const done = <T>(settle: (v: T) => void) => (v: T) => {
      clearTimeout(timer);
      r.signal?.removeEventListener('abort', onAbort);
      settle(v);
    };
    const onAnswer = (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      // Read while the connection is open: a closed socket no longer reports its key exchange.
      const keyExchange = keyExchangeSentence(res.socket);
      const finish = () => done(resolve)({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'], body: Buffer.concat(chunks).toString('utf8'), keyExchange });
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          return finish();
        }
        chunks.push(chunk);
      });
      res.on('end', finish);
      res.on('error', done(reject));
    };
    const req = (tls ? httpsRequest : httpRequest)(url, options, onAnswer);
    // A service that upgrades: the socket is closed at once, nothing is read from it or written to it.
    req.on('upgrade', (res: IncomingMessage, socket) => {
      const keyExchange = keyExchangeSentence(socket);
      socket.destroy();
      done(resolve)({ status: res.statusCode ?? 101, body: '', keyExchange });
    });
    req.on('error', (error) => {
      // Nothing more is read or sent on a request that failed: its socket is closed at once.
      req.destroy();
      done(reject)(error);
    });
    if (r.signal?.aborted) onAbort();
    else r.signal?.addEventListener('abort', onAbort, { once: true });
    req.end(body);
  });
}

/** One GET to the endpoint's own address (send). */
function get(endpoint: RpaControlEndpoint, path: string, headers: OutgoingHttpHeaders, timeoutMs: number, lookup: LookupFunction, maxBytes = MAX_ANSWER_BYTES): Promise<Answer> {
  return send(endpoint, { method: 'GET', path, headers, timeoutMs, lookup, maxBytes });
}

const TLS_UNTRUSTED = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE', 'CERT_CHAIN_TOO_LONG',
]);

/**
 * Why the endpoint could not be reached, from the error's code only (an error's own message is never shown). A TLS
 * failure keeps its code, which tells an admin what to fix, and so does an address that answers without TLS or a host
 * name that does not resolve; anything else before TLS (refused, no answer in time, reset, not HTTP) is one message.
 */
export function unreachable(error: unknown, at: string, s: RpaService = RPA_CONTROL): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  const n = s.name;
  if (typeof code === 'string' && TLS_UNTRUSTED.has(code)) {
    return `${n} at ${at} has a certificate n8n does not trust (${code}). If your own certificate authority made it, paste that authority's certificate in CA Certificate.`;
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return `${n} at ${at} has a certificate for another host name (${code}): use the host name its certificate names.`;
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return `${n} at ${at} has a certificate that is expired or not valid yet (${code}).`;
  if (code === 'ERR_SSL_WRONG_VERSION_NUMBER' || code === 'EPROTO') {
    return `${n} at ${at}: the address answers without TLS (${code}). Use ${n}'s https:// address: the one its certificate names, not a plain http listener or port.`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Could not reach ${n} at ${at}: its host name did not resolve (${code}). Check the address.`;
  return `Could not reach ${n} at ${at}: is it running, and is the address right?`;
}

/** What is said of a client key RPA Control refused (the credential test and List Machines say it alike). */
export const controlKeyRefused = (at: string, s: RpaService = RPA_CONTROL) => `${s.name} at ${at} refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another ${s.name}.`;
/** What the credential test says of a key that RPA Control knows and that opens no run and claims no item. */
export const controlKeyOtherKind = (at: string) =>
  `RPA Control at ${at} knows this client key, but it is an audit key or a read-only key, and this credential needs a key for pools or queues. Make one with: control key create --pools <pool>. A key for work queues is made in RPA Queue.`;

/** What the RPA Queue credential test says of a key RPA Queue knows and that claims no item. */
export const queueKeyOtherKind = (at: string) =>
  `RPA Queue at ${at} knows this client key, but it is an audit key or a read-only key, and this credential needs a key for queues. Make one with queue-key <queue> in the RPA Queue container.`;

/** What the RPA Queue credential test says when the address answers as RPA Control (answersAsRpaControl). */
const queueAddressIsControl = (at: string) =>
  `The service at ${at} is RPA Control, not RPA Queue: give RPA Queue's address with a client key made in RPA Queue.`;

/** What is said of an answer that is not one of RPA Control's (or RPA Queue's): never its status or its text. */
export const notRpaControl = (at: string, s: RpaService = RPA_CONTROL) =>
  s === RPA_CONTROL
    ? `The service at ${at} did not answer as RPA Control: is this the RPA Control address, and does a proxy in front of it pass WebSocket upgrades? The test follows no redirect.`
    : `The service at ${at} did not answer as ${s.name}: is this the ${s.name} address? No redirect is followed.`;

/** The code of an error answer when it is one of the protocol's codes, or undefined: no other word of an answer is shown. */
export const codeOf = (body: string, protocol: ControlProtocol): string | undefined => {
  const code = attempt(() => protocol.parseErrorAnswer(body).error);
  return code !== undefined && protocol.errors.has(code) ? code : undefined;
};

/** A wait that ends early, at once, when `signal` aborts (the request after it then ends with ABORTED). */
const realSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * How long an unbroken row of 503 not_leader lasts before an asker that runs for good (the RPA Queue Trigger, the audit
 * sender) waits NOT_LEADER_SLOW_WAIT_MS between tries: as long as a machine leg keeps to the leader backoff (the
 * protocol's leaderSearchMs). A takeover finishes within 10 s, so a row this long means no replica leads.
 */
export const NOT_LEADER_SLOW_AFTER_MS = 60_000;
/** The wait between tries once no replica has led for NOT_LEADER_SLOW_AFTER_MS, before its random part. */
export const NOT_LEADER_SLOW_WAIT_MS = 30_000;

/**
 * The wait before asking again after the `row`-th 503 not_leader in a row (counting from 0), on a new connection: the
 * first NOT_LEADER_QUICK_TRIES after the protocol's notLeaderRetryMs and its random part, without waiting for
 * Retry-After; later ones by the protocol's leader backoff, with the answer's Retry-After as its floor. A not_leader
 * says nothing about load, so it never raises the attempt count of another backoff. `leaderlessMs`, given only by an
 * asker that runs for good: how long ago the first not_leader of the row came. From NOT_LEADER_SLOW_AFTER_MS on, the
 * wait is the longer of NOT_LEADER_SLOW_WAIT_MS and the answer's Retry-After (read as at most the protocol's
 * maxRetryAfterSeconds), plus the protocol's random part of up to half of it (reconnectDelayMs).
 */
export function notLeaderDelayMs(protocol: ControlProtocol, row: number, o: { retryAfterSeconds?: number; random: number; leaderlessMs?: number }): number {
  if (o.leaderlessMs !== undefined && o.leaderlessMs >= NOT_LEADER_SLOW_AFTER_MS) {
    // reconnectDelayMs at attempt 0 waits under 1 s before a Retry-After, so the Retry-After given here decides.
    const seconds = Math.max(NOT_LEADER_SLOW_WAIT_MS / 1000, o.retryAfterSeconds ?? 0);
    return protocol.reconnectDelayMs({ action: 'retry', attempt: 0, retryAfterSeconds: seconds, random: o.random });
  }
  if (row < NOT_LEADER_QUICK_TRIES) {
    // Never null: no limit is given here (the caller keeps its own).
    return protocol.notLeaderAgainMs({ status: 503, code: 'not_leader', elapsedMs: 0, limitMs: Number.MAX_SAFE_INTEGER, random: o.random }) ?? 0;
  }
  return protocol.leaderBackoffMs({ attempt: row - NOT_LEADER_QUICK_TRIES, random: o.random, ...(o.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: o.retryAfterSeconds }) });
}

/**
 * One request (`once`), asked again while RPA Control answers 503 with the code not_leader and only then (another 503, or a
 * 4xx, is final). Each wait is notLeaderDelayMs's: the first twelve after about 250 ms, later ones by the leader backoff
 * with the answer's Retry-After as its floor. No try starts RPA_CONTROL_LEADER_WAIT_MS or later after the first, and the
 * last answer is then returned (`leaderless`). A request that fails ends the call, as it did. `signal` ends a wait at
 * once (the request after it then fails with ABORTED).
 */
export async function getWhileNotLeader(
  once: () => Promise<Answer>, protocol: ControlProtocol, options: RpaControlCheckOptions, signal?: AbortSignal,
): Promise<{ answer: Answer; code: string | undefined; leaderless: boolean }> {
  const { now = Date.now, random = Math.random } = options;
  const sleep = options.sleep ?? ((ms: number) => realSleep(ms, signal));
  const started = now();
  for (let row = 0; ; row++) {
    const answer = await once();
    const code = codeOf(answer.body, protocol);
    if (!(answer.status === 503 && code === 'not_leader')) return { answer, code, leaderless: false };
    const asked = answer.retryAfter === undefined ? null : protocol.retryAfterSeconds([answer.retryAfter]);
    const wait = notLeaderDelayMs(protocol, row, { ...(asked === null ? {} : { retryAfterSeconds: asked }), random: random() });
    if (now() - started + wait >= RPA_CONTROL_LEADER_WAIT_MS) return { answer, code, leaderless: true };
    await sleep(wait);
  }
}

export interface RpaControlCheck { status: 'OK' | 'Error'; message: string }

/**
 * The credential test: GET /healthz without the key (is RPA Control up, with its database), then the authenticated
 * no-op: the worker leg's upgrade request with the client key and without a machine or a pool. RPA Control checks the
 * key before anything else of a worker's request (the protocol's "Checks, in order"), so 400 invalid_message means it
 * accepted the key and refused only the missing target; nothing waits, nothing is opened, no machine is reserved.
 * Only RPA Control's own answers count: 400 invalid_message, or 429 rate_limited (a key at one of its caps), pass;
 * 401 unauthorized is a refused key; 403 forbidden is a key of another kind (an audit key or a read-only key: RPA
 * Control refuses those two before it looks at the target, and with no target nothing else answers 403 forbidden);
 * 429 too_many_connections, and 503 not_leader after every try, mean busy, with the key not checked. Any other answer did not come from RPA Control, and its status and text are not shown. A pass names
 * the key exchange of the connection that carried the key, when the runtime reports it (keyExchangeSentence).
 */
export async function checkRpaControl(endpoint: RpaControlEndpoint, protocol: ControlProtocol, options: RpaControlCheckOptions = {}): Promise<RpaControlCheck> {
  const { timeoutMs = RPA_CONTROL_TEST_TIMEOUT_MS } = options;
  const lookup = pinnedLookup(options.resolve ?? ((host) => dnsLookup(host)));
  const at = endpoint.origin;
  const fail = (message: string): RpaControlCheck => ({ status: 'Error', message: message.split(endpoint.clientKey).join('[client key]') });
  const down = await notHealthy(endpoint, protocol, timeoutMs, lookup);
  if (down) return fail(down);

  const headers = () => ({
    Authorization: `Bearer ${endpoint.clientKey}`,
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
  });
  let waited;
  try {
    waited = await getWhileNotLeader(() => get(endpoint, protocol.paths.connect, headers(), timeoutMs, lookup), protocol, options);
  } catch (error) {
    return fail(unreachable(error, at));
  }
  const { answer, code, leaderless } = waited;
  if (leaderless) return fail(`${rpaControlReplicasChanging(at)} The client key was not checked.`);
  const status = answer.status;
  if (status === 400 && code === 'invalid_message') return { status: 'OK', message: `Connected to RPA Control at ${at}: it accepted the client key.${answer.keyExchange}` };
  if (status === 429 && code === 'rate_limited') {
    return { status: 'OK', message: `Connected to RPA Control at ${at}: it accepted the client key, which is at one of its limits right now (rate_limited). Runs through it wait and try again.${answer.keyExchange}` };
  }
  if (status === 401 && code === 'unauthorized') return fail(controlKeyRefused(at));
  if (status === 403 && code === 'forbidden') return fail(controlKeyOtherKind(at));
  if (status === 429 && code === 'too_many_connections') {
    return fail(`RPA Control at ${at} is busy (${code}): test again in a minute. The client key was not checked.`);
  }
  if (code) return fail(`RPA Control at ${at} answered ${code} instead of checking the client key: test again, and if it stays, RPA Control's log says why.`);
  return fail(notRpaControl(at));
}

/**
 * The first step of either credential test: GET /healthz without the key. Undefined when the service answered 200;
 * else why not, ending in "The client key was not sent." (a code of the protocol is named, nothing else of the answer).
 */
async function notHealthy(endpoint: RpaControlEndpoint, protocol: ControlProtocol, timeoutMs: number, lookup: LookupFunction): Promise<string | undefined> {
  const s = serviceOf(endpoint);
  const at = endpoint.origin;
  let health: Answer;
  try {
    health = await get(endpoint, '/healthz', {}, timeoutMs, lookup);
  } catch (error) {
    return unreachable(error, at, s);
  }
  if (health.status === 200) return undefined;
  const code = codeOf(health.body, protocol);
  return `${code ? `${s.name} at ${at} is not ready (${code}).` : notRpaControl(at, s)} The client key was not sent.`;
}

/** The most of the answer answersAsRpaControl reads: an error answer is a short JSON object. */
const MAX_ROLE_ANSWER_BYTES = 4096;

/**
 * Whether the address answers as RPA Control, asked without the client key: GET /v1/machines, the machine list. RPA
 * Queue has no machine side, so it answers that path as a path that never existed (404 not_found), on every replica,
 * before it reads anything of the request. RPA Control serves the path: without a key it answers 401 unauthorized, and
 * a replica that does not lead answers 503 not_leader, both before any lookup. Only those two answers, with the
 * protocol's codes, count as RPA Control. Anything else (404, a redirect, another service, an error, no answer in time)
 * is not taken as RPA Control, and the caller goes on as it did. The request sends no key and writes nothing.
 */
async function answersAsRpaControl(
  endpoint: RpaControlEndpoint, protocol: ControlProtocol, options: RpaControlCheckOptions = {},
  lookup: LookupFunction = pinnedLookup(options.resolve ?? ((host) => dnsLookup(host))),
): Promise<boolean> {
  const { timeoutMs = RPA_CONTROL_TEST_TIMEOUT_MS } = options;
  let answer: Answer;
  try {
    answer = await get(endpoint, protocol.paths.machines, {}, timeoutMs, lookup, MAX_ROLE_ANSWER_BYTES);
  } catch {
    return false;
  }
  const code = codeOf(answer.body, protocol);
  return (answer.status === 401 && code === 'unauthorized') || (answer.status === 503 && code === 'not_leader');
}

/**
 * The RPA Queue credential test: GET /healthz without the key, then GET /v1/machines without it (answersAsRpaControl:
 * an address that answers as RPA Control fails with queueAddressIsControl, and the key is not sent), then GET
 * /v1/review with it, the list of items in review that List Review Items reads (it changes nothing). RPA Queue looks
 * the key up before anything else of the request:
 * 200 with a review list passes; 401 unauthorized is a refused key; 403 forbidden is a key of another kind (an audit key
 * or a read-only key, refused by name). 503 not_leader is asked again as List Review Items asks. Any answer that is not
 * RPA Queue's, a 200 that holds no review list too, says so without its status or text. It needs nothing but /healthz
 * and the review list, so it passes against an RPA Queue, which has no worker leg. A pass names the key exchange of the
 * connection that carried the key, when the runtime reports it.
 */
export async function checkRpaQueue(endpoint: RpaControlEndpoint, protocol: ControlProtocol, options: RpaControlCheckOptions = {}): Promise<RpaControlCheck> {
  const { timeoutMs = RPA_CONTROL_TEST_TIMEOUT_MS } = options;
  const at = endpoint.origin;
  const fail = (message: string): RpaControlCheck => ({ status: 'Error', message: message.split(endpoint.clientKey).join('[client key]') });
  const lookup = pinnedLookup(options.resolve ?? ((host) => dnsLookup(host)));
  const down = await notHealthy(endpoint, protocol, timeoutMs, lookup);
  if (down) return fail(down);
  if (await answersAsRpaControl(endpoint, protocol, options, lookup)) return fail(queueAddressIsControl(at));
  const max = protocol.queue.limits.maxReviewItems;
  const read = await readControlList(endpoint, protocol, protocol.paths.review, MAX_REVIEW_LIST_BYTES, (body) => reviewItemsOf(body, max), {
    list: 'the review list',
    missing: (where) => notRpaControl(where, RPA_QUEUE),
    forbidden: queueKeyOtherKind,
  }, options);
  if (!read.ok) return fail(read.message);
  return { status: 'OK', message: `Connected to RPA Queue at ${at}: it accepted the client key.${read.keyExchange}` };
}

/** One machine as List Machines shows it. `policyHash` is the one the machine's last heartbeat declared, null when it sent none. */
export interface ControlMachine {
  name: string;
  pool: string;
  /** pending, active or revoked (released after a release): RPA Control's word. */
  status: string;
  online: boolean;
  /** A run is in progress on the machine, or RPA Control reserved it for one. */
  busy: boolean;
  version: string | null;
  lastSeen: string | null;
  policyHash: string | null;
}

/** The fields of an item List Machines outputs, in order (docs/reference/operations.md names the same). */
export const CONTROL_MACHINE_FIELDS = ['name', 'pool', 'status', 'online', 'busy', 'version', 'lastSeen', 'policyHash'] as const;

export type ControlMachineList = { ok: true; machines: ControlMachine[] } | { ok: false; message: string };

/** The most of the machine list read: a few hundred bytes per machine. */
export const MAX_MACHINE_LIST_BYTES = 4 * 1024 * 1024;

const NO_MACHINE_LIST = (at: string) =>
  `RPA Control at ${at} has no machine list (not_found): it is older than this node. Update RPA Control to the version of this node's package.`;

/** A string of an answer, cut and with control characters removed, or undefined when it is not text. */
const textOf = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, max) : undefined);

/** The machines of an answer as RPA Control sends them, or undefined when the answer is not that: only these fields are kept. */
function machinesOf(body: string): ControlMachine[] | undefined {
  const parsed = attempt(() => JSON.parse(body) as unknown);
  const list = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { machines?: unknown }).machines : undefined;
  if (!Array.isArray(list)) return undefined;
  const out: ControlMachine[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const m = entry as Record<string, unknown>;
    const name = textOf(m.name, 63);
    const pool = textOf(m.pool, 63);
    const status = textOf(m.status, 32);
    if (!name || !pool || !status || typeof m.online !== 'boolean' || typeof m.busy !== 'boolean') return undefined;
    out.push({
      name, pool, status, online: m.online, busy: m.busy,
      version: textOf(m.version, 64) ?? null, lastSeen: textOf(m.lastSeen, 40) ?? null, policyHash: textOf(m.policyHash, 64) ?? null,
    });
  }
  return out;
}

/**
 * The machines of the pools the client key may use: GET /v1/machines at the endpoint's own address, with the client key
 * (never an admin key: the node has none). Which pools it sees is RPA Control's decision by the key's scope; nothing is
 * filtered here. The request is made as the credential test makes its own: no proxy, no redirect, TLS verified, one
 * resolved address; a replica that does not lead (503 not_leader) is asked again. The failures are the test's own
 * messages, and none holds the key.
 */
export async function listRpaControlMachines(endpoint: RpaControlEndpoint, protocol: ControlProtocol, options: RpaControlCheckOptions = {}): Promise<ControlMachineList> {
  const read = await readControlList(endpoint, protocol, protocol.paths.machines, MAX_MACHINE_LIST_BYTES, machinesOf, { list: 'the machine list', missing: NO_MACHINE_LIST }, options);
  return read.ok ? { ok: true, machines: read.value } : read;
}

/** One item in review as List Review Items shows it: never its payload, result or error text. */
export interface ControlReviewItem {
  queue: string;
  id: string;
  reference: string | null;
  attempt: number;
  /** How often it was deferred. */
  deferrals: number;
  /**
   * submitted (a system failure after a write may have gone out), deferred (its workflow deferred it as often as it
   * allows; nothing ran on its last try) or lock_expired (its lock ran out with no result).
   */
  reason: string;
  /** When the item went to review, or when its claimer last reported on it since. */
  since: string;
  /** How many items of the key's queues are in review, listed or not (the list holds the oldest, at most 100). */
  total: number;
}

/** The fields of an item List Review Items outputs, in order (docs/reference/operations.md names the same). */
export const CONTROL_REVIEW_FIELDS = ['queue', 'id', 'reference', 'attempt', 'deferrals', 'reason', 'since', 'total'] as const;

export type ControlReviewList = { ok: true; items: ControlReviewItem[] } | { ok: false; message: string };

/** The most of the review list read: at most 100 items of a few hundred bytes each. */
export const MAX_REVIEW_LIST_BYTES = 1024 * 1024;

const noReviewList = (at: string, s: RpaService) =>
  `${s.name} at ${at} has no review list (not_found): it is older than this node. Update ${s.name} to the version of this node's package.`;

/** The items in review of an answer as RPA Control sends them, or undefined when the answer is not that: only these fields are kept. */
function reviewItemsOf(body: string, max: number): ControlReviewItem[] | undefined {
  const parsed = attempt(() => JSON.parse(body) as unknown);
  const answer = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { items?: unknown; total?: unknown }) : undefined;
  if (!answer || !Array.isArray(answer.items) || answer.items.length > max) return undefined;
  const total = answer.total;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < answer.items.length) return undefined;
  const out: ControlReviewItem[] = [];
  for (const entry of answer.items) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const r = entry as Record<string, unknown>;
    const queue = textOf(r.queue, 63);
    const id = textOf(r.id, 64);
    const reason = textOf(r.reason, 32);
    const since = textOf(r.since, 40);
    if (!queue || !id || !reason || !since || typeof r.attempt !== 'number' || !Number.isSafeInteger(r.attempt)) return undefined;
    if (typeof r.deferrals !== 'number' || !Number.isSafeInteger(r.deferrals) || r.deferrals < 0) return undefined;
    out.push({ queue, id, reference: textOf(r.reference, 256) ?? null, attempt: r.attempt, deferrals: r.deferrals, reason, since, total });
  }
  return out;
}

/**
 * The items in review of the queues the client key names: GET /v1/review, as List Machines asks for its list (the
 * client key, never an admin key; no proxy, no redirect, TLS verified, one resolved address; asked again on not_leader).
 * Which queues it sees is the service's decision by the key's scope (RPA Control's, or RPA Queue's with an RPA Queue
 * credential: serviceOf). The failures name no key.
 */
export async function listRpaControlReviewItems(endpoint: RpaControlEndpoint, protocol: ControlProtocol, options: RpaControlCheckOptions = {}): Promise<ControlReviewList> {
  const max = protocol.queue.limits.maxReviewItems;
  const s = serviceOf(endpoint);
  const read = await readControlList(endpoint, protocol, protocol.paths.review, MAX_REVIEW_LIST_BYTES, (body) => reviewItemsOf(body, max), {
    list: 'the review list',
    missing: (at) => noReviewList(at, s),
    forbidden: (at) => `${s.name} at ${at} refused the client key for the review list (forbidden): it is an audit key, which only posts audit events, or a read-only key, which only reads pools. Use a client key that names the queues.`,
  }, options);
  return read.ok ? { ok: true, items: read.value } : read;
}

/**
 * One list RPA Control answers a client key (the machine list, the review list): GET `path` at the endpoint's own
 * address, with the client key. The request is made as the credential test makes its own: no proxy, no redirect, TLS
 * verified, one resolved address; a replica that does not lead (503 not_leader) is asked again. The failures are the
 * test's own messages, and none holds the key.
 */
async function readControlList<T>(
  endpoint: RpaControlEndpoint, protocol: ControlProtocol, path: string, maxBytes: number, parse: (body: string) => T | undefined,
  words: { list: string; missing: (at: string) => string; forbidden?: (at: string) => string }, options: RpaControlCheckOptions,
): Promise<{ ok: true; value: T; keyExchange: string } | { ok: false; message: string }> {
  const { timeoutMs = RPA_CONTROL_TEST_TIMEOUT_MS } = options;
  const lookup = pinnedLookup(options.resolve ?? ((host) => dnsLookup(host)));
  const at = endpoint.origin;
  const s = serviceOf(endpoint);
  const fail = (message: string) => ({ ok: false as const, message: message.split(endpoint.clientKey).join('[client key]') });
  let waited;
  try {
    waited = await getWhileNotLeader(() => get(endpoint, path, { Authorization: `Bearer ${endpoint.clientKey}` }, timeoutMs, lookup, maxBytes), protocol, options);
  } catch (error) {
    return fail(unreachable(error, at, s));
  }
  const { code, leaderless } = waited;
  if (leaderless) return fail(rpaControlReplicasChanging(at, s));
  const { status, body, keyExchange } = waited.answer;
  if (status === 200) {
    const value = parse(body);
    return value ? { ok: true, value, keyExchange } : fail(notRpaControl(at, s));
  }
  if (status === 401 && code === 'unauthorized') return fail(controlKeyRefused(at, s));
  if (status === 403 && code === 'forbidden' && words.forbidden) return fail(words.forbidden(at));
  // The listener's own 404 for a path it does not serve ({ error: "not_found" }, not one of the protocol's codes).
  if (status === 404 && (attempt(() => JSON.parse(body) as { error?: unknown })?.error === 'not_found')) return fail(words.missing(at));
  if (status === 429 && (code === 'rate_limited' || code === 'too_many_connections')) {
    return fail(`${s.name} at ${at} is busy (${code}): ask again in a minute.`);
  }
  if (code) return fail(`${s.name} at ${at} answered ${code} instead of ${words.list}: ask again, and if it stays, ${s.name}'s log says why.`);
  return fail(notRpaControl(at, s));
}
