// The messages of rpa-control/1: one parser for each thing a peer receives, and builders for what it sends. A parser
// returns the message with only the fields this version knows (fields it does not know are ignored) or throws a
// ControlProtocolError naming the code and the first field that is wrong, in the order the protocol document lists
// the fields. The engine and the RPA Supervisor implement the same rules; protocol/fixtures holds the cases all three
// must answer the same way. Zero dependencies.

import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { ControlProtocolError } from './errors.mjs';
import { CONTROL_LIMITS, CONTROL_PATHS, CONTROL_PROTOCOL, CONTROL_SECRET_PREFIXES } from './limits.mjs';

// ---- formats

const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[0-9a-f]{32}$/;
/** A machine id: opaque, given by RPA Control at enrollment. */
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A machine or pool name. Compared without case by the service; sent as written. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/** An n8n workflow or execution id. */
const N8N_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const WAIT_MS = /^(?:0|[1-9][0-9]{0,6})$/;
const BEARER = /^Bearer (rpa_ck_[A-Za-z0-9_-]{43})$/;
const SIGNATURE_AUTH = /^RPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})$/;
const DATA_PATH = /^\/v1\/data\/([0-9a-f]{32})$/;
const CONTROL_CHAR = /\p{Cc}/u;

export const MODES = Object.freeze(['unattended', 'autoSignIn', 'signedIn']);
export const SESSIONS = Object.freeze(['active', 'disconnected', 'signedOut', 'other']);
export const RUN_MODES = Object.freeze(['run', 'repair', 'proof', 'import', 'try']);
export const ENROLL_STATUSES = Object.freeze(['active', 'pending']);

/** An uncompressed P-256 public key in SubjectPublicKeyInfo DER: these 27 bytes, then x and y (32 bytes each). */
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');
const SECRET_BYTES = 32;
const SIGNATURE_BYTES = 64;
const PUBLIC_KEY_BYTES = 91;

const invalid = (field) => new ControlProtocolError('invalid_message', field);

