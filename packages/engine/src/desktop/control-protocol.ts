// rpa-control/1, the protocol between RPA Control, the n8n workers and the Windows machines
// (docs/reference/rpa-control-protocol.md). The engine is a worker: it builds the /v1/connect request and reads the
// answer. The parsers for every other message are here too, because RPA Control (images/control/protocol/messages.mjs),
// the RPA Supervisor (desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs) and the engine must read each
// fixture in images/control/protocol/fixtures the same way. A parser returns only the fields this version knows (others
// are ignored) or throws a ControlProtocolError naming the code and the first field that is wrong, in the order the
// document lists them. Messages never hold a value that was given (it could be a key).

import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { MAX_MESSAGE_BYTES } from './client.js';

export const CONTROL_PROTOCOL = 'rpa-control/1';

export const CONTROL_HEADERS = Object.freeze({
  /** On the worker's 101 answer: the name of the machine the run got. */
  machine: 'X-RPA-Machine',
  /** On the worker's 101 answer: the channel id. */
  channel: 'X-RPA-Channel',
  /** On the worker's request: the SHA-256 of the instance policy the worker read, 64 lowercase hex digits. */
  policyHash: 'X-RPA-Policy-Hash',
  /** On the worker's request: the run metadata, JSON in base64url. */
  run: 'X-RPA-Run',
});

export const CONTROL_PATHS = Object.freeze({ machine: '/v1/machine', connect: '/v1/connect', data: '/v1/data/', enroll: '/v1/enroll' });

/** Every secret the service issues: its kind's prefix, then 32 random bytes in base64url without padding. */
export const CONTROL_SECRET_PREFIXES = Object.freeze({
  enrollmentToken: 'rpa_et_',
  clientKey: 'rpa_ck_',
  adminKey: 'rpa_ak_',
  sessionCookie: 'rpa_cs_',
  channelSecret: 'rpa_ch_',
});
export type ControlSecretKind = keyof typeof CONTROL_SECRET_PREFIXES;

export const CONTROL_LIMITS = Object.freeze({
  /** To authenticate after the upgrade, and to open the data channel after an open or resume. */
  authTimeoutMs: 10_000,
  maxUnauthenticatedPerAddress: 64,
  /** A control message, and anything a peer sends before it has authenticated. */
  maxControlMessageBytes: 1024 * 1024,
  /** A message on a data channel: the runner client's own limit. */
  maxDataMessageBytes: MAX_MESSAGE_BYTES,
  heartbeatIntervalMs: 20_000,
  offlineAfterMs: 60_000,
  defaultWaitMs: 300_000,
  maxWaitMs: 3_600_000,
  /** The Retry-After of a 503 from the replica that does not lead. */
  retryAfterSeconds: 1,
  maxRunHeaderChars: 4096,
  /** JSON nesting: the message's object counts as 1. */
  maxJsonDepth: 32,
  /** UTF-16 code units. */
  maxBotNameChars: 200,
  maxErrorMessageChars: 2000,
});

/**
 * Every error code: its HTTP status and WebSocket close code, null where it is never sent that way. unknown_type is a
 * parser's result only: a receiver ignores a message of a type it does not know.
 */
export const CONTROL_ERRORS = Object.freeze({
  invalid_message: { http: 400, close: 4400 },
  unknown_type: { http: null, close: null },
  too_large: { http: 413, close: 1009 },
  unauthorized: { http: 401, close: 4401 },
  forbidden: { http: 403, close: null },
  policy_invalid: { http: 403, close: null },
  token_invalid: { http: 403, close: null },
  proof_invalid: { http: 400, close: null },
  name_taken: { http: 409, close: null },
  no_free_machine: { http: 409, close: null },
  lock_lost: { http: 409, close: null },
  machine_revoked: { http: 410, close: 4410 },
  machine_pending: { http: null, close: 4403 },
  machine_released: { http: null, close: 4404 },
  auth_timeout: { http: null, close: 4408 },
  machine_duplicate: { http: null, close: 4409 },
  too_many_connections: { http: 429, close: null },
  not_leader: { http: 503, close: 1012 },
  internal_error: { http: 500, close: 1011 },
} as const);
export type ControlErrorCode = keyof typeof CONTROL_ERRORS;

