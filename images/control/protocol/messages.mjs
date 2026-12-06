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
  CONTROL_PURPOSES, CONTROL_SECRET_PREFIXES, QUEUE_LIMITS, QUEUE_NEXT, QUEUE_OUTCOMES,
} from './limits.mjs';

// ---- formats

/** Each format of CONTROL_FORMATS as a RegExp, built from the pattern text all three implementations share. */
const F = Object.freeze(Object.fromEntries(Object.entries(CONTROL_FORMATS).map(([name, pattern]) => [name, new RegExp(pattern)])));

/** A time: the pattern, and a real one (it reads back the same, so 31 February is not a time). */
const isTime = (v) => typeof v === 'string' && F.time.test(v) && new Date(v).toISOString() === v;

/** Whether a value has a format of CONTROL_FORMATS (the constants test runs shared samples through this). */
export function matchesFormat(format, value) {
  if (!Object.hasOwn(F, format)) throw new RangeError(`no format ${format}`);
  if (format === 'time') return isTime(value);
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
 * heartbeat. A known type in the wrong place is invalid_message at "type". `authenticated` must be a boolean (or
 * absent): anything else is a caller's mistake and throws a TypeError, so a truthy id never opens the check.
 */
export function parseMachineMessage(text, { authenticated = false } = {}) {
  if (typeof authenticated !== 'boolean') throw new TypeError('parseMachineMessage: authenticated must be true or false');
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

/**
 * A header's value by its lowercase name, from an object with header names in any ASCII case; undefined when absent. A
 * header given more than once is refused: unauthorized for Authorization, invalid_message at the header otherwise.
 */
function header(headers, lower) {
  let found;
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (asciiLower(k) !== lower || v === undefined) continue;
    // Given more than once (two names, or a list): refused.
    if (found !== undefined || typeof v !== 'string') throw lower === 'authorization' ? new ControlProtocolError('unauthorized', lower) : invalid(lower);
    found = v;
  }
  return found;
}

/**
 * A request's headers as the parse functions here take them, from the headers as the request carried them (Node's
 * `rawHeaders`): a header given once is its value, one given more than once the list of its values, which they refuse.
 * Node's `req.headers` cannot be used for this: it keeps only the first of some repeated headers, Authorization among
 * them, so a second one would go unseen.
 * @param {{ rawHeaders?: string[] }} req a request of node:http (or anything with its rawHeaders)
 * @returns {Record<string, string | string[]>}
 */
export function requestHeaders(req) {
  const headers = Object.create(null);
  const raw = req?.rawHeaders ?? [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = asciiLower(String(raw[i]));
    const value = String(raw[i + 1]);
    const had = headers[name];
    if (had === undefined) headers[name] = value;
    else if (Array.isArray(had)) had.push(value);
    else headers[name] = [had, value];
  }
  return headers;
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

/** Keeps a secret out of JSON.stringify, console.log and a spread: readable by name, but not enumerable. */
function withSecret(obj, name, value) {
  return Object.defineProperty(obj, name, { value, enumerable: false });
}

/**
 * The worker's upgrade request to /v1/connect: `query` without "?", `headers` with names in any case. Values in the
 * query are taken as written, never percent-decoded: none of them holds a character that would need it. A parameter
 * this version does not know is ignored, with or without "=". Checked in this order: Authorization (unauthorized),
 * the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run. `resume` is parsed; a service that does not support
 * resuming (RPA Control without its channel records) then refuses the request with 400 invalid_message.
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
  return withSecret(defined({ target: { [kind]: q[kind] }, waitMs, policyHash, run }), 'clientKey', clientKey);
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

/** The body of POST /v1/enroll. The token is in the result, but not enumerable (see withSecret). */
export function parseEnrollRequest(text) {
  const r = decodeObject(text);
  const token = field(r, 'token', isSecretOf('enrollmentToken'));
  return withSecret(defined({
    name: field(r, 'name', str(F.name)),
    publicKey: field(r, 'publicKey', isPublicKey),
    proof: field(r, 'proof', isSignature),
    currentKeyProof: optional(r, 'currentKeyProof', isSignature),
  }), 'token', token);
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

/** A queue path, as written (never percent-decoded): { queue, action }, action next (claim) or items (add). */
export function parseQueuePath(path) {
  const m = F.queuePath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('queue');
  return { queue: m[1], action: m[2] };
}

/** An item path: { id, action }, action complete, extend or defer. */
export function parseItemPath(path) {
  const m = F.itemPath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('item');
  return { id: m[1], action: m[2] };
}

/** No U+0000 in any string or key: PostgreSQL stores neither text nor JSON with one. */
function noNul(value) {
  if (typeof value === 'string') return !value.includes('\0');
  if (value === null || typeof value !== 'object') return true;
  const items = Array.isArray(value) ? value : Object.entries(value).flat();
  return items.every(noNul);
}
/** A JSON object up to maxBytes as compact JSON text; over is too_large at the field. */
function jsonObject(obj, name, maxBytes, prefix = '') {
  const v = field(obj, name, (x) => isObject(x) && noNul(x), prefix);
  if (Buffer.byteLength(JSON.stringify(v), 'utf8') > maxBytes) throw new ControlProtocolError('too_large', prefix + name);
  return v;
}
/** C0, DEL, C1 and the two line separators: a reference holds none of them. */
const REFERENCE_REFUSED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const isReference = (v) => typeof v === 'string' && !REFERENCE_REFUSED.test(v) && [...v].length >= 1 && [...v].length <= QUEUE_LIMITS.maxReferenceChars;

/** A query value as a form writes it: + is a space, and the percent escapes are UTF-8; undefined when they are not. */
function queryValue(raw) {
  try {
    return decodeURIComponent(raw.replaceAll('+', ' '));
  } catch {
    return undefined;
  }
}

/**
 * The read of one item: GET /v1/items/<id> (by id) or GET /v1/queues/<queue>/items?reference=<text> (by reference), its
 * path as written and its query (the text after "?", or ""). Gives { id, payload } or { queue, reference, payload },
 * payload true when the query asks for the payload. The query holds only `reference` (the queue path's, required there)
 * and `payload=true`, each at most once; names are taken as written, the reference's value as a form writes it (+ for a
 * space, percent escapes of UTF-8) and in the add's reference format. Throws invalid_message at `path` for a path that is
 * not one of the two (the service answers it as a route it does not have), at `query` for a parameter this read does not
 * take, else at the parameter.
 */
export function parseItemRead(path, query) {
  const byId = F.itemReadPath.exec(typeof path === 'string' ? path : '');
  let queue;
  if (!byId) {
    const m = F.queuePath.exec(typeof path === 'string' ? path : '');
    if (!m || m[2] !== 'items') throw invalid('path');
    queue = m[1];
  }
  const names = byId ? ['payload'] : ['reference', 'payload'];
  const q = {};
  for (const part of String(query ?? '').split('&')) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const name = at < 0 ? part : part.slice(0, at);
    if (!names.includes(name)) throw invalid('query');
    if (at < 0 || Object.hasOwn(q, name)) throw invalid(name);
    q[name] = part.slice(at + 1);
  }
  if (Object.hasOwn(q, 'payload') && q.payload !== 'true') throw invalid('payload');
  const payload = q.payload === 'true';
  if (byId) return { id: byId[1], payload };
  const reference = Object.hasOwn(q, 'reference') ? queryValue(q.reference) : undefined;
  if (!isReference(reference)) throw invalid('reference');
  return { queue, reference, payload };
}

/** The body of POST /v1/queues/<queue>/items: 1 to maxAddItems items, at most maxAddBytes in all. */
export function parseQueueAdd(text) {
  const r = decodeObject(text, QUEUE_LIMITS.maxAddBytes);
  const items = field(r, 'items', (v) => Array.isArray(v) && v.length >= 1 && v.length <= QUEUE_LIMITS.maxAddItems);
  return {
    items: items.map((item, at) => {
      const p = `items.${at}.`;
      if (!isObject(item)) throw invalid(`items.${at}`);
      return defined({
        reference: optional(item, 'reference', isReference, p),
        payload: jsonObject(item, 'payload', QUEUE_LIMITS.maxPayloadBytes, p),
        priority: optional(item, 'priority', integer(0, QUEUE_LIMITS.maxPriority), p),
        deferUntil: optional(item, 'deferUntil', isTime, p),
      });
    }),
  };
}

const isIndex = integer(0, QUEUE_LIMITS.maxAddItems - 1);

/** The 200 answer of an add: the items added, and those skipped because the queue holds their reference already. */
export function parseQueueAddAnswer(text) {
  const a = decodeObject(text);
  const list = (name, read) => field(a, name, (v) => Array.isArray(v) && v.length <= QUEUE_LIMITS.maxAddItems).map((x, at) => {
    if (!isObject(x)) throw invalid(`${name}.${at}`);
    return read(x, `${name}.${at}.`);
  });
  return {
    added: list('added', (x, p) => ({ index: field(x, 'index', isIndex, p), id: field(x, 'id', str(F.queueItemId), p) })),
    skipped: list('skipped', (x, p) => ({ index: field(x, 'index', isIndex, p), reference: field(x, 'reference', isReference, p), id: field(x, 'id', str(F.queueItemId), p) })),
  };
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
  });
}