/** Base64url without padding, exactly `bytes` long when decoded, in its one canonical spelling; else undefined. */
function base64url(text, bytes) {
  if (typeof text !== 'string' || text.length !== Math.ceil((bytes * 4) / 3) || !/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const raw = Buffer.from(text, 'base64url');
  return raw.length === bytes && raw.toString('base64url') === text ? raw : undefined;
}

/** A secret of one kind: its prefix, then 32 bytes in canonical base64url. */
const isSecretOf = (kind) => (v) => typeof v === 'string' && v.startsWith(CONTROL_SECRET_PREFIXES[kind])
  && base64url(v.slice(CONTROL_SECRET_PREFIXES[kind].length), SECRET_BYTES) !== undefined;
const isSignature = (v) => base64url(v, SIGNATURE_BYTES) !== undefined;

/** The key object of a protocol public key (uncompressed P-256 SPKI, on the curve), or undefined. */
function publicKeyOf(text) {
  const raw = base64url(text, PUBLIC_KEY_BYTES);
  if (!raw || !raw.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) return undefined;
  try {
    // OpenSSL refuses a point that is not on the curve and coordinates that are not below p.
    return createPublicKey({ key: raw, format: 'der', type: 'spki' });
  } catch {
    return undefined;
  }
}
const isPublicKey = (v) => publicKeyOf(v) !== undefined;

// ---- JSON

/** The JSON object of a control message, or throws too_large or invalid_message at "$". */
function decodeObject(text) {
  if (typeof text !== 'string') throw invalid('$');
  if (Buffer.byteLength(text, 'utf8') > CONTROL_LIMITS.maxControlMessageBytes) throw new ControlProtocolError('too_large', '$');
  if (!text.isWellFormed()) throw invalid('$');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('$');
  }
  if (!isObject(value)) throw invalid('$');
  if (!sound(value, 1)) throw invalid('$');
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

/** A field of a decoded object: required (missing or wrong throws invalid_message at `field`). */
function field(obj, name, ok) {
  if (!Object.hasOwn(obj, name) || !ok(obj[name])) throw invalid(name);
  return obj[name];
}
/** An optional field: absent gives undefined; present must pass (null does not). */
function optional(obj, name, ok) {
  return Object.hasOwn(obj, name) ? field(obj, name, ok) : undefined;
}
const str = (re) => (v) => typeof v === 'string' && re.test(v);
const oneOf = (list) => (v) => typeof v === 'string' && list.includes(v);
const isBool = (v) => typeof v === 'boolean';
const exactly = (want) => (v) => v === want;
const botName = (v) => typeof v === 'string' && v.length >= 1 && v.length <= CONTROL_LIMITS.maxBotNameChars && !CONTROL_CHAR.test(v);
const runVersion = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2_147_483_647;
const errorMessage = (v) => typeof v === 'string' && v.length <= CONTROL_LIMITS.maxErrorMessageChars;

/** Copies the fields whose value is not undefined, so an absent optional field is absent in the result. */
const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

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

/** What the service receives on the machine leg: auth, then heartbeats. */
export function parseMachineMessage(text) {
  const m = decodeObject(text);
  const type = typeOf(m, ['auth', 'heartbeat']);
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

/** The run metadata a worker sends (the JSON inside X-RPA-Run). */
export function parseRunMetadata(text) {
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

/** A header's value by its lowercase name, from an object with header names in any case; undefined when absent. */
function header(headers, lower) {
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === lower) return typeof v === 'string' ? v : undefined;
  return undefined;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function runHeader(value) {
  if (value === undefined) throw invalid('x-rpa-run');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw invalid('x-rpa-run');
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

const TARGETS = ['machine', 'pool', 'resume'];
const QUERY_NAMES = [...TARGETS, 'waitMs'];

/**
 * The worker's upgrade request to /v1/connect: `query` without "?", `headers` with names in any case. Values in the
 * query are taken as written, never percent-decoded: none of them holds a character that would need it. Checked in
 * this order: Authorization (unauthorized), the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run.
 */
export function parseConnectRequest(query, headers) {
  const bearer = BEARER.exec(header(headers, 'authorization') ?? '');
  if (!bearer || !isSecretOf('clientKey')(bearer[1])) throw new ControlProtocolError('unauthorized', 'authorization');
  const q = {};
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
  let waitMs = CONTROL_LIMITS.defaultWaitMs;
  if (Object.hasOwn(q, 'waitMs')) {
    if (!WAIT_MS.test(q.waitMs) || Number(q.waitMs) > CONTROL_LIMITS.maxWaitMs) throw invalid('waitMs');
    waitMs = Number(q.waitMs);
  }
  const policyHash = header(headers, 'x-rpa-policy-hash');
  if (policyHash !== undefined && !HEX64.test(policyHash)) throw invalid('x-rpa-policy-hash');
  const run = runHeader(header(headers, 'x-rpa-run'));
  return defined({ target: { [kind]: q[kind] }, waitMs, clientKey: bearer[1], policyHash, run });
}

/** The headers of the 101 a worker gets: the machine's name and the channel id. */
export function parseConnectAnswer(headers) {
  const machine = header(headers, 'x-rpa-machine');
  if (machine === undefined || !NAME.test(machine)) throw invalid('x-rpa-machine');
  const channel = header(headers, 'x-rpa-channel');
  if (channel === undefined || !CHANNEL.test(channel)) throw invalid('x-rpa-channel');
  return { machine, channel };
}

/** A machine's upgrade request for a data channel: the request path (with any query) and the headers. */
export function parseDataRequest(path, headers) {
  const auth = SIGNATURE_AUTH.exec(header(headers, 'authorization') ?? '');
  if (!auth || !isSignature(auth[2])) throw new ControlProtocolError('unauthorized', 'authorization');
  const m = DATA_PATH.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('channel');
  return { channel: m[1], machine: auth[1], signature: auth[2] };
}

// ---- enrollment and errors

export function parseEnrollRequest(text) {
  const r = decodeObject(text);
  return defined({
    token: field(r, 'token', isSecretOf('enrollmentToken')),
    name: field(r, 'name', str(NAME)),
    publicKey: field(r, 'publicKey', isPublicKey),
    proof: field(r, 'proof', isSignature),
    currentKeyProof: optional(r, 'currentKeyProof', isSignature),
  });
}

export function parseEnrollAnswer(text) {
  const a = decodeObject(text);
  return {
    machine: field(a, 'machine', str(MACHINE_ID)),
    name: field(a, 'name', str(NAME)),
    pool: field(a, 'pool', str(NAME)),
    status: field(a, 'status', oneOf(ENROLL_STATUSES)),
  };
}

/** The JSON body of every refusal over HTTP. A code this version does not know is kept as it is. */
export function parseErrorAnswer(text) {
  const a = decodeObject(text);
  return { error: field(a, 'error', str(ERROR_CODE)), message: field(a, 'message', errorMessage) };
}

// ---- signatures

/** The fields of each signed text, in order, and how each is checked. */
const PURPOSES = {
  machine: [['machine', str(MACHINE_ID)], ['nonce', str(HEX64)]],
  data: [['machine', str(MACHINE_ID)], ['channel', str(CHANNEL)], ['nonce', str(HEX64)]],
  enroll: [['name', str(NAME)], ['publicKey', isPublicKey], ['tokenHash', str(HEX64)]],
  'enroll-current-key': [['name', str(NAME)], ['publicKey', isPublicKey], ['tokenHash', str(HEX64)]],
};

/**
 * The exact text a machine signs: lines joined by "\n" (no line break at the end): the protocol, the purpose, then the
 * purpose's fields. No field can hold a line break, so no text of one purpose or field list reads as another.
 */
export function signedText(purpose, fields) {
  if (!Object.hasOwn(PURPOSES, purpose)) throw invalid('purpose');
  const values = PURPOSES[purpose].map(([name, ok]) => field(fields ?? {}, name, ok));
  return [CONTROL_PROTOCOL, purpose, ...values].join('\n');
}

/** Whether `signature` (base64url r and s) is the key's ECDSA P-256 SHA-256 signature of the text's UTF-8 bytes. */
export function verifySignature(publicKey, text, signature) {
  const key = publicKeyOf(publicKey);
  const sig = base64url(signature, SIGNATURE_BYTES);
  if (!key || !sig || typeof text !== 'string') return false;
  return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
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
export const newSecret = (kind) => parseSecret(kind, `${CONTROL_SECRET_PREFIXES[kind]}${randomBytes(SECRET_BYTES).toString('base64url')}`);
export const newNonce = () => randomBytes(32).toString('hex');
export const newChannelId = () => randomBytes(16).toString('hex');

// ---- builders: each makes the text and reads it back with its parser, so nothing invalid leaves

const checked = (parse, obj) => {
  const text = JSON.stringify(obj);
  parse(text);
  return text;
};

/** Machine-leg messages as JSON text. */
export const message = Object.freeze({
  challenge: (nonce) => checked(parseServiceMessage, { type: 'challenge', protocol: CONTROL_PROTOCOL, nonce }),
  welcome: ({ machine, name, pool }) => checked(parseServiceMessage, { type: 'welcome', machine, name, pool }),
  open: (channel, nonce) => checked(parseServiceMessage, { type: 'open', channel, nonce }),
  resume: (channel, nonce) => checked(parseServiceMessage, { type: 'resume', channel, nonce }),
  revoked: () => checked(parseServiceMessage, { type: 'revoked' }),
  auth: (machine, signature) => checked(parseMachineMessage, { type: 'auth', machine, signature }),
  heartbeat: ({ version, mode, session, busy, channel, policyHash }) => checked(parseMachineMessage, defined({
    type: 'heartbeat', version, protocol: CONTROL_PROTOCOL, mode, session, busy, channel, policyHash,
  })),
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
  if (!(kind === 'resume' ? CHANNEL : NAME).test(target[kind])) throw invalid(kind);
  if (waitMs !== undefined && !(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= CONTROL_LIMITS.maxWaitMs)) throw invalid('waitMs');
  return `${kind}=${target[kind]}${waitMs === undefined ? '' : `&waitMs=${waitMs}`}`;
}

/** The body of a refusal. */
export function errorAnswer(code, text) {
  return checked(parseErrorAnswer, { error: code, message: text });
}

/** The Authorization value of a machine's data channel request. */
export function dataAuthorization(machine, signature) {
  if (!MACHINE_ID.test(machine)) throw invalid('machine');
  if (!isSignature(signature)) throw invalid('signature');
  return `RPA-Signature ${machine} ${signature}`;
}

/** The path of a data channel. */
export function dataPath(channel) {
  if (!CHANNEL.test(channel)) throw invalid('channel');
  return `${CONTROL_PATHS.data}${channel}`;
}
