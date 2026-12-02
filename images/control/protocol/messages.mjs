// The messages of rpa-control/1: one parser for each thing a peer receives, and builders for what it sends. A parser
// returns the message with only the fields this version knows (fields it does not know are ignored) or throws a
// ControlProtocolError naming the code and the first field that is wrong, in the order the protocol document lists
// the fields. The engine (packages/engine/src/desktop/control-protocol.ts) and the RPA Supervisor
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs) implement the same rules: see limits.mjs for why
// three copies exist. protocol/fixtures holds the cases all three must answer the same way; a change goes to the
// document, the fixtures and all three together. Zero dependencies.

import { createHash, createPublicKey, KeyObject, randomBytes, sign, verify } from 'node:crypto';
import { ControlProtocolError } from './errors.mjs';
import {
  BOT_NAME_REFUSED, CONTROL_BYTES, CONTROL_ERRORS, CONTROL_FORMATS, CONTROL_LIMITS, CONTROL_PATHS, CONTROL_PROTOCOL,
  CONTROL_PURPOSES, CONTROL_SECRET_PREFIXES, QUEUE_LIMITS, QUEUE_NEXT,
} from './limits.mjs';

// ---- formats

/** Each format of CONTROL_FORMATS as a RegExp, built from the pattern text all three implementations share. */
const F = Object.freeze(Object.fromEntries(Object.entries(CONTROL_FORMATS).map(([name, pattern]) => [name, new RegExp(pattern)])));

/** Whether a value has a format of CONTROL_FORMATS (the constants test runs shared samples through this). */
export function matchesFormat(format, value) {
  if (!Object.hasOwn(F, format)) throw new RangeError(`no format ${format}`);
  return typeof value === 'string' && F[format].test(value);
}

const hex4 = (n) => `\\u${n.toString(16).padStart(4, '0')}`;
/** One of BOT_NAME_REFUSED's characters. Without the u flag a RegExp works on UTF-16 code units, as the list does. */
const BOT_NAME_REFUSED_CHAR = new RegExp(`[${BOT_NAME_REFUSED.map(([a, b]) => (a === b ? hex4(a) : `${hex4(a)}-${hex4(b)}`)).join('')}]`);

/** An uncompressed P-256 public key in SubjectPublicKeyInfo DER: these 27 bytes, then x and y (32 bytes each). */
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

const invalid = (field) => new ControlProtocolError('invalid_message', field);

/** Base64url without padding, exactly `bytes` long when decoded, in its one canonical spelling; else undefined. */
function base64url(text, bytes) {
  if (typeof text !== 'string' || text.length !== Math.ceil((bytes * 4) / 3) || !F.base64url.test(text)) return undefined;
  const raw = Buffer.from(text, 'base64url');
  return raw.length === bytes && raw.toString('base64url') === text ? raw : undefined;
}

/** A secret of one kind: its prefix, then 32 bytes in canonical base64url. */
const isSecretOf = (kind) => (v) => typeof v === 'string' && v.startsWith(CONTROL_SECRET_PREFIXES[kind])
  && base64url(v.slice(CONTROL_SECRET_PREFIXES[kind].length), CONTROL_BYTES.secret) !== undefined;
const isSignature = (v) => base64url(v, CONTROL_BYTES.signature) !== undefined;

/**
 * The key object of a protocol public key (uncompressed P-256 SPKI, on the curve), or undefined. Keep the result to
 * verify many signatures with one key: importing it costs about a fifth of a check.
 */
export function publicKeyObject(text) {
  const raw = base64url(text, CONTROL_BYTES.publicKey);
  // The prefix names P-256: another curve with an OID of the same length (SM2) would otherwise be a 91-byte key too.
  if (!raw || !raw.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) return undefined;
  try {
    // OpenSSL refuses a point that is not on the curve and coordinates that are not below p.
    return createPublicKey({ key: raw, format: 'der', type: 'spki' });
  } catch {
    return undefined;
  }
}
const isPublicKey = (v) => publicKeyObject(v) !== undefined;

// ---- JSON