const LOCK_FIELDS = ['lockToken', 'lockedUntil', 'lockSeconds'];
const isLockSeconds = integer(QUEUE_NEXT.minLockSeconds, QUEUE_NEXT.maxLockSeconds);
/** An item's deferrals: how often it was deferred, 0 or more. */
const isDeferrals = integer(0, CONTROL_LIMITS.maxRunVersion);

function queueItem(item, at) {
  const p = `items.${at}.`;
  if (!isObject(item)) throw invalid(`items.${at}`);
  const id = field(item, 'id', str(F.queueItemId), p);
  const reference = optional(item, 'reference', isReference, p);
  const payload = jsonObject(item, 'payload', QUEUE_LIMITS.maxPayloadBytes, p);
  const attempt = field(item, 'attempt', integer(1, CONTROL_LIMITS.maxRunVersion), p);
  // How often the item was deferred; absent from an RPA Control older than the count.
  const deferrals = optional(item, 'deferrals', isDeferrals, p);
  // A claimed item holds a lock (all three fields); a peeked one holds none.
  const locked = LOCK_FIELDS.some((f) => Object.hasOwn(item, f));
  const lock = locked ? {
    lockToken: field(item, 'lockToken', str(F.lockToken), p),
    lockedUntil: field(item, 'lockedUntil', isTime, p),
    lockSeconds: field(item, 'lockSeconds', isLockSeconds, p),
  } : {};
  return defined({ id, reference, payload, attempt, deferrals, ...lock });
}