/** The statuses of a work queue item (deferred: not due yet), and what a failed item's failureKind says. */
export const CONTROL_QUEUE_ITEM_STATUSES = Object.freeze(['new', 'deferred', 'in_progress', 'done', 'failed', 'review', 'abandoned'] as const);
export const CONTROL_FAILURE_KINDS = Object.freeze(['business', 'system'] as const);
/** POST /v1/queues/<queue>/next: max 1..maxItems, waitMs 0..maxWaitMs, lockSeconds min..max, limit ("Items at Once") 1..maxLimit. */
export const CONTROL_QUEUE_NEXT = Object.freeze({ maxItems: 50, maxWaitMs: 25_000, minLockSeconds: 30, maxLockSeconds: 3600, maxLimit: 100 });
/** A queue item's payload and result as JSON text (UTF-8 bytes) and its error text (UTF-16 code units). Over: 413 too_large. */
export const CONTROL_QUEUE_LIMITS = Object.freeze({ maxPayloadBytes: 262_144, maxResultBytes: 262_144, maxErrorChars: 8192 });
/** One audit event as JSON text, in UTF-8 bytes. */
export const CONTROL_AUDIT_LIMITS = Object.freeze({ maxEventBytes: 65_536 });

/** What the protocol refuses: `code` (a ControlErrorCode) and `field`, where the problem is ("$": the text as a whole). */
export class ControlProtocolError extends Error {
  constructor(public readonly code: ControlErrorCode, public readonly field: string) {
    super(`${code}: ${field === '$' ? 'the message' : field} is not valid in ${CONTROL_PROTOCOL}`);
    this.name = 'ControlProtocolError';
  }
}

// ---- shapes

export type HeartbeatMode = 'unattended' | 'autoSignIn' | 'signedIn';
export type HeartbeatSession = 'active' | 'disconnected' | 'signedOut' | 'other';
export type RunMode = 'run' | 'repair' | 'proof' | 'import' | 'try';

export type ServiceMessage =
  | { type: 'challenge'; protocol: typeof CONTROL_PROTOCOL; nonce: string }
  | { type: 'welcome'; machine: string; name: string; pool: string }
  | { type: 'open' | 'resume'; channel: string; nonce: string }
  | { type: 'revoked' };
export type MachineMessage =
  | { type: 'auth'; machine: string; signature: string }
  | {
    type: 'heartbeat'; version: string; protocol: typeof CONTROL_PROTOCOL; mode: HeartbeatMode; session: HeartbeatSession; busy: boolean;
    channel?: string; policyHash: string;
  };
/** What a worker tells RPA Control about the run: it writes the channel's audit records from this. */
export interface RunMetadata {
  workflowId: string;
  executionId: string;
  mode: RunMode;
  /** The step set's name. */
  bot?: string;
  version?: number;
  /** The step document's hash (64 lowercase hex digits). */
  hash: string;
  /** SHA-256 of the public key that signed the steps (not its key id). */
  keyFingerprint?: string;
}
export type ConnectTarget = { machine: string } | { pool: string } | { resume: string };
export interface ConnectRequest { target: ConnectTarget; waitMs: number; clientKey: string; policyHash?: string; run: RunMetadata }
export interface ConnectAnswer { machine: string; channel: string }
export interface DataRequest { channel: string; machine: string; signature: string }
export interface EnrollRequest { token: string; name: string; publicKey: string; proof: string; currentKeyProof?: string }
export interface EnrollAnswer { machine: string; name: string; pool: string; status: 'active' | 'pending' }
export interface ErrorAnswer { error: string; message: string }

// ---- formats