/** The JSON object of a message of at most maxBytes, or throws too_large or invalid_message at "$". */
function decodeObject(text, maxBytes = CONTROL_LIMITS.maxControlMessageBytes) {
  if (typeof text !== 'string') throw invalid('$');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ControlProtocolError('too_large', '$');
  // isWellFormed: no unpaired surrogate. (The engine's copy uses a pattern: its TypeScript library has no isWellFormed.)
  if (!text.isWellFormed()) throw invalid('$');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('$');
  }
  if (!isObject(value) || !sound(value, 1)) throw invalid('$');
  return value;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** No deeper than maxJsonDepth, and every string (keys too) well-formed UTF-16. */
function sound(value, depth) {
  if (depth > CONTROL_LIMITS.maxJsonDepth) return false;
  const items = Array.isArray(value) ? value : Object.entries(value).flat();
  for (const v of items) {
    if (typeof v === 'string' ? !v.isWellFormed() : v !== null && typeof v === 'object' && !sound(v, depth + 1)) return false;
  }
  return true;
}

/** A field of a decoded object: required (missing or wrong throws invalid_message at `prefix + name`). */
function field(obj, name, ok, prefix = '') {
  if (!Object.hasOwn(obj, name) || !ok(obj[name])) throw invalid(prefix + name);
  return obj[name];
}
/** An optional field: absent gives undefined; present must pass (null does not). */
function optional(obj, name, ok, prefix = '') {
  return Object.hasOwn(obj, name) ? field(obj, name, ok, prefix) : undefined;
}
const str = (re) => (v) => typeof v === 'string' && re.test(v);
const isBool = (v) => typeof v === 'boolean';
const exactly = (want) => (v) => v === want;
const integer = (min, max) => (v) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const enumValue = str(F.enumValue);
const botName = (v) => typeof v === 'string' && v.length >= 1 && v.length <= CONTROL_LIMITS.maxBotNameChars && !BOT_NAME_REFUSED_CHAR.test(v);
const errorMessage = (v) => typeof v === 'string' && v.length <= CONTROL_LIMITS.maxErrorMessageChars;
const features = (v) => Array.isArray(v) && v.length <= CONTROL_LIMITS.maxFeatures && v.every(str(F.feature));

/** Copies the fields whose value is not undefined, so an absent optional field is absent in the result. */
const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
const copied = (list) => (list === undefined ? undefined : [...list]);

function typeOf(obj, known) {
  const type = field(obj, 'type', (v) => typeof v === 'string');
  if (!known.includes(type)) throw new ControlProtocolError('unknown_type', 'type');
  return type;
}

// ---- machine leg

/** What a machine receives on the machine leg: challenge, welcome, open, resume or revoked. */
export function parseServiceMessage(text) {
  const m = decodeObject(text);
  const type = typeOf(m, ['challenge', 'welcome', 'open', 'resume', 'revoked']);
  switch (type) {
    case 'challenge':
      return { type, protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)), nonce: field(m, 'nonce', str(F.hex64)) };
    case 'welcome':
      return defined({
        type,
        machineId: field(m, 'machineId', str(F.machineId)),
        name: field(m, 'name', str(F.name)),
        pool: field(m, 'pool', str(F.name)),
        features: copied(optional(m, 'features', features)),
      });
    case 'open':
    case 'resume':
      return { type, channel: field(m, 'channel', str(F.channel)), nonce: field(m, 'nonce', str(F.hex64)) };
    default:
      return { type };
  }
}

/**
 * What the service receives on the machine leg. Before authentication (`authenticated: false`, the default) the
 * message is at most maxPreAuthMessageBytes and must be an `auth`; after it, at most maxControlMessageBytes and a
 * heartbeat. A known type in the wrong place is invalid_message at "type".
 */
export function parseMachineMessage(text, { authenticated = false } = {}) {
  const m = decodeObject(text, authenticated ? CONTROL_LIMITS.maxControlMessageBytes : CONTROL_LIMITS.maxPreAuthMessageBytes);
  const type = typeOf(m, ['auth', 'heartbeat']);
  if ((type === 'auth') === authenticated) throw invalid('type');
  if (type === 'auth') return { type, machineId: field(m, 'machineId', str(F.machineId)), signature: field(m, 'signature', isSignature) };
  return defined({
    type,
    version: field(m, 'version', str(F.version)),
    protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)),
    mode: field(m, 'mode', enumValue),
    session: field(m, 'session', enumValue),
    busy: field(m, 'busy', isBool),
    channel: optional(m, 'channel', str(F.channel)),
    policyHash: field(m, 'policyHash', str(F.hex64)),
    features: copied(optional(m, 'features', features)),
  });
}