/** The 200 answer of a claim: up to maxItems items, none when nothing was ready within waitMs. */
export function parseQueueClaimAnswer(text) {
  const a = decodeObject(text, QUEUE_LIMITS.maxClaimAnswerBytes);
  const items = field(a, 'items', (v) => Array.isArray(v) && v.length <= QUEUE_NEXT.maxItems);
  return { items: items.map(queueItem) };
}

/**
 * The body of POST /v1/items/<id>/complete. outcome done, business (a final failure) or system (tried again unless
 * submitted). error only with a failure; submitted only with system: true when a write may have gone out.
 */
export function parseQueueComplete(text) {
  const r = decodeObject(text);
  const lockToken = field(r, 'lockToken', str(F.lockToken));
  const outcome = field(r, 'outcome', (v) => QUEUE_OUTCOMES.includes(v));
  const result = Object.hasOwn(r, 'result') ? jsonObject(r, 'result', QUEUE_LIMITS.maxResultBytes) : undefined;
  let error;
  if (Object.hasOwn(r, 'error')) {
    if (outcome === 'done') throw invalid('error');
    error = field(r, 'error', (v) => typeof v === 'string' && noNul(v));
    if (error.length > QUEUE_LIMITS.maxErrorChars) throw new ControlProtocolError('too_large', 'error');
  }
  if (Object.hasOwn(r, 'submitted') && outcome !== 'system') throw invalid('submitted');
  return defined({ lockToken, outcome, result, error, submitted: optional(r, 'submitted', isBool) });
}

/** The body of POST /v1/items/<id>/extend: the lock asked for from now (RPA Control grants at most the queue's setting). */
export function parseQueueExtend(text) {
  const r = decodeObject(text);
  return { lockToken: field(r, 'lockToken', str(F.lockToken)), lockSeconds: field(r, 'lockSeconds', isLockSeconds) };
}

/**
 * The body of POST /v1/items/<id>/defer: not before `until` (RPA Control checks it against its clock), or to review
 * when the item was deferred maxDeferrals times already (optional; an RPA Control older than it ignores the field).
 */
export function parseQueueDefer(text) {
  const r = decodeObject(text);
  const lockToken = field(r, 'lockToken', str(F.lockToken));
  const until = field(r, 'until', isTime);
  return defined({ lockToken, until, maxDeferrals: optional(r, 'maxDeferrals', integer(1, QUEUE_LIMITS.maxDeferrals)) });
}