const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[0-9a-f]{32}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const N8N_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const WAIT_MS = /^(?:0|[1-9][0-9]{0,6})$/;
const BEARER = /^Bearer (rpa_ck_[A-Za-z0-9_-]{43})$/;
const SIGNATURE_AUTH = /^RPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})$/;
const DATA_PATH = /^\/v1\/data\/([0-9a-f]{32})$/;
const B64URL = /^[A-Za-z0-9_-]*$/;
const CONTROL_CHAR = /\p{Cc}/u;
/** An unpaired surrogate (without the u flag a regex works on UTF-16 code units). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (s: string) => !LONE_SURROGATE.test(s);

const MODES: readonly HeartbeatMode[] = ['unattended', 'autoSignIn', 'signedIn'];
const SESSIONS: readonly HeartbeatSession[] = ['active', 'disconnected', 'signedOut', 'other'];
const RUN_MODES: readonly RunMode[] = ['run', 'repair', 'proof', 'import', 'try'];
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

const invalid = (field: string) => new ControlProtocolError('invalid_message', field);

function base64url(text: unknown, bytes: number): Buffer | undefined {
  if (typeof text !== 'string' || text.length !== Math.ceil((bytes * 4) / 3) || !B64URL.test(text)) return undefined;
  const raw = Buffer.from(text, 'base64url');
  return raw.length === bytes && raw.toString('base64url') === text ? raw : undefined;
}

const isSecretOf = (kind: ControlSecretKind) => (v: unknown): v is string =>
  typeof v === 'string' && v.startsWith(CONTROL_SECRET_PREFIXES[kind]) && base64url(v.slice(CONTROL_SECRET_PREFIXES[kind].length), 32) !== undefined;
const isSignature = (v: unknown): v is string => base64url(v, 64) !== undefined;

function publicKeyOf(text: unknown): KeyObject | undefined {
  const raw = base64url(text, 91);
  if (!raw || !raw.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) return undefined;
  try {
    return createPublicKey({ key: raw, format: 'der', type: 'spki' });
  } catch {
    return undefined;
  }
}
const isPublicKey = (v: unknown): v is string => publicKeyOf(v) !== undefined;

// ---- JSON

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

function decodeObject(text: unknown): Json {
  if (typeof text !== 'string') throw invalid('$');
  if (Buffer.byteLength(text, 'utf8') > CONTROL_LIMITS.maxControlMessageBytes) throw new ControlProtocolError('too_large', '$');
  if (!wellFormed(text)) throw invalid('$');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('$');
  }
  if (!isObject(value) || !sound(value, 1)) throw invalid('$');
  return value;
}

/** No deeper than maxJsonDepth, and every string (keys too) well-formed UTF-16. */
function sound(value: object, depth: number): boolean {
  if (depth > CONTROL_LIMITS.maxJsonDepth) return false;
  const items: unknown[] = Array.isArray(value) ? value : Object.entries(value).flat();
  for (const v of items) {
    if (typeof v === 'string' ? !wellFormed(v) : v !== null && typeof v === 'object' && !sound(v, depth + 1)) return false;
  }
  return true;
}