// ---- worker leg

/** The run metadata a worker sends (the JSON inside X-RPA-Run). Declared by the worker, never verified. */
export function parseRunMetadata(text) {
  const r = decodeObject(text);
  return defined({
    workflowId: field(r, 'workflowId', str(F.n8nId)),
    executionId: field(r, 'executionId', str(F.n8nId)),
    mode: field(r, 'mode', enumValue),
    bot: optional(r, 'bot', botName),
    version: optional(r, 'version', integer(1, CONTROL_LIMITS.maxRunVersion)),
    hash: field(r, 'hash', str(F.hex64)),
    keyFingerprint: optional(r, 'keyFingerprint', str(F.hex64)),
  });
}

/** What a worker receives on /v1/connect after the 101, before the pass-through: `ready`. */
export function parseWorkerMessage(text) {
  const m = decodeObject(text);
  const type = typeOf(m, ['ready']);
  return defined({
    type,
    machine: field(m, 'machine', str(F.name)),
    channel: field(m, 'channel', str(F.channel)),
    features: copied(optional(m, 'features', features)),
  });
}

const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** A header's value by its lowercase name, from an object with header names in any ASCII case; undefined when absent. */
function header(headers, lower) {
  for (const [k, v] of Object.entries(headers ?? {})) if (asciiLower(k) === lower) return typeof v === 'string' ? v : undefined;
  return undefined;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function runHeader(value) {
  if (value === undefined) throw invalid('x-rpa-run');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  if (!F.base64url.test(value) || value.length % 4 === 1) throw invalid('x-rpa-run');
  const raw = Buffer.from(value, 'base64url');
  if (raw.toString('base64url') !== value) throw invalid('x-rpa-run');
  let text;
  try {
    text = UTF8.decode(raw);
  } catch {
    throw invalid('x-rpa-run');
  }
  try {
    return parseRunMetadata(text);
  } catch (e) {
    if (!(e instanceof ControlProtocolError)) throw e;
    throw e.field === '$' ? invalid('x-rpa-run') : invalid(`x-rpa-run.${e.field}`);
  }
}

/**
 * The client key of a request (`Authorization: Bearer rpa_ck_...`, the scheme case-sensitive), or throws unauthorized.
 * RPA Control looks the key up before it parses or decodes anything else of the request.
 */
export function parseClientKey(headers) {
  const bearer = F.bearer.exec(header(headers, 'authorization') ?? '');
  if (!bearer || !isSecretOf('clientKey')(bearer[1])) throw new ControlProtocolError('unauthorized', 'authorization');
  return bearer[1];
}

const TARGETS = ['machine', 'pool', 'resume'];
const QUERY_NAMES = [...TARGETS, 'waitMs'];

/** The result keeps the client key out of JSON.stringify and console.log: it is there, but not enumerable. */
function withClientKey(obj, clientKey) {
  return Object.defineProperty(obj, 'clientKey', { value: clientKey, enumerable: false });
}

/**
 * The worker's upgrade request to /v1/connect: `query` without "?", `headers` with names in any case. Values in the
 * query are taken as written, never percent-decoded: none of them holds a character that would need it. A parameter
 * this version does not know is ignored, with or without "=". Checked in this order: Authorization (unauthorized),
 * the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run. `resume` is parsed but not accepted in version 1.
 */
export function parseConnectRequest(query, headers) {
  const clientKey = parseClientKey(headers);
  const q = {};
  for (const part of String(query ?? '').split('&')) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const name = at < 0 ? part : part.slice(0, at);
    if (!QUERY_NAMES.includes(name)) continue;
    if (at < 0 || Object.hasOwn(q, name)) throw invalid(name);
    q[name] = part.slice(at + 1);
  }
  const given = TARGETS.filter((t) => Object.hasOwn(q, t));
  if (given.length !== 1) throw invalid('target');
  const [kind] = given;
  if (!(kind === 'resume' ? F.channel : F.name).test(q[kind])) throw invalid(kind);
  let waitMs = CONTROL_LIMITS.defaultWaitMs;
  if (Object.hasOwn(q, 'waitMs')) {
    if (!F.waitMs.test(q.waitMs) || Number(q.waitMs) > CONTROL_LIMITS.maxWaitMs) throw invalid('waitMs');
    waitMs = Number(q.waitMs);
  }
  const policyHash = header(headers, 'x-rpa-policy-hash');
  if (policyHash !== undefined && !F.hex64.test(policyHash)) throw invalid('x-rpa-policy-hash');
  const run = runHeader(header(headers, 'x-rpa-run'));
  return withClientKey(defined({ target: { [kind]: q[kind] }, waitMs, policyHash, run }), clientKey);
}