/**
 * The 200 answer of complete, extend and defer: the item's status, whether it is final (the service does nothing more
 * with it by itself: done, failed or review), its attempt, its deferrals (absent from an RPA Control older than the
 * count), its lock while in_progress (the lock
 * fields but the token), its failureKind once failed or in review by a failure, its time while deferred. status and
 * failureKind are open enumerations: a value this version does not know, in the queueEnumValue format, is kept as given
 * (a newer RPA Control applied the write; the client reports what it says), and `final` says what to do with it.
 */
export function parseQueueItemAnswer(text) {
  const a = decodeObject(text);
  const id = field(a, 'id', str(F.queueItemId));
  const status = field(a, 'status', str(F.queueEnumValue));
  return defined({
    id,
    status,
    final: field(a, 'final', isBool),
    attempt: field(a, 'attempt', integer(0, CONTROL_LIMITS.maxRunVersion)),
    deferrals: optional(a, 'deferrals', isDeferrals),
    failureKind: optional(a, 'failureKind', str(F.queueEnumValue)),
    lockedUntil: status === 'in_progress' ? field(a, 'lockedUntil', isTime) : undefined,
    lockSeconds: status === 'in_progress' ? field(a, 'lockSeconds', isLockSeconds) : undefined,
    deferUntil: status === 'deferred' ? field(a, 'deferUntil', isTime) : undefined,
  });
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

const AUDIENCE_HINT = 'give RPA Control a host name with https or wss, such as https://rpa.example.com';
/** A host name: dot-separated labels of letters, digits and inner hyphens. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** A last label a URL parser reads as a number (the host is lower case here; 0X is listed for the rule as written). */
const NUMERIC_LABEL = /^(?:0[xX][0-9A-Fa-f]*|[0-9]+)$/;
const DOTTED_QUAD = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;

/**
 * The audience a machine signs for RPA Control's public URL (from its connection settings, never from an answer):
 * the host as written (lowercased, one trailing dot removed), ":", and the port, always written (443 for https and
 * wss, 80 for http and ws when the URL has none). The scheme is https or wss; http and ws only for localhost and
 * 127.0.0.1. Refused: an IPv6 literal, a user name or password, a backslash, white space or a control character, a
 * URL without "//", a host with anything but letters, digits, hyphens and dots (an international name is given in
 * its punycode form), a host whose last label is a number (decimal, or hex as 0x...) unless it is four decimal
 * numbers, any other scheme. The URL is read as text, not
 * with a URL parser, so every implementation derives the same audience. RPA Control compares it with its configured
 * public host names.
 */
export function audienceOf(url) {
  const refuse = () => new ControlProtocolError('invalid_message', 'audience', AUDIENCE_HINT);
  if (typeof url !== 'string' || /[\u0000-\u0020\u007f\\]/.test(url)) throw refuse();
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(?:[/?#].*)?$/s.exec(url);
  if (!m) throw refuse();
  const scheme = asciiLower(m[1]);
  const authority = /^([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(m[2]);
  if (!authority) throw refuse();
  let host = asciiLower(authority[1]);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!HOST_NAME.test(host)) throw refuse();
  // A URL parser reads a host whose last label is a number (decimal, or hex as 0x...) as an IPv4 address: 0x7f000001
  // connects to 127.0.0.1. The audience is signed, so it must be the host dialled: only a dotted quad may end in one.
  if (NUMERIC_LABEL.test(host.slice(host.lastIndexOf('.') + 1)) && !DOTTED_QUAD.test(host)) throw refuse();
  const local = host === 'localhost' || host === '127.0.0.1';
  if (!(scheme === 'https' || scheme === 'wss' || (local && (scheme === 'http' || scheme === 'ws')))) throw refuse();
  const port = authority[2] === undefined ? (scheme === 'https' || scheme === 'wss' ? 443 : 80) : Number(authority[2]);
  if (authority[2] !== undefined && (!/^[1-9][0-9]*$/.test(authority[2]) || port > 65535)) throw refuse();
  const audience = `${host}:${port}`;
  if (!F.audience.test(audience)) throw refuse();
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

/** Machine, pool and queue names are compared without ASCII case (A to Z only): the key to compare them by. */
export const nameKey = (name) => asciiLower(String(name));

// ---- reconnecting

/** The code of each close code the table knows (the close codes are unique). */
const CODE_OF_CLOSE = Object.freeze(Object.fromEntries(Object.entries(CONTROL_ERRORS)
  .filter(([, e]) => e.close !== null).map(([code, e]) => [e.close, code])));

/**
 * What a machine's RPA Supervisor (`side: "machine"`) or a worker (`side: "worker"`) does when a connection ends or is
 * refused: "retry" (back off, then connect again), "pending" (connect again after pendingRetryMs plus up to
 * retryJitterPercent of it), "parked" (a machine only: connect again after parkedRetryMs plus up to retryJitterPercent
 * of it) or "stop" (a worker only). Fed only with what the peer sent, never with a close the caller sent itself.
 * `code` is the error code (an HTTP refusal's JSON `error`, or a close reason), `status` the HTTP status, `closeCode`
 * the WebSocket close code.
 *
 * The code's row of CONTROL_ERRORS decides; without a usable code, the row of a close code the table knows; without
 * either, the class: the HTTP status, or a close code 4000 to 4999 as the status it ends in. Nothing stops a machine
 * for good: in version 1 RPA Control's answers are authenticated by TLS only, so anything that can answer inside a TLS
 * connection the machine trusts could send them. A machine is parked only by a close on a connection where it had
 * sent its `auth` (`authSent`) whose code decides machine_revoked or machine_released. An HTTP refusal (`status`) never
 * parks a machine, whatever its body: the upgrade carries no credential, so RPA Control cannot know which machine
 * asks, and anything on the path (a TLS-inspecting proxy, a cache) could give every machine behind it that answer.
 * Every such refusal, also a 4xx without a protocol body (a proxy's page), is at most "pending". Any other status (a
 * 1xx other than 101, a 2xx, a 3xx) retries. A worker: an unknown 4xx stops, 429, 5xx, a standard close code and no
 * answer retry. `ready`: the worker had its `ready`, so a run may have started: it stops, unless the code is
 * runner_busy, which the worker passes only when the runner refused run.begin as busy before the worker sent any step
 * (it then closes with 4423 itself and connects again).
 */
export function reconnectAction({ side, code, status, closeCode, ready = false, authSent = false }) {
  if (side !== 'machine' && side !== 'worker') throw invalid('side');
  if (!isBool(ready)) throw invalid('ready');
  if (!isBool(authSent)) throw invalid('authSent');
  if (side === 'worker' && ready) return code === 'runner_busy' ? 'retry' : 'stop';
  const known = typeof code === 'string' && Object.hasOwn(CONTROL_ERRORS, code) ? code
    : Number.isInteger(closeCode) && Object.hasOwn(CODE_OF_CLOSE, closeCode) ? CODE_OF_CLOSE[closeCode]
      : undefined;
  const action = known === undefined ? null : CONTROL_ERRORS[known][side];
  if (action === 'parked') {
    return !Number.isInteger(status) && Number.isInteger(closeCode) && authSent ? 'parked' : 'pending';
  }
  if (action !== null) return action;
  const klass = Number.isInteger(status) ? status
    : Number.isInteger(closeCode) && closeCode >= 4000 && closeCode <= 4999 ? closeCode - 4000
      : undefined;
  if (klass === undefined || klass === 429 || (klass >= 500 && klass <= 599)) return 'retry';
  if (klass >= 400 && klass <= 499) return side === 'machine' ? 'pending' : 'stop';
  return 'retry';
}

/** `ms` lengthened by a random 0 to retryJitterPercent of it: from ms up to (not including) 1.5 times ms. */
const jittered = (ms, random) => ms + Math.floor(random * Math.floor((ms * CONTROL_LIMITS.retryJitterPercent) / 100));

/**
 * How long to wait before the next attempt, from one random number per wait (0 <= random < 1). "retry": full jitter,
 * `random` times min(backoffMaxMs, backoffInitialMs * 2^attempt), attempt counting from 0 (it starts again only after
 * the leg stayed authenticated for stableAfterMs); "pending": pendingRetryMs plus `random` times half of it (60 s to
 * just under 90 s), so a fleet refused together does not dial again in the same second every minute; "parked":
 * parkedRetryMs plus `random` times half of it (60 to just under 90 minutes). A Retry-After the answer carried (any
 * refusal), read as at most maxRetryAfterSeconds, decides when it is longer than that wait: the wait is then a random
 * time from it up to (not including) 1.5 times it, with the same random number. A Retry-After that is not a positive
 * whole number of seconds is ignored. Whole milliseconds, rounded down; never 1.5 times maxRetryAfterSeconds or more
 * (just under 90 minutes), so no answer keeps a machine away longer and every runtime's timer takes it.
 */
export function reconnectDelayMs({ action, attempt = 0, retryAfterSeconds, random }) {
  if (action !== 'retry' && action !== 'pending' && action !== 'parked') throw invalid('action');
  if (!Number.isInteger(attempt) || attempt < 0) throw invalid('attempt');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw invalid('random');
  const base = action === 'parked' ? jittered(CONTROL_LIMITS.parkedRetryMs, random)
    : action === 'pending' ? jittered(CONTROL_LIMITS.pendingRetryMs, random)
      : Math.floor(random * Math.min(CONTROL_LIMITS.backoffMaxMs, CONTROL_LIMITS.backoffInitialMs * 2 ** Math.min(attempt, 30)));
  const asked = Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(retryAfterSeconds, CONTROL_LIMITS.maxRetryAfterSeconds) * 1000 : 0;
  return asked > base ? jittered(asked, random) : base;
}

/**
 * The Retry-After of an answer, from the values of all its Retry-After headers in order: whole seconds (only the digits
 * 0 to 9, spaces and tabs around them allowed), a value above maxRetryAfterSeconds read as maxRetryAfterSeconds; null
 * when there is none, when it has any other form (an HTTP date, a fraction, a list), or when the answer has two or more
 * Retry-After headers (something on the path added one, so neither can be trusted to be RPA Control's).
 */
export function retryAfterSeconds(values) {
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) throw invalid('values');
  if (values.length !== 1) return null;
  const digits = values[0].replace(/^[ \t]+|[ \t]+$/g, '');
  if (!/^[0-9]+$/.test(digits)) return null;
  const significant = digits.replace(/^0+(?=.)/, '');
  return significant.length > 4 ? CONTROL_LIMITS.maxRetryAfterSeconds : Math.min(Number(significant), CONTROL_LIMITS.maxRetryAfterSeconds);
}

/**
 * A one-shot request (a machine's data channel open after `open` or `resume`, an enrollment) that RPA Control answered
 * with HTTP `status`, `elapsedMs` after the request's first try on the client's monotonic clock, with `limitMs` for all
 * its tries (openTimeoutMs for a data channel, connectTimeoutMs for an enrollment): how long to wait before sending it
 * again on a new connection, or null to stop. Only 503 `not_leader` is tried again (the connection reached the replica
 * that does not lead, and a new one may reach the leader; nothing was spent or kept), after notLeaderRetryMs plus up
 * to retryJitterPercent of it, while the next try starts before limitMs; Retry-After is not waited for. `code`: the
 * error code of the answer's body, or null when it has none; undefined when the client could not read the body (a
 * WebSocket upgrade where the platform gives the status only), which then goes by the status alone (503 is
 * `not_leader`'s alone in this protocol). Any other answer stops.
 */
export function notLeaderAgainMs({ status, code, elapsedMs, limitMs, random }) {
  if (!Number.isInteger(status) || status < 100 || status > 599) throw invalid('status');
  if (code !== undefined && code !== null && typeof code !== 'string') throw invalid('code');
  if (!Number.isInteger(elapsedMs) || elapsedMs < 0) throw invalid('elapsedMs');
  if (!Number.isInteger(limitMs) || limitMs <= 0) throw invalid('limitMs');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw invalid('random');
  if (status !== 503 || (code !== undefined && code !== 'not_leader')) return null;
  const wait = jittered(CONTROL_LIMITS.notLeaderRetryMs, random);
  return elapsedMs + wait < limitMs ? wait : null;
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

/**
 * The query of a worker's /v1/connect, without "?": exactly one of machine and pool, and waitMs if given. `resume`
 * is refused here: a worker builds a resume itself, for a resumable channel (as the engine's control-client.ts does).
 */
export function connectQuery({ machine, pool, resume, waitMs }) {
  if (resume !== undefined) throw invalid('resume');
  const target = defined({ machine, pool });
  const kinds = Object.keys(target);
  if (kinds.length !== 1) throw invalid('target');
  const [kind] = kinds;
  if (!F.name.test(target[kind])) throw invalid(kind);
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

/** The path of a queue's claim (action next, the default) or of adding to it (action items). */
export function queuePath(queue, action = 'next') {
  if (!F.name.test(queue)) throw invalid('queue');
  if (action !== 'next' && action !== 'items') throw invalid('action');
  return `${CONTROL_PATHS.queues}${queue}/${action}`;
}

/** The path of what a claimer does with an item: complete, extend or defer. */
export function itemPath(id, action) {
  if (typeof id !== 'string' || !F.queueItemId.test(id)) throw invalid('item');
  if (!['complete', 'extend', 'defer'].includes(action)) throw invalid('action');
  return `${CONTROL_PATHS.items}${id}/${action}`;
}