type Check<T> = (v: unknown) => v is T;
function field<T>(obj: Json, name: string, ok: Check<T>): T {
  if (!Object.hasOwn(obj, name) || !ok(obj[name])) throw invalid(name);
  return obj[name] as T;
}
const optional = <T>(obj: Json, name: string, ok: Check<T>): T | undefined => (Object.hasOwn(obj, name) ? field(obj, name, ok) : undefined);
const str = (re: RegExp): Check<string> => (v): v is string => typeof v === 'string' && re.test(v);
const oneOf = <T extends string>(list: readonly T[]): Check<T> => (v): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
const exactly = <T extends string>(want: T): Check<T> => (v): v is T => v === want;
const isBool: Check<boolean> = (v): v is boolean => typeof v === 'boolean';
const anyString: Check<string> = (v): v is string => typeof v === 'string';
const botName: Check<string> = (v): v is string => typeof v === 'string' && v.length >= 1 && v.length <= CONTROL_LIMITS.maxBotNameChars && !CONTROL_CHAR.test(v);
const runVersion: Check<number> = (v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2_147_483_647;
const errorMessage: Check<string> = (v): v is string => typeof v === 'string' && v.length <= CONTROL_LIMITS.maxErrorMessageChars;

/** Drops the fields that are undefined, so an absent optional field is absent in the result. */
const defined = <T extends object>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

function typeOf<T extends string>(obj: Json, known: readonly T[]): T {
  const type = field(obj, 'type', anyString);
  if (!(known as readonly string[]).includes(type)) throw new ControlProtocolError('unknown_type', 'type');
  return type as T;
}

// ---- machine leg

/** What a machine receives on the machine leg. */
export function parseServiceMessage(text: unknown): ServiceMessage {
  const m = decodeObject(text);
  const type = typeOf(m, ['challenge', 'welcome', 'open', 'resume', 'revoked'] as const);
  switch (type) {
    case 'challenge':
      return { type, protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)), nonce: field(m, 'nonce', str(HEX64)) };
    case 'welcome':
      return { type, machine: field(m, 'machine', str(MACHINE_ID)), name: field(m, 'name', str(NAME)), pool: field(m, 'pool', str(NAME)) };
    case 'open':
    case 'resume':
      return { type, channel: field(m, 'channel', str(CHANNEL)), nonce: field(m, 'nonce', str(HEX64)) };
    default:
      return { type };
  }
}

/** What the service receives on the machine leg. */
export function parseMachineMessage(text: unknown): MachineMessage {
  const m = decodeObject(text);
  const type = typeOf(m, ['auth', 'heartbeat'] as const);
  if (type === 'auth') return { type, machine: field(m, 'machine', str(MACHINE_ID)), signature: field(m, 'signature', isSignature) };
  return defined({
    type,
    version: field(m, 'version', str(VERSION)),
    protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)),
    mode: field(m, 'mode', oneOf(MODES)),
    session: field(m, 'session', oneOf(SESSIONS)),
    busy: field(m, 'busy', isBool),
    channel: optional(m, 'channel', str(CHANNEL)),
    policyHash: field(m, 'policyHash', str(HEX64)),
  });
}

// ---- worker leg