/** A machine's upgrade request for a data channel: the request path (no query) and the headers. */
export function parseDataRequest(path, headers) {
  const auth = F.signatureAuthorization.exec(header(headers, 'authorization') ?? '');
  if (!auth || !isSignature(auth[2])) throw new ControlProtocolError('unauthorized', 'authorization');
  const m = F.dataPath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('channel');
  return { channel: m[1], machineId: auth[1], signature: auth[2] };
}

// ---- enrollment and errors

export function parseEnrollRequest(text) {
  const r = decodeObject(text);
  return defined({
    token: field(r, 'token', isSecretOf('enrollmentToken')),
    name: field(r, 'name', str(F.name)),
    publicKey: field(r, 'publicKey', isPublicKey),
    proof: field(r, 'proof', isSignature),
    currentKeyProof: optional(r, 'currentKeyProof', isSignature),
  });
}

/** The 200 answer to an enrollment. A status other than `active` counts as not active. */
export function parseEnrollAnswer(text) {
  const a = decodeObject(text);
  return {
    machineId: field(a, 'machineId', str(F.machineId)),
    name: field(a, 'name', str(F.name)),
    pool: field(a, 'pool', str(F.name)),
    status: field(a, 'status', enumValue),
  };
}

/**
 * The JSON body of every refusal over HTTP. A code this version does not know is kept as it is. A body that is not
 * one (a proxy's error page) throws like any other: a caller then goes by the HTTP status alone, never gives up for it.
 */
export function parseErrorAnswer(text) {
  const a = decodeObject(text);
  return { error: field(a, 'error', str(F.errorCode)), message: field(a, 'message', errorMessage) };
}

// ---- work queues

/** The queue of a claim's path, matched as written (never percent-decoded). */
export function parseQueuePath(path) {
  const m = F.queuePath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('queue');
  return { queue: m[1] };
}

/** The body of POST /v1/queues/<queue>/next. */
export function parseQueueClaim(text) {
  const r = decodeObject(text);
  return defined({
    max: field(r, 'max', integer(1, QUEUE_NEXT.maxItems)),
    waitMs: field(r, 'waitMs', integer(0, QUEUE_NEXT.maxWaitMs)),
    lockSeconds: field(r, 'lockSeconds', integer(QUEUE_NEXT.minLockSeconds, QUEUE_NEXT.maxLockSeconds)),
    watcher: field(r, 'watcher', str(F.watcher)),
    limit: field(r, 'limit', integer(1, QUEUE_NEXT.maxLimit)),
    peek: optional(r, 'peek', isBool),
    claimId: optional(r, 'claimId', str(F.claimId)),
  });
}

const LOCK_FIELDS = ['lockToken', 'lockedUntil', 'lockSeconds'];

