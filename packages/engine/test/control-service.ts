// RPA Control's side of the worker leg, as the engine's tests need it: reading a worker's /v1/connect (the fake RPA
// Control, fake-control.ts, and the contract test that reads back what controlConnectRequest builds), the bodies of a
// refusal and of `ready` that a fake service sends, the hash a secret is stored by, and how names are compared. The
// engine itself is a worker and runs none of this. RPA Control's own copy is images/control/protocol/messages.mjs
// (parseClientKey, parseConnectRequest, errorAnswer, message.ready, secretHash, nameKey); control-protocol.test.ts runs
// the connect request and secret fixtures against this one too, so the fake reads a request as the service does.
import { createHash } from 'node:crypto';
import {
  CONTROL_FORMATS, CONTROL_LIMITS, ControlProtocolError, matchesControlFormat, parseControlErrorAnswer, parseControlSecret,
  parseControlWorkerMessage, parseRunMetadata, type ControlConnectTarget, type ControlRunMetadata,
} from '../src/desktop/control-protocol.js';

/** A parsed /v1/connect. clientKey is there but not enumerable: it stays out of JSON and logs. */
export interface ControlConnectRequest { target: ControlConnectTarget | { resume: string }; waitMs: number; readonly clientKey: string; policyHash?: string; run: ControlRunMetadata }

const BEARER = new RegExp(CONTROL_FORMATS.bearer);

const invalid = (field: string) => new ControlProtocolError('invalid_message', field);

/** Drops the fields that are undefined, so an absent optional field is absent in the result. */
const defined = <T extends object>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** Whether a value is a client key: its prefix, then 32 random bytes in base64url (parseControlSecret's check). */
function isClientKey(value: string): boolean {
  try {
    parseControlSecret('clientKey', value);
    return true;
  } catch (e) {
    if (!(e instanceof ControlProtocolError)) throw e;
    return false;
  }
}

type Headers = Record<string, string | string[] | undefined>;
/**
 * A header's value by its lowercase name; names are compared in ASCII without case. A header given more than once
 * (two names, or a list) is refused: unauthorized for Authorization, invalid_message at the header otherwise.
 */
function header(headers: Headers | undefined, lower: string): string | undefined {
  let found: string | undefined;
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (asciiLower(k) !== lower || v === undefined) continue;
    if (found !== undefined || typeof v !== 'string') throw lower === 'authorization' ? new ControlProtocolError('unauthorized', lower) : invalid(lower);
    found = v;
  }
  return found;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function runHeader(value: string | undefined): ControlRunMetadata {
  if (value === undefined) throw invalid('x-rpa-run');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  if (!matchesControlFormat('base64url', value) || value.length % 4 === 1) throw invalid('x-rpa-run');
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

/** The client key of a request (`Bearer`, case-sensitive), or throws unauthorized. Looked up before anything else. */
export function parseClientKey(headers: Headers): string {
  const bearer = BEARER.exec(header(headers, 'authorization') ?? '');
  if (!bearer || !isClientKey(bearer[1])) throw new ControlProtocolError('unauthorized', 'authorization');
  return bearer[1];
}

const TARGETS = ['machine', 'pool', 'resume'] as const;
const QUERY_NAMES: readonly string[] = [...TARGETS, 'waitMs'];

/** A secret in a parsed result: readable by name, but not enumerable, so it stays out of JSON, logs and copies. */
function withSecret<T extends object>(obj: T, name: string, value: string): T {
  return Object.defineProperty(obj, name, { value, enumerable: false });
}

/**
 * A worker's /v1/connect: the query without "?" (values taken as written, never percent-decoded; a parameter this
 * version does not know is ignored, with or without "=") and the headers. Checked in this order: Authorization
 * (unauthorized), the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run. `resume` is parsed; a service without
 * the resumable data channel refuses it with 400 invalid_message.
 */
export function parseConnectRequest(query: string, headers: Headers): ControlConnectRequest {
  const clientKey = parseClientKey(headers);
  const q: Record<string, string> = {};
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
  if (!matchesControlFormat(kind === 'resume' ? 'channel' : 'name', q[kind])) throw invalid(kind);
  let waitMs: number = CONTROL_LIMITS.defaultWaitMs;
  if (Object.hasOwn(q, 'waitMs')) {
    if (!matchesControlFormat('waitMs', q.waitMs) || Number(q.waitMs) > CONTROL_LIMITS.maxWaitMs) throw invalid('waitMs');
    waitMs = Number(q.waitMs);
  }
  const policyHash = header(headers, 'x-rpa-policy-hash');
  if (policyHash !== undefined && !matchesControlFormat('hex64', policyHash)) throw invalid('x-rpa-policy-hash');
  const run = runHeader(header(headers, 'x-rpa-run'));
  const result = defined({ target: { [kind]: q[kind] } as ControlConnectRequest['target'], waitMs, policyHash, run });
  return withSecret(result, 'clientKey', clientKey) as ControlConnectRequest;
}

/** How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex. */
export function controlSecretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** The JSON body of a refusal (the fake service in tests; RPA Control makes its own). Name only what the caller knows. */
export function controlErrorAnswer(code: string, message: string): string {
  const text = JSON.stringify({ error: code, message });
  parseControlErrorAnswer(text);
  return text;
}

/** The ready message (the fake service in tests). */
export function controlReadyMessage(o: { machine: string; channel: string; features?: string[] }): string {
  const text = JSON.stringify(defined({ type: 'ready', ...o }));
  parseControlWorkerMessage(text);
  return text;
}

/** Machine, pool and queue names are compared without ASCII case (A to Z only): the key to compare them by. */
export const controlNameKey = (name: string): string => asciiLower(name);