export function parseRunMetadata(text: unknown): RunMetadata {
  const r = decodeObject(text);
  return defined({
    workflowId: field(r, 'workflowId', str(N8N_ID)),
    executionId: field(r, 'executionId', str(N8N_ID)),
    mode: field(r, 'mode', oneOf(RUN_MODES)),
    bot: optional(r, 'bot', botName),
    version: optional(r, 'version', runVersion),
    hash: field(r, 'hash', str(HEX64)),
    keyFingerprint: optional(r, 'keyFingerprint', str(HEX64)),
  });
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** A header's value by its lowercase name; names are compared in ASCII without case. */
function header(headers: Record<string, string | string[] | undefined> | undefined, lower: string): string | undefined {
  for (const [k, v] of Object.entries(headers ?? {})) if (asciiLower(k) === lower) return typeof v === 'string' ? v : undefined;
  return undefined;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function runHeader(value: string | undefined): RunMetadata {
  if (value === undefined) throw invalid('x-rpa-run');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  if (!B64URL.test(value) || value.length % 4 === 1) throw invalid('x-rpa-run');
  const raw = Buffer.from(value, 'base64url');
  if (raw.toString('base64url') !== value) throw invalid('x-rpa-run');
  let text: string;
  try {
    text = UTF8.decode(raw);
  } catch {
    throw invalid('x-rpa-run');
  }
  try {
    return parseRunMetadata(text);
  } catch (e) {
    if (!(e instanceof ControlProtocolError)) throw e;
    throw invalid(e.field === '$' ? 'x-rpa-run' : `x-rpa-run.${e.field}`);
  }
}

const TARGETS = ['machine', 'pool', 'resume'] as const;
const QUERY_NAMES: readonly string[] = [...TARGETS, 'waitMs'];

/**
 * A worker's /v1/connect: the query without "?" (values taken as written, never percent-decoded) and the headers.
 * Checked in this order: Authorization (unauthorized), the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run.
 */
export function parseConnectRequest(query: string, headers: Record<string, string | string[] | undefined>): ConnectRequest {
  const bearer = BEARER.exec(header(headers, 'authorization') ?? '');
  if (!bearer || !isSecretOf('clientKey')(bearer[1])) throw new ControlProtocolError('unauthorized', 'authorization');
  const q: Record<string, string> = {};
  for (const part of String(query ?? '').split('&')) {
    if (part === '') continue;
    const at = part.indexOf('=');
    if (at < 0) throw invalid('query');
    const name = part.slice(0, at);
    if (!QUERY_NAMES.includes(name)) continue;
    if (Object.hasOwn(q, name)) throw invalid(name);
    q[name] = part.slice(at + 1);
  }
  const given = TARGETS.filter((t) => Object.hasOwn(q, t));
  if (given.length !== 1) throw invalid('target');
  const [kind] = given;
  if (!(kind === 'resume' ? CHANNEL : NAME).test(q[kind])) throw invalid(kind);
  let waitMs: number = CONTROL_LIMITS.defaultWaitMs;
  if (Object.hasOwn(q, 'waitMs')) {
    if (!WAIT_MS.test(q.waitMs) || Number(q.waitMs) > CONTROL_LIMITS.maxWaitMs) throw invalid('waitMs');
    waitMs = Number(q.waitMs);
  }
  const policyHash = header(headers, 'x-rpa-policy-hash');
  if (policyHash !== undefined && !HEX64.test(policyHash)) throw invalid('x-rpa-policy-hash');
  const run = runHeader(header(headers, 'x-rpa-run'));
  return defined({ target: { [kind]: q[kind] } as ConnectTarget, waitMs, clientKey: bearer[1], policyHash, run });
}

/** The headers of the 101 a worker gets. */
export function parseConnectAnswer(headers: Record<string, string | string[] | undefined>): ConnectAnswer {
  const machine = header(headers, 'x-rpa-machine');
  if (machine === undefined || !NAME.test(machine)) throw invalid('x-rpa-machine');
  const channel = header(headers, 'x-rpa-channel');
  if (channel === undefined || !CHANNEL.test(channel)) throw invalid('x-rpa-channel');
  return { machine, channel };
}

/** A machine's upgrade request for a data channel: the request path (with any query) and the headers. */
export function parseDataRequest(path: string, headers: Record<string, string | string[] | undefined>): DataRequest {
  const auth = SIGNATURE_AUTH.exec(header(headers, 'authorization') ?? '');
  if (!auth || !isSignature(auth[2])) throw new ControlProtocolError('unauthorized', 'authorization');
  const m = DATA_PATH.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('channel');
  return { channel: m[1], machine: auth[1], signature: auth[2] };
}

// ---- enrollment, errors, secrets

export function parseEnrollRequest(text: unknown): EnrollRequest {
  const r = decodeObject(text);
  return defined({
    token: field(r, 'token', isSecretOf('enrollmentToken')),
    name: field(r, 'name', str(NAME)),
    publicKey: field(r, 'publicKey', isPublicKey),
    proof: field(r, 'proof', isSignature),
    currentKeyProof: optional(r, 'currentKeyProof', isSignature),
  });
}

export function parseEnrollAnswer(text: unknown): EnrollAnswer {
  const a = decodeObject(text);
  return {
    machine: field(a, 'machine', str(MACHINE_ID)),
    name: field(a, 'name', str(NAME)),
    pool: field(a, 'pool', str(NAME)),
    status: field(a, 'status', oneOf(['active', 'pending'] as const)),
  };
}

/** The JSON body of every refusal over HTTP. A code this version does not know is kept as it is. */
export function parseErrorAnswer(text: unknown): ErrorAnswer {
  const a = decodeObject(text);
  return { error: field(a, 'error', str(ERROR_CODE)), message: field(a, 'message', errorMessage) };
}

/** A secret of a kind as given, or throws invalid_message at "secret" (or "kind"). */
export function parseControlSecret(kind: string, secret: unknown): string {
  if (!Object.hasOwn(CONTROL_SECRET_PREFIXES, kind)) throw invalid('kind');
  if (!isSecretOf(kind as ControlSecretKind)(secret)) throw invalid('secret');
  return secret as string;
}

/** How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex. */
export function controlSecretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

// ---- signatures

const PURPOSES: Record<string, [string, Check<string>][]> = {
  machine: [['machine', str(MACHINE_ID)], ['nonce', str(HEX64)]],
  data: [['machine', str(MACHINE_ID)], ['channel', str(CHANNEL)], ['nonce', str(HEX64)]],
  enroll: [['name', str(NAME)], ['publicKey', isPublicKey], ['tokenHash', str(HEX64)]],
  'enroll-current-key': [['name', str(NAME)], ['publicKey', isPublicKey], ['tokenHash', str(HEX64)]],
};

/** The exact text a machine signs: the protocol, the purpose, then its fields, joined by "\n" (none at the end). */
export function controlSignedText(purpose: string, fields: Record<string, string>): string {
  if (!Object.hasOwn(PURPOSES, purpose)) throw invalid('purpose');
  return [CONTROL_PROTOCOL, purpose, ...PURPOSES[purpose].map(([name, ok]) => field(fields ?? {}, name, ok))].join('\n');
}

/** Whether `signature` (base64url r and s) is the key's ECDSA P-256 SHA-256 signature of the text. Never throws. */
export function verifyControlSignature(publicKey: string, text: string, signature: string): boolean {
  const key = publicKeyOf(publicKey);
  const sig = base64url(signature, 64);
  if (!key || !sig || typeof text !== 'string') return false;
  return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
}

// ---- what a worker sends

/** The X-RPA-Run value for run metadata. */
export function encodeRunMetadata(run: RunMetadata): string {
  const text = JSON.stringify(defined(run));
  parseRunMetadata(text);
  const value = Buffer.from(text, 'utf8').toString('base64url');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  return value;
}

export interface ConnectOptions {
  machine?: string;
  pool?: string;
  resume?: string;
  /** How long to wait for a free machine (default 300 000, at most 3 600 000). */
  waitMs?: number;
  clientKey: string;
  policyHash?: string;
  run: RunMetadata;
}

/**
 * The path (with its query) and headers of a worker's upgrade request to /v1/connect, checked as the service checks
 * them. The WebSocket headers (Host, Upgrade, Sec-WebSocket-*) are the caller's.
 */
export function connectRequest(o: ConnectOptions): { path: string; headers: Record<string, string> } {
  if (!isSecretOf('clientKey')(o.clientKey)) throw new ControlProtocolError('unauthorized', 'authorization');
  const target = defined({ machine: o.machine, pool: o.pool, resume: o.resume });
  const kinds = Object.keys(target) as (keyof typeof target)[];
  if (kinds.length !== 1) throw invalid('target');
  const [kind] = kinds;
  if (!(kind === 'resume' ? CHANNEL : NAME).test(target[kind]!)) throw invalid(kind);
  if (o.waitMs !== undefined && !(Number.isInteger(o.waitMs) && o.waitMs >= 0 && o.waitMs <= CONTROL_LIMITS.maxWaitMs)) throw invalid('waitMs');
  if (o.policyHash !== undefined && !HEX64.test(o.policyHash)) throw invalid('x-rpa-policy-hash');
  const headers: Record<string, string> = { Authorization: `Bearer ${o.clientKey}` };
  if (o.policyHash !== undefined) headers[CONTROL_HEADERS.policyHash] = o.policyHash;
  headers[CONTROL_HEADERS.run] = encodeRunMetadata(o.run);
  return { path: `${CONTROL_PATHS.connect}?${kind}=${target[kind]}${o.waitMs === undefined ? '' : `&waitMs=${o.waitMs}`}`, headers };
}

/** The JSON body of a refusal (the fake service in tests; RPA Control makes its own). */
export function controlErrorAnswer(code: string, message: string): string {
  const text = JSON.stringify({ error: code, message });
  parseErrorAnswer(text);
  return text;
}