function queueItem(item, at) {
  const p = `items.${at}.`;
  if (!isObject(item)) throw invalid(`items.${at}`);
  const id = field(item, 'id', str(F.queueItemId), p);
  const payload = field(item, 'payload', isObject, p);
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > QUEUE_LIMITS.maxPayloadBytes) throw new ControlProtocolError('too_large', `${p}payload`);
  const attempt = field(item, 'attempt', integer(1, CONTROL_LIMITS.maxRunVersion), p);
  // A claimed item holds a lock (all three fields); a peeked one holds none.
  const locked = LOCK_FIELDS.some((f) => Object.hasOwn(item, f));
  const lock = locked ? {
    lockToken: field(item, 'lockToken', str(F.lockToken), p),
    lockedUntil: field(item, 'lockedUntil', str(F.time), p),
    lockSeconds: field(item, 'lockSeconds', integer(QUEUE_NEXT.minLockSeconds, QUEUE_NEXT.maxLockSeconds), p),
  } : {};
  return defined({ id, payload, attempt, ...lock, deadline: optional(item, 'deadline', str(F.time), p) });
}

/** The 200 answer of a claim: up to maxItems items, none when nothing was ready within waitMs. */
export function parseQueueClaimAnswer(text) {
  const a = decodeObject(text, QUEUE_LIMITS.maxClaimAnswerBytes);
  const items = field(a, 'items', (v) => Array.isArray(v) && v.length <= QUEUE_NEXT.maxItems);
  return { items: items.map(queueItem) };
}

// ---- signatures

/** How each field of a signed text is checked. */
const SIGNED_FIELDS = {
  audience: str(F.audience),
  machineId: str(F.machineId),
  nonce: str(F.hex64),
  channel: str(F.channel),
  name: str(F.name),
  publicKey: isPublicKey,
  tokenHash: str(F.hex64),
};

/**
 * The exact text a machine signs: lines joined by "\n" (no line break at the end): the protocol, the purpose, then the
 * purpose's fields (CONTROL_PURPOSES), the first being the audience: the host the machine dialled. No field can hold a
 * line break, so no text of one purpose or field list reads as another.
 */
export function signedText(purpose, fields) {
  if (!Object.hasOwn(CONTROL_PURPOSES, purpose)) throw invalid('purpose');
  if (!isObject(fields)) throw invalid('fields');
  const values = CONTROL_PURPOSES[purpose].map((name) => field(fields, name, SIGNED_FIELDS[name]));
  return [CONTROL_PROTOCOL, purpose, ...values].join('\n');
}

/**
 * The audience a machine signs for a service URL (from its connection settings, never from an answer): the host,
 * lowercase, with ":port" only when the port is not 443. RPA Control compares it with its configured public host names.
 */
export function audienceOf(url) {
  const u = new URL(url);
  const port = u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80');
  const audience = `${u.hostname.toLowerCase()}${port === '443' ? '' : `:${port}`}`;
  if (!F.audience.test(audience)) throw invalid('audience');
  return audience;
}

const isP256PublicKeyObject =(k) => k instanceof KeyObject && k.type === 'public' && k.asymmetricKeyType === 'ec'
  && k.asymmetricKeyDetails?.namedCurve === 'prime256v1';

/**
 * Whether `signature` (base64url r and s) is the key's ECDSA P-256 SHA-256 signature of the text's UTF-8 bytes. The key
 * is the protocol's text or a key object from publicKeyObject. Malformed input is false, never an exception.
 */
export function verifySignature(publicKey, text, signature) {
  const key = typeof publicKey === 'string' ? publicKeyObject(publicKey) : isP256PublicKeyObject(publicKey) ? publicKey : undefined;
  const sig = base64url(signature, CONTROL_BYTES.signature);
  if (!key || !sig || typeof text !== 'string') return false;
  try {
    return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch {
    return false;
  }
}

/** Signs with a P-256 private key (a software key: the fake machine and tests). */
export function signText(privateKey, text) {
  return sign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

/** A P-256 key object (public, or private for its public half) as the protocol writes it: SPKI DER, base64url. */
export function publicKeyText(keyObject) {
  const pub = keyObject?.type === 'public' ? keyObject : createPublicKey(keyObject);
  const text = pub.export({ format: 'der', type: 'spki' }).toString('base64url');
  if (!isPublicKey(text)) throw invalid('publicKey');
  return text;
}

/** SHA-256 of a public key's SubjectPublicKeyInfo DER, lowercase hex: the run metadata's keyFingerprint. */
export function keyFingerprint(publicKey) {
  const raw = base64url(publicKey, CONTROL_BYTES.publicKey);
  if (!raw || !isPublicKey(publicKey)) throw invalid('publicKey');
  return createHash('sha256').update(raw).digest('hex');
}

/** A secret of a kind (a key of CONTROL_SECRET_PREFIXES) as given, or throws invalid_message at "secret" ("kind"). */
export function parseSecret(kind, secret) {
  if (!Object.hasOwn(CONTROL_SECRET_PREFIXES, kind)) throw invalid('kind');
  if (!isSecretOf(kind)(secret)) throw invalid('secret');
  return secret;
}

/** How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex. */
export function secretHash(secret) {
  return createHash('sha256').update(String(secret), 'utf8').digest('hex');
}

/** A new secret of a kind: its prefix and 32 random bytes in base64url. */
export const newSecret = (kind) => parseSecret(kind, `${CONTROL_SECRET_PREFIXES[kind]}${randomBytes(CONTROL_BYTES.secret).toString('base64url')}`);
export const newNonce = () => randomBytes(CONTROL_BYTES.nonce).toString('hex');
export const newChannelId = () => randomBytes(CONTROL_BYTES.channel).toString('hex');
/** A machine id: 128 random bits in base64url (22 characters). */
export const newMachineId = () => randomBytes(16).toString('base64url');

/** Machine and pool names are compared without ASCII case (A to Z only): the key to compare them by. */
export const nameKey = (name) => asciiLower(String(name));

// ---- reconnecting

const ACTIONS = {
  // code: [machine, worker]
  invalid_message: ['retry', 'stop'],
  too_large: ['retry', 'stop'],
  unauthorized: ['retry', 'stop'],
  forbidden: ['stop', 'stop'],
  policy_invalid: ['stop', 'stop'],
  token_invalid: ['stop', 'stop'],
  proof_invalid: ['stop', 'stop'],
  name_taken: ['stop', 'stop'],
  no_free_machine: ['stop', 'stop'],
  lock_lost: ['stop', 'stop'],
  machine_revoked: ['stop', 'stop'],
  machine_pending: ['pending', 'stop'],
  machine_released: ['stop', 'stop'],
  auth_timeout: ['retry', 'retry'],
  machine_duplicate: ['retry', 'retry'],
  runner_busy: ['retry', 'retry'],
  too_many_connections: ['retry', 'retry'],
  rate_limited: ['retry', 'retry'],
  not_leader: ['retry', 'retry'],
  internal_error: ['retry', 'retry'],
};

/**
 * What a machine's connector (`side: "machine"`) or a worker (`side: "worker"`) does when a connection ends or is
 * refused: "retry" (back off, then connect again), "pending" (connect again after pendingRetryMs) or "stop". `code`
 * is the error code (the JSON body's `error`, or the close reason), `status` the HTTP status, `closeCode` the
 * WebSocket close code; `ready`: the worker had its `ready`, so a run may have started. A code a client does not know
 * goes by its class: a close code 4000 to 4999 as the HTTP status it ends in (4429 as 429); other 4xx stop,
 * everything else retries (5xx, 429, a standard close code, no answer at all).
 */
export function reconnectAction({ side, code, status, closeCode, ready = false }) {
  if (side !== 'machine' && side !== 'worker') throw invalid('side');
  if (side === 'worker' && ready) return code === 'runner_busy' ? 'retry' : 'stop';
  if (typeof code === 'string' && Object.hasOwn(ACTIONS, code)) return ACTIONS[code][side === 'machine' ? 0 : 1];
  const klass = Number.isInteger(status) ? status
    : Number.isInteger(closeCode) && closeCode >= 4000 && closeCode <= 4999 ? closeCode - 4000
      : undefined;
  if (klass === undefined) return 'retry';
  if (klass === 429 || (klass >= 500 && klass <= 599)) return 'retry';
  return klass >= 400 && klass <= 499 ? 'stop' : 'retry';
}

/**
 * How long to wait before the next attempt. "retry": full jitter, `random` (0 <= random < 1) times
 * min(backoffMaxMs, backoffInitialMs * 2^attempt), attempt counting from 0; "pending": pendingRetryMs. Never less
 * than a Retry-After the answer carried. Whole milliseconds, rounded down.
 */
export function reconnectDelayMs({ action, attempt = 0, retryAfterSeconds, random }) {
  if (action !== 'retry' && action !== 'pending') throw invalid('action');
  if (!Number.isInteger(attempt) || attempt < 0) throw invalid('attempt');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw invalid('random');
  const floor = Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 0;
  const base = action === 'pending' ? CONTROL_LIMITS.pendingRetryMs
    : Math.floor(random * Math.min(CONTROL_LIMITS.backoffMaxMs, CONTROL_LIMITS.backoffInitialMs * 2 ** Math.min(attempt, 30)));
  return Math.max(base, floor);
}

// ---- builders: each makes the text and reads it back with its parser, so nothing invalid leaves

const checked = (parse, obj, ...args) => {
  const text = JSON.stringify(obj);
  parse(text, ...args);
  return text;
};

/** Machine-leg and worker-leg control messages as JSON text. */
export const message = Object.freeze({
  challenge: (nonce) => checked(parseServiceMessage, { type: 'challenge', protocol: CONTROL_PROTOCOL, nonce }),
  welcome: ({ machineId, name, pool, features: list }) => checked(parseServiceMessage, defined({ type: 'welcome', machineId, name, pool, features: list })),
  open: (channel, nonce) => checked(parseServiceMessage, { type: 'open', channel, nonce }),
  resume: (channel, nonce) => checked(parseServiceMessage, { type: 'resume', channel, nonce }),
  revoked: () => checked(parseServiceMessage, { type: 'revoked' }),
  auth: (machineId, signature) => checked(parseMachineMessage, { type: 'auth', machineId, signature }, { authenticated: false }),
  heartbeat: ({ version, mode, session, busy, channel, policyHash, features: list }) => checked(parseMachineMessage, defined({
    type: 'heartbeat', version, protocol: CONTROL_PROTOCOL, mode, session, busy, channel, policyHash, features: list,
  }), { authenticated: true }),
  ready: ({ machine, channel, features: list }) => checked(parseWorkerMessage, defined({ type: 'ready', machine, channel, features: list })),
});

/** The X-RPA-Run value for run metadata. */
export function encodeRunMetadata(run) {
  const value = Buffer.from(checked(parseRunMetadata, defined(run ?? {})), 'utf8').toString('base64url');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  return value;
}

/** The query of a worker's /v1/connect, without "?": exactly one of machine, pool and resume, and waitMs if given. */
export function connectQuery({ machine, pool, resume, waitMs }) {
  const target = defined({ machine, pool, resume });
  const kinds = Object.keys(target);
  if (kinds.length !== 1) throw invalid('target');
  const [kind] = kinds;
  if (!(kind === 'resume' ? F.channel : F.name).test(target[kind])) throw invalid(kind);
  if (waitMs !== undefined && !integer(0, CONTROL_LIMITS.maxWaitMs)(waitMs)) throw invalid('waitMs');
  return `${kind}=${target[kind]}${waitMs === undefined ? '' : `&waitMs=${waitMs}`}`;
}

/** The body of a refusal. The message names only what the caller already knows: never a value it did not send. */
export function errorAnswer(code, text) {
  return checked(parseErrorAnswer, { error: code, message: text });
}

/** The close code and reason a connection is ended with for an error code (the reason is the code). */
export function closeFor(code) {
  const close = Object.hasOwn(CONTROL_ERRORS, code) ? CONTROL_ERRORS[code].close : null;
  if (close === null) throw invalid('code');
  return { code: close, reason: code };
}

/** The Authorization value of a machine's data channel request. */
export function dataAuthorization(machineId, signature) {
  if (!F.machineId.test(machineId)) throw invalid('machineId');
  if (!isSignature(signature)) throw invalid('signature');
  return `RPA-Signature ${machineId} ${signature}`;
}

/** The path of a data channel. */
export function dataPath(channel) {
  if (!F.channel.test(channel)) throw invalid('channel');
  return `${CONTROL_PATHS.data}${channel}`;
}

/** The path of a claim on a queue. */
export function queuePath(queue) {
  if (!F.name.test(queue)) throw invalid('queue');
  return `${CONTROL_PATHS.queues}${queue}/next`;
}
