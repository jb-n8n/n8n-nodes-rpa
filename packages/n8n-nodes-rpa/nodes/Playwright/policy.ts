import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { AiPolicy, BrowserEndpoint, TrustedKeys } from 'n8n-rpa-engine';
import { ConfigError } from './config.js';
import { loadControlProtocol, type ControlProtocol } from './control.js';
import { loadEngine, type Engine } from './engine.js';

/**
 * The instance policy: a JSON file the operator of an n8n instance controls, outside the reach of workflow editors, that
 * says which approval keys are trusted and which services a bot may use. It only tightens what the node does.
 *
 * Where it comes from: `RPA_POLICY_FILE` (an absolute path) or `RPA_POLICY` (the JSON itself), never both. Neither set
 * is the state `unset`; set to anything that is not a valid policy is `invalid`, and nothing runs on it.
 *
 * How it is read: every time an RPA node runs (once per node execution, before its first item), the file is opened
 * again and its bytes are read. A change takes effect on the next node run without a restart; a node run already going
 * keeps the policy it started with. No modification time is trusted: an edit that keeps the time and size is still seen.
 * Symbolic links are followed (Kubernetes mounts a ConfigMap or Secret through them); the file must be a regular file
 * of at most MAX_POLICY_BYTES. Who may write the file and the directories on its path is the operator's job.
 *
 * The bytes must be strict JSON (RFC 8259) in UTF-8: no byte order mark, no duplicate key in any object, nothing after
 * the top-level object but whitespace. A key this version does not know is refused, so a policy written for a newer
 * version never runs looser here.
 *
 * The policy hash is the SHA-256 (64 lowercase hex digits) of exactly those bytes: the file as stored, or the UTF-8 bytes
 * of `RPA_POLICY`. Two workers with the same bytes report the same hash; any changed byte, whitespace included, changes it.
 *
 * Nothing here logs. A reason names the source (the variable, the file's path), a position, a key's name or a field's
 * path, never a value from the policy.
 */
export const POLICY_FILE_ENV = 'RPA_POLICY_FILE';
export const POLICY_ENV = 'RPA_POLICY';
/** The error code of a policy that is set but cannot be used. */
export const POLICY_INVALID = 'policy_invalid';
/**
 * The switch's field on RPA Site Login and RPA Secret Variables: "Require Instance Policy". Stored in credentials: never
 * rename it. Here, not in policy-gate.ts: the credential tests read it, and the setup command loads them from the
 * installed node outside n8n, where n8n-workflow (which policy-gate.ts needs) does not resolve.
 */
export const REQUIRE_POLICY_FIELD = 'requireInstancePolicy';
/** The only policy format version. */
export const POLICY_VERSION = 1;
/** The largest policy, in bytes: room for 1,024 trusted keys written as PEM. */
export const MAX_POLICY_BYTES = 262_144;
/** At most this many entries in services.browser, services.control and services.queue. */
export const MAX_SERVICES = 64;
/** At most this many certificate fingerprints per service. */
export const MAX_SERVICE_FINGERPRINTS = 16;
/** The longest service address. */
export const MAX_SERVICE_URL = 2048;
/** JSON nested deeper than this is refused before it is walked. */
export const MAX_POLICY_DEPTH = 16;
const SERVICE_SCHEMES = ['ws:', 'wss:', 'http:', 'https:'];
/** audit.required: which actions refuse unless their audit event was accepted by the receiver. */
export const AUDIT_REQUIRED = ['approvals', 'runs', 'all'] as const;
export type AuditRequired = (typeof AUDIT_REQUIRED)[number];
/** The shortest HMAC key audit.hmacKeyFile may hold, in characters (as RPA Control requires for its own deliveries). */
export const MIN_AUDIT_KEY_CHARS = 32;
/** The largest HMAC key file, in bytes. */
export const MAX_AUDIT_KEY_BYTES = 4096;

/**
 * Where the node sends its audit events (audit/event.ts, audit/direct.ts), by one of two routes, and what refuses unless
 * its event was accepted:
 * - to a receiver (hmacKeyFile): its https:// address, and the file that holds the key of their X-RPA-Signature;
 * - through RPA Control (clientKeyFile): its https:// address alone, and the file that holds an audit key
 *   (rpa_ck_…@host[:port], made with control key create --audit), which goes to that address only. RPA Control stores the
 *   events and delivers them with its own. RPA Queue takes them the same way (one code base): a browser-only install has
 *   no RPA Control. With services.control or services.queue set, the address must be one of those the lists that are
 *   set name (with neither set, any address).
 * The key itself is not here: readInstancePolicy reads the file on every node run and keeps the key where no JSON or
 * message shows it (auditKeyOf).
 */
export interface AuditPolicy {
  /** The address: https:// with a host, maybe a port and (to a receiver) a path; no user name, password, query or fragment. */
  url: string;
  /** host[:port] of the address: the only part of it a message shows. */
  host: string;
  /** receiver: straight to the receiver, signed; control: posted to RPA Control (/v1/audit) with an audit key. */
  via: 'receiver' | 'control';
  /** The absolute path of the file that holds the HMAC key (via receiver). */
  hmacKeyFile?: string;
  /** The absolute path of the file that holds the audit key (via control). */
  clientKeyFile?: string;
  /** Via control: the certificate fingerprints services.control (or services.queue) lists for that address; one must be in its chain. */
  pins?: readonly string[];
  /** What refuses unless its event was accepted within 5 s. Absent: nothing; an event that is not delivered is counted. */
  required?: AuditRequired;
}

/** A service the node may connect to: its address as scheme://host[:port], and the certificates it must pin. */
export interface AllowedService {
  /** `scheme://host[:port]` as the URL parser writes it (host in lowercase, a default port left out). */
  origin: string;
  /** SHA-256 certificate fingerprints, 64 lowercase hex digits each; empty when any certificate (or none) may be pinned. */
  fingerprints: readonly string[];
}

/** A valid policy, read. An absent rule is the node's own behaviour. */
export interface InstancePolicy {
  version: typeof POLICY_VERSION;
  /** signing.trustedKeys as fingerprints (keyFingerprintOf, 64 lowercase hex). Empty only when the key is left out: every key of the verify credential. */
  trustedKeys: readonly string[];
  /**
   * signing.required: true makes Run Steps run only approved steps, whatever its Require Signed Steps and Allow Unsigned
   * Writes say (checkSigningRequired). Default false.
   */
  signingRequired: boolean;
  /** services.browser, services.control and services.queue; an absent list allows any address, an empty one none. */
  services: { browser?: readonly AllowedService[]; control?: readonly AllowedService[]; queue?: readonly AllowedService[] };
  /** desktop.direct: false turns direct desktop runners (RPA Desktop Runner) off. Default true. */
  desktopDirect: boolean;
  /**
   * desktop.evidence: "off" keeps failure evidence (the masked picture and the control list) off every failed desktop
   * item. Absent when the key is left out, which is "on".
   */
  desktopEvidence?: 'on' | 'off';
  /** The last day (YYYY-MM-DD, UTC) HMAC (pw-steps/2) approvals run, at most the engine's ACCEPT_HMAC_UNTIL. Absent: that day. */
  acceptHmacUntil?: string;
  /** How many days an approval Sign Steps makes lasts, 1 to the engine's MAX_APPROVAL_DAYS. Absent: MAX_APPROVAL_DAYS. */
  maxApprovalDays?: number;
  /** Audit events: where they go and what requires them. Absent: the node sends none. */
  audit?: AuditPolicy;
  /**
   * What the node may send to a chat model, for every bot on this instance: "off" (no AI repair), "text" (AI repair from
   * the text view, never a picture) or "on". Absent: "on". The run takes the strictest of this, the node and the approval
   * (the engine's effectiveAi).
   */
  ai?: AiPolicy;
}

export type PolicySource = { kind: 'file'; path: string } | { kind: 'inline' };
/**
 * The three states the node tells apart:
 * - unset: neither variable is set; later rules decide what that allows (a secret may require a policy);
 * - valid: the policy and the hash of its bytes;
 * - invalid: set but not usable. `reason` is a sentence an operator can act on; `hash` is there when bytes were read.
 */
export type PolicyState =
  | { state: 'unset' }
  | { state: 'valid'; policy: InstancePolicy; hash: string; source: PolicySource }
  | { state: 'invalid'; reason: string; source: PolicySource; hash?: string };

/** A policy that is set but not valid, or a policy that is needed and missing. Nothing may run on it. */
export class PolicyInvalidError extends ConfigError {
  readonly code = POLICY_INVALID;
  readonly reason: string;
  constructor(reason: string) {
    super(`${POLICY_INVALID}: ${reason}`);
    this.name = 'PolicyInvalidError';
    this.reason = reason;
  }
}

/** A refusal by a valid policy. The message starts with "instance policy: " and names the rule. */
export class InstancePolicyError extends ConfigError {
  constructor(rule: string) {
    super(`instance policy: ${rule}`);
    this.name = 'InstancePolicyError';
  }
}

/** The signing core's functions the reader uses for a trusted key written as a public key, and its limits. */
export type PolicyEngine = Pick<Engine, 'keyFingerprintOf' | 'KeyInputError' | 'MAX_TRUSTED_KEYS' | 'ACCEPT_HMAC_UNTIL' | 'MAX_APPROVAL_DAYS' | 'AI_POLICY_VALUES'>;
export interface ReadPolicyOptions {
  /** The environment to read the two variables from. Default: process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Default: the engine the node loads. */
  engine?: PolicyEngine;
  /** RPA Control's protocol module, for an audit key (audit.clientKeyFile). Default: the one the node loads. */
  control?: () => Promise<Pick<ControlProtocol, 'audienceOf' | 'parseSecret'>>;
}

const where = (source: PolicySource): string => (source.kind === 'file' ? `in ${source.path} (${POLICY_FILE_ENV})` : `in ${POLICY_ENV}`);
const invalidState = (source: PolicySource, problem: string, hash?: string): PolicyState => ({
  state: 'invalid', source, reason: `The instance policy ${where(source)} is not valid: ${problem}. Nothing runs until it is fixed.`, ...(hash ? { hash } : {}),
});
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The last bytes parsed and their result, so a node run with an unchanged policy does no parsing or key arithmetic. */
let memo: { hash: string; result: Parsed } | undefined;

/** The audit key of each valid state that has one: outside the state, so no JSON, item or message of it shows the key. */
const AUDIT_KEYS = new WeakMap<PolicyState, string>();
/**
 * The key read for this state, or undefined (no policy, or no audit in it): the HMAC key of audit.hmacKeyFile, or the
 * audit key of audit.clientKeyFile without the address after its @.
 */
export const auditKeyOf = (state: PolicyState): string | undefined => AUDIT_KEYS.get(state);

/**
 * Reads the instance policy as it is now. Never throws and never logs: every failure is the state `invalid`.
 */
export async function readInstancePolicy(opts: ReadPolicyOptions = {}): Promise<PolicyState> {
  const env = opts.env ?? process.env;
  const file = env[POLICY_FILE_ENV];
  const inline = env[POLICY_ENV];
  if (file === undefined && inline === undefined) return { state: 'unset' };
  const source: PolicySource = file !== undefined ? { kind: 'file', path: file } : { kind: 'inline' };
  if (file !== undefined && inline !== undefined) return invalidState(source, `both ${POLICY_FILE_ENV} and ${POLICY_ENV} are set: set only one`);
  try {
    let bytes: Uint8Array;
    if (file !== undefined) {
      if (file === '') return invalidState(source, `${POLICY_FILE_ENV} is set but empty: set it to the policy file's absolute path, or remove it`);
      if (!isAbsolute(file)) return invalidState(source, `${POLICY_FILE_ENV} must be an absolute path`);
      const read = await readPolicyFile(file);
      if (typeof read === 'string') return invalidState(source, read);
      bytes = read;
    } else {
      bytes = Buffer.from(inline ?? '', 'utf8');
      if (bytes.length > MAX_POLICY_BYTES) return invalidState(source, tooLarge());
    }
    const hash = sha256(bytes);
    const result = memo?.hash === hash ? memo.result : await parseInstancePolicy(bytes, opts.engine ?? (await loadEngine()));
    memo = { hash, result };
    if (!result.ok) return invalidState(source, result.problem, hash);
    const state: PolicyState = { state: 'valid', policy: result.policy, hash, source };
    if (result.policy.audit) {
      // Read again on every node run, like the policy: a key that was replaced counts from the next run.
      const key = await readAuditSecret(result.policy.audit, opts.control);
      if (typeof key !== 'string') return invalidState(source, key.problem, hash);
      AUDIT_KEYS.set(state, key);
    }
    return state;
  } catch {
    // Only a fault of this code or of the engine's loading lands here: still no policy to run on.
    return invalidState(source, 'it could not be read');
  }
}

const tooLarge = (max = MAX_POLICY_BYTES) => `it is larger than ${max.toLocaleString('en-US')} bytes`;

/**
 * The HMAC key in audit.hmacKeyFile: its UTF-8 text without white space at either end, one line of at least
 * MIN_AUDIT_KEY_CHARS characters (as RPA Control reads its own). The problem names the key and never holds the text.
 */
export async function readAuditKey(path: string): Promise<string | { problem: string }> {
  const field = 'audit.hmacKeyFile';
  const read = await readPolicyFile(path, MAX_AUDIT_KEY_BYTES);
  if (typeof read === 'string') return { problem: `${field}: ${read}` };
  let text: string;
  try {
    text = UTF8.decode(read).trim();
  } catch {
    return { problem: `${field} must hold one line of UTF-8 text` };
  }
  if (text === '') return { problem: `${field} names an empty file` };
  // A file saved as UTF-16 holds NUL bytes; a control character inside the key is a mistake.
  if (/[\u0000-\u001f\u007f]/.test(text)) return { problem: `${field} must hold one line of UTF-8 text` };
  if (text.length < MIN_AUDIT_KEY_CHARS) return { problem: `${field} must hold at least ${MIN_AUDIT_KEY_CHARS} characters, such as the output of openssl rand -hex 32` };
  return text;
}

/** What may follow the @ of an audit key: a host name and an optional port (the audience rule reads the rest). */
const BOUND_ADDRESS = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;

/**
 * The audit key in audit.clientKeyFile, without its address: one line, rpa_ck_…@host[:port] as control key create
 * --audit prints it, whose address is audit.url's (by the protocol's audience rule, as the RPA Control credential checks
 * its Client Key), so the key goes to the address it was made for only. The problem names the key and never holds the
 * text.
 */
export async function readAuditClientKey(path: string, url: string, control: () => Promise<Pick<ControlProtocol, 'audienceOf' | 'parseSecret'>> = loadControlProtocol): Promise<string | { problem: string }> {
  const field = 'audit.clientKeyFile';
  const read = await readPolicyFile(path, MAX_AUDIT_KEY_BYTES);
  if (typeof read === 'string') return { problem: `${field}: ${read}` };
  let text: string;
  try {
    text = UTF8.decode(read).trim();
  } catch {
    return { problem: `${field} must hold one line of UTF-8 text` };
  }
  if (text === '') return { problem: `${field} names an empty file` };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { problem: `${field} must hold one line of UTF-8 text` };
  let protocol: Pick<ControlProtocol, 'audienceOf' | 'parseSecret'>;
  try {
    protocol = await control();
  } catch {
    return { problem: `${field} could not be checked: the RPA node's copy of the RPA Control protocol could not be loaded` };
  }
  const at = text.indexOf('@');
  const key = at < 0 ? text : text.slice(0, at);
  const valid = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  if (valid(() => protocol.parseSecret('clientKey', key)) === undefined) return { problem: `${field} does not hold a client key: it holds the audit key that control key create --audit printed, rpa_ck_… with the address after its @` };
  if (at < 0) return { problem: `${field} must hold the audit key with the address of the RPA Control it belongs to after it, as control key create --audit printed it: rpa_ck_…@host` };
  const address = text.slice(at + 1);
  const bound = BOUND_ADDRESS.test(address) ? valid(() => protocol.audienceOf(`https://${address}`)) : undefined;
  if (bound === undefined) return { problem: `${field}: the address after the @ is not a host name with an optional port` };
  const audience = valid(() => protocol.audienceOf(url));
  if (audience === undefined) return { problem: 'audit.url is not an address RPA Control can have: a host name, with https:// and an optional port' };
  if (bound !== audience) return { problem: `${field} holds a key for ${bound}, not for ${audience} (audit.url): the key goes only to the RPA Control it was made for` };
  return key;
}

/** The key of the policy's audit route: the HMAC key (via receiver) or the audit key (via control), or the problem. */
export function readAuditSecret(audit: AuditPolicy, control?: () => Promise<Pick<ControlProtocol, 'audienceOf' | 'parseSecret'>>): Promise<string | { problem: string }> {
  return audit.via === 'control' ? readAuditClientKey(audit.clientKeyFile as string, audit.url, control) : readAuditKey(audit.hmacKeyFile as string);
}

/** The file's bytes, or why they cannot be used. O_NONBLOCK: opening a FIFO does not wait for a writer. */
async function readPolicyFile(path: string, max = MAX_POLICY_BYTES): Promise<Uint8Array | string> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    return openProblem((error as NodeJS.ErrnoException).code);
  }
  try {
    let stat: Stats;
    try {
      stat = await handle.stat();
    } catch (error) {
      return `the file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
    }
    if (!stat.isFile()) return 'it is not a regular file';
    if (stat.size > max) return tooLarge(max);
    // One byte more than allowed, so a file that grew after the stat is still caught.
    const buffer = Buffer.alloc(max + 1);
    let total = 0;
    try {
      for (;;) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > max) return tooLarge(max);
      }
    } catch (error) {
      return `the file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function openProblem(code: string | undefined): string {
  if (code === 'ENOENT') return 'there is no file at that path';
  if (code === 'EACCES' || code === 'EPERM') return 'n8n may not read the file (check its permissions for the user n8n runs as)';
  if (code === 'ELOOP') return 'its symbolic links form a loop';
  if (code === 'ENOTDIR') return 'a part of the path is not a directory';
  if (code === 'EISDIR') return 'it is not a regular file';
  return `the file could not be opened (${code ?? 'error'})`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Strict JSON (RFC 8259): objects as Maps, so a key such as __proto__ is only a key, and a duplicate key is refused.

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = Map<string, Json>;
const isJsonObject = (v: Json | undefined): v is JsonObject => v instanceof Map;

class JsonFailure extends Error {}

/** A key's name as a reason shows it: quoted and escaped, cut after 64 characters. */
const shownKey = (key: string): string => JSON.stringify(key.length > 64 ? `${key.slice(0, 64)}…` : key);
const inPlace = (path: string): string => (path ? `in ${path}` : 'at the top level');
/** A key as one segment of a path in a reason: a plain name as it is, anything else as shownKey writes it. */
const segment = (key: string): string => (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) ? key : shownKey(key));

function parseStrictJson(text: string): Json {
  let i = 0;
  const position = (at: number): string => {
    let line = 1;
    let column = 1;
    for (let k = 0; k < at && k < text.length; k++) {
      if (text[k] === '\n') {
        line++;
        column = 1;
      } else column++;
    }
    return `line ${line}, column ${column}`;
  };
  const fail = (what: string, at = i): never => {
    throw new JsonFailure(`it is not valid JSON: ${what} at ${position(at)}`);
  };
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const string = (): string => {
    i++; // the opening quote
    let out = '';
    for (;;) {
      if (i >= text.length) fail('a text that is not closed');
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return out;
      }
      if (c < 0x20) fail('a control character inside a text (write it as an escape such as \\n)');
      if (c !== 0x5c) {
        out += text[i++];
        continue;
      }
      const e = text[i + 1];
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e !== undefined && e in simple) {
        out += simple[e];
        i += 2;
      } else if (e === 'u' && /^[0-9A-Fa-f]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else fail('an escape that JSON does not have');
    }
  };
  const value = (path: string, depth: number): Json => {
    if (depth > MAX_POLICY_DEPTH) fail(`objects or lists nested more than ${MAX_POLICY_DEPTH} deep`);
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: JsonObject = new Map();
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('a key in double quotes expected');
        const keyAt = i;
        const key = string();
        if (obj.has(key)) throw new JsonFailure(`the key ${shownKey(key)} appears twice ${inPlace(path)} (${position(keyAt)})`);
        ws();
        if (text[i] !== ':') fail('":" expected after a key');
        i++;
        obj.set(key, value(path ? `${path}.${segment(key)}` : segment(key), depth + 1));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        fail('"," or "}" expected');
      }
    }
    if (c === '[') {
      i++;
      const list: Json[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return list;
      }
      for (;;) {
        list.push(value(`${path}[${list.length}]`, depth + 1));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return list;
        }
        fail('"," or "]" expected');
      }
    }
    if (c === '"') return string();
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 400));
    if (number) {
      i += number[0].length;
      return Number(number[0]);
    }
    for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    return i >= text.length ? fail('the text ends where a value is expected') : fail('an unexpected character');
  };
  ws();
  if (i >= text.length) throw new JsonFailure('it is empty');
  const result = value('', 1);
  ws();
  if (i < text.length) fail('more text after the policy object');
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// The schema

type Parsed = { ok: true; policy: InstancePolicy } | { ok: false; problem: string };

class SchemaFailure extends Error {}
const refuse = (problem: string): never => {
  throw new SchemaFailure(problem);
};

const TOP_KEYS = ['version', 'signing', 'services', 'desktop', 'acceptHmacUntil', 'maxApprovalDays', 'audit', 'ai'] as const;
const AUDIT_POLICY_KEYS = ['url', 'hmacKeyFile', 'clientKeyFile', 'required'] as const;
const SIGNING_KEYS = ['trustedKeys', 'required'] as const;
const SERVICES_KEYS = ['browser', 'control', 'queue'] as const;
const SERVICE_KEYS = ['url', 'fingerprints'] as const;
const DESKTOP_KEYS = ['direct', 'evidence'] as const;
const EVIDENCE_VALUES = ['on', 'off'] as const;

function objectAt(v: Json | undefined, path: string, known: readonly string[]): JsonObject {
  if (!isJsonObject(v)) return refuse(path ? `${path} must be an object ({ ... })` : 'it must be one JSON object ({ ... })');
  for (const key of v.keys()) {
    if (!known.includes(key)) {
      refuse(`unknown key ${shownKey(key)} ${inPlace(path)}: this version of the RPA node knows ${known.map((k) => `"${k}"`).join(', ')} there`);
    }
  }
  return v;
}
function listAt(v: Json, path: string, max: number): Json[] {
  if (!Array.isArray(v)) return refuse(`${path} must be a list ([ ... ])`);
  if (v.length > max) refuse(`${path} has more than ${max.toLocaleString('en-US')} entries`);
  return v;
}
function textAt(v: Json, path: string): string {
  if (typeof v !== 'string') return refuse(`${path} must be text in double quotes`);
  return v;
}

const HEX64 = /^[0-9A-Fa-f]{64}$/;
/** A calendar day written as YYYY-MM-DD that exists (no 2026-02-30). */
const isDay = (text: string): boolean => {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : Number.NaN;
  return Number.isFinite(start) && new Date(start).toISOString().startsWith(text);
};
const PAIRS = /^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/;

function trustedKey(v: Json, path: string, engine: PolicyEngine): string {
  const text = textAt(v, path);
  if (text.includes('PRIVATE KEY')) {
    return refuse(`${path} is a private key, which must never be in this file: remove it, and replace that key pair, since its private key is no longer secret`);
  }
  if (HEX64.test(text)) return text.toLowerCase();
  if (text.includes('-----BEGIN')) {
    let fingerprint: string | undefined;
    let problem: string | undefined;
    try {
      // The signing core's own parser: one PEM block, an Ed25519 key, a valid point of large order.
      fingerprint = engine.keyFingerprintOf(text);
    } catch (error) {
      problem = error instanceof engine.KeyInputError ? error.message : 'it could not be read as a public key';
    }
    if (fingerprint !== undefined) return fingerprint;
    return refuse(`${path} is not a usable public key: ${problem}`);
  }
  return refuse(`${path} is neither a key fingerprint (64 hexadecimal digits) nor an Ed25519 public key (-----BEGIN PUBLIC KEY-----)`);
}

function certificateFingerprint(v: Json, path: string): string {
  const text = textAt(v, path);
  if (HEX64.test(text) || PAIRS.test(text)) return text.replace(/:/g, '').toLowerCase();
  return refuse(`${path} must be a SHA-256 certificate fingerprint: 64 hexadecimal digits, with or without a colon between pairs`);
}

/** The origin of a service address, or why it is refused (the address itself is never repeated). */
function serviceOrigin(text: string): { origin: string } | { problem: string } {
  if (text.length > MAX_SERVICE_URL) return { problem: `it is longer than ${MAX_SERVICE_URL} characters` };
  if (/^\s|\s$/.test(text)) return { problem: 'it must not start or end with white space' };
  if (!URL.canParse(text)) return { problem: 'it is not a URL such as wss://browser.example.com:3000' };
  const u = new URL(text);
  if (!SERVICE_SCHEMES.includes(u.protocol)) return { problem: 'it must start with ws://, wss://, http:// or https://' };
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]/i.test(text) || !u.hostname || u.hostname.endsWith('.')) return { problem: 'it must name a host' };
  if (u.hostname.includes('*')) return { problem: 'a host cannot hold *: list each address' };
  if (u.username || u.password || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(text)) return { problem: 'it must not hold a user name or password' };
  if (text.includes('?') || text.includes('#')) return { problem: 'it must not hold a query (?) or a fragment (#)' };
  if (u.pathname !== '/' || /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/./i.test(text)) return { problem: 'it must be only a scheme, a host and a port, without a path' };
  return { origin: `${u.protocol}//${u.host}` };
}

function services(v: Json, path: string): AllowedService[] {
  const out: AllowedService[] = [];
  const firstAt = new Map<string, number>();
  listAt(v, path, MAX_SERVICES).forEach((entry, n) => {
    const at = `${path}[${n}]`;
    const o = objectAt(entry, at, SERVICE_KEYS);
    const url = o.get('url');
    if (url === undefined) refuse(`${at} has no "url"`);
    const found = serviceOrigin(textAt(url as Json, `${at}.url`));
    if ('problem' in found) return refuse(`${at}.url is not an address the node can use: ${found.problem}`);
    const before = firstAt.get(found.origin);
    if (before !== undefined) refuse(`${at} names the same address as ${path}[${before}]`);
    firstAt.set(found.origin, n);
    const fingerprints: string[] = [];
    const listed = o.get('fingerprints');
    if (listed !== undefined) {
      const list = listAt(listed, `${at}.fingerprints`, MAX_SERVICE_FINGERPRINTS);
      if (list.length === 0) refuse(`${at}.fingerprints is empty: list at least one fingerprint, or leave the key out`);
      if (!found.origin.startsWith('wss:') && !found.origin.startsWith('https:')) refuse(`${at}.fingerprints need a wss:// or https:// address: a certificate is pinned only over TLS`);
      list.forEach((f, k) => {
        const fp = certificateFingerprint(f, `${at}.fingerprints[${k}]`);
        if (fingerprints.includes(fp)) refuse(`${at}.fingerprints[${k}] repeats ${at}.fingerprints[${fingerprints.indexOf(fp)}]`);
        fingerprints.push(fp);
      });
    }
    out.push({ origin: found.origin, fingerprints });
  });
  return out;
}

/**
 * The audit key: an https:// address (no user name, password, query or fragment: a query may hold a token), the absolute
 * path of one key file (hmacKeyFile: the receiver's address, which checks each delivery by its signature; clientKeyFile:
 * RPA Control's address alone), and what is required. A reason never repeats the address.
 */
function auditFrom(v: Json): AuditPolicy {
  const a = objectAt(v, 'audit', AUDIT_POLICY_KEYS);
  const url = a.get('url');
  if (url === undefined) refuse('audit has no "url": give the https:// address of the receiver, or of RPA Control with audit.clientKeyFile');
  const text = textAt(url as Json, 'audit.url');
  const problem = text.length > MAX_SERVICE_URL ? `it is longer than ${MAX_SERVICE_URL} characters`
    : /^\s|\s$/.test(text) ? 'it must not start or end with white space'
      : !URL.canParse(text) ? 'it is not a URL such as https://siem.example.com/rpa'
        : undefined;
  if (problem) refuse(`audit.url is not an address the node can use: ${problem}`);
  const u = new URL(text);
  if (u.protocol !== 'https:') refuse('audit.url must start with https://: audit events are sent over HTTPS only');
  if (!/^https:\/\/[^/?#\\]/i.test(text) || !u.hostname || u.hostname.endsWith('.')) refuse('audit.url must name a host');
  if (u.username || u.password || /^https:\/\/[^/?#]*@/i.test(text)) refuse('audit.url must not hold a user name or password');
  if (text.includes('?') || text.includes('#')) refuse('audit.url must not hold a query (?) or a fragment (#): the receiver checks each delivery by its X-RPA-Signature');
  const hmacFile = a.get('hmacKeyFile');
  const clientFile = a.get('clientKeyFile');
  if (hmacFile !== undefined && clientFile !== undefined) refuse('audit has both "hmacKeyFile" and "clientKeyFile": give hmacKeyFile to send events to the receiver, or clientKeyFile to send them through RPA Control, not both');
  if (hmacFile === undefined && clientFile === undefined) refuse('audit has no "hmacKeyFile": give the absolute path of the file that holds the HMAC key, or "clientKeyFile" with an audit key to send events through RPA Control');
  const via = clientFile !== undefined ? 'control' : 'receiver';
  const keyField = via === 'control' ? 'audit.clientKeyFile' : 'audit.hmacKeyFile';
  const path = textAt((clientFile ?? hmacFile) as Json, keyField);
  if (!isAbsolute(path)) refuse(`${keyField} must be an absolute path`);
  if (via === 'control' && (u.pathname !== '/' || /^https:\/\/[^/]*\/./i.test(text))) {
    refuse('audit.url must be the address of RPA Control alone (https://host or https://host:port, no path) with audit.clientKeyFile: the node posts the events to its /v1/audit');
  }
  const required = a.get('required');
  if (required !== undefined && !(typeof required === 'string' && (AUDIT_REQUIRED as readonly string[]).includes(required))) {
    refuse(`audit.required must be one of ${AUDIT_REQUIRED.map((r) => `"${r}"`).join(', ')}, or left out`);
  }
  return Object.freeze({
    url: u.href, host: u.host, via, ...(via === 'control' ? { clientKeyFile: path } : { hmacKeyFile: path }),
    ...(required !== undefined ? { required: required as AuditRequired } : {}),
  });
}

/** Why audit.url with audit.clientKeyFile is refused: it is in none of the lists that are set (services.control, services.queue). */
function auditNotListed(allowed: InstancePolicy['services']): string {
  if (!allowed.queue) return 'audit.url is not one of the services.control addresses: with audit.clientKeyFile the events go to that RPA Control, and services.control lists the ones this n8n instance may reach';
  if (!allowed.control) return 'audit.url is not one of the services.queue addresses: with audit.clientKeyFile the events go to that RPA Queue, and services.queue lists the ones this n8n instance may reach';
  return 'audit.url is not one of the services.control or services.queue addresses: with audit.clientKeyFile the events go to that RPA Control or RPA Queue, and those two lists name the ones this n8n instance may reach';
}

function policyFrom(root: Json, engine: PolicyEngine): InstancePolicy {
  const top = objectAt(root, '', TOP_KEYS);
  const version = top.get('version');
  if (version === undefined) refuse(`"version" is missing: start the object with "version": ${POLICY_VERSION}`);
  if (version !== POLICY_VERSION) refuse(`"version" must be the number ${POLICY_VERSION}`);

  const trustedKeys: string[] = [];
  let signingRequired = false;
  const signing = top.get('signing');
  if (signing !== undefined) {
    const s = objectAt(signing, 'signing', SIGNING_KEYS);
    const required = s.get('required');
    if (required !== undefined) {
      if (typeof required !== 'boolean') refuse('signing.required must be true or false');
      signingRequired = required as boolean;
    }
    const keys = s.get('trustedKeys');
    if (keys !== undefined) {
      const list = listAt(keys, 'signing.trustedKeys', engine.MAX_TRUSTED_KEYS);
      if (list.length === 0) refuse('signing.trustedKeys is empty: list at least one key, or leave the key out to accept every key of the credential that checks approvals');
      list.forEach((k, n) => {
        const fp = trustedKey(k, `signing.trustedKeys[${n}]`, engine);
        const before = trustedKeys.indexOf(fp);
        if (before >= 0) refuse(`signing.trustedKeys[${n}] names the same key as signing.trustedKeys[${before}]`);
        trustedKeys.push(fp);
      });
    }
  }

  const allowed: InstancePolicy['services'] = {};
  const svc = top.get('services');
  if (svc !== undefined) {
    const s = objectAt(svc, 'services', SERVICES_KEYS);
    for (const kind of SERVICES_KEYS) {
      const list = s.get(kind);
      if (list !== undefined) allowed[kind] = services(list, `services.${kind}`);
    }
  }

  let desktopDirect = true;
  let desktopEvidence: 'on' | 'off' | undefined;
  const desktop = top.get('desktop');
  if (desktop !== undefined) {
    const d = objectAt(desktop, 'desktop', DESKTOP_KEYS);
    const direct = d.get('direct');
    if (direct !== undefined) {
      if (typeof direct !== 'boolean') refuse('desktop.direct must be true or false');
      desktopDirect = direct as boolean;
    }
    const evidence = d.get('evidence');
    if (evidence !== undefined) {
      if (!(typeof evidence === 'string' && (EVIDENCE_VALUES as readonly string[]).includes(evidence))) refuse('desktop.evidence must be "on" or "off", or left out (which is "on")');
      desktopEvidence = evidence as 'on' | 'off';
    }
  }
  // Both only tighten: HMAC approvals end no later than the node's own last day, approvals last no longer than its limit.
  const hmacDay = top.get('acceptHmacUntil');
  if (hmacDay !== undefined && !(typeof hmacDay === 'string' && isDay(hmacDay) && hmacDay <= engine.ACCEPT_HMAC_UNTIL)) {
    refuse(`acceptHmacUntil must be a day written as YYYY-MM-DD, no later than ${engine.ACCEPT_HMAC_UNTIL}: a policy can only end HMAC (pw-steps/2) approvals earlier`);
  }
  const days = top.get('maxApprovalDays');
  if (days !== undefined && !(typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= engine.MAX_APPROVAL_DAYS)) {
    refuse(`maxApprovalDays must be a whole number of days from 1 to ${engine.MAX_APPROVAL_DAYS.toLocaleString('en-US')}`);
  }
  const auditKey = top.get('audit');
  let audit = auditKey === undefined ? undefined : auditFrom(auditKey);
  if (audit?.via === 'control' && (allowed.control || allowed.queue)) {
    // The audit key goes to RPA Control or RPA Queue as their credentials' client keys do: to an address the policy
    // allows. Only the lists that are set count: with services.control alone it must be one of those, as before
    // services.queue existed, so a policy written for RPA Control alone is not loosened.
    const host = new URL(audit.url).host;
    const listed = (list: readonly AllowedService[] | undefined) => list?.find((e) => e.origin === `https://${host}` || e.origin === `wss://${host}`);
    const entry = listed(allowed.control) ?? listed(allowed.queue);
    if (!entry) refuse(auditNotListed(allowed));
    audit = Object.freeze({ ...audit, pins: Object.freeze([...entry!.fingerprints]) });
  }
  const ai = top.get('ai');
  if (ai !== undefined && !(typeof ai === 'string' && (engine.AI_POLICY_VALUES as readonly string[]).includes(ai))) {
    refuse(`ai must be one of ${engine.AI_POLICY_VALUES.map((v) => `"${v}"`).join(', ')}, or left out (which is "on")`);
  }

  // Frozen all the way down: the reader remembers this object and hands the same one to every node run.
  const frozen = (list: readonly AllowedService[] | undefined) => list && Object.freeze(list.map((e) => Object.freeze({ origin: e.origin, fingerprints: Object.freeze([...e.fingerprints]) })));
  const lists: InstancePolicy['services'] = Object.freeze({
    ...(allowed.browser ? { browser: frozen(allowed.browser) } : {}),
    ...(allowed.control ? { control: frozen(allowed.control) } : {}),
    ...(allowed.queue ? { queue: frozen(allowed.queue) } : {}),
  });
  return Object.freeze({
    version: POLICY_VERSION, trustedKeys: Object.freeze(trustedKeys), signingRequired, services: lists, desktopDirect,
    ...(hmacDay !== undefined ? { acceptHmacUntil: hmacDay as string } : {}),
    ...(days !== undefined ? { maxApprovalDays: days as number } : {}),
    ...(audit ? { audit } : {}),
    ...(ai !== undefined ? { ai: ai as AiPolicy } : {}),
    ...(desktopEvidence !== undefined ? { desktopEvidence } : {}),
  });
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Policy bytes → the policy, or the problem (a phrase without any value from the bytes). For the reader, and for a
 * command that writes a policy and wants to check it first.
 */
export async function parseInstancePolicy(bytes: Uint8Array, engine: PolicyEngine): Promise<Parsed> {
  if (bytes.length > MAX_POLICY_BYTES) return { ok: false, problem: tooLarge() };
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { ok: false, problem: 'it starts with a byte order mark: save it as UTF-8 without one' };
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe)) return { ok: false, problem: 'it is UTF-16: save it as UTF-8' };
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return { ok: false, problem: 'it is not UTF-8 text' };
  }
  let problem: string;
  try {
    return { ok: true, policy: policyFrom(parseStrictJson(text), engine) };
  } catch (error) {
    // Anything else is a fault of this code: still no policy to run on.
    problem = error instanceof JsonFailure || error instanceof SchemaFailure ? error.message : 'it could not be read';
  }
  return { ok: false, problem };
}

// ---------------------------------------------------------------------------------------------------------------------
// What the rules give the node

/** Throws PolicyInvalidError for an invalid policy: no rule answers on it. */
function usable(state: PolicyState): Exclude<PolicyState, { state: 'invalid' }> {
  if (state.state === 'invalid') throw new PolicyInvalidError(state.reason);
  return state;
}

/** The hash to send as X-RPA-Policy-Hash and to put in outputs and audit events: only for a valid policy. */
export function policyHashOf(state: PolicyState): string | undefined {
  return state.state === 'valid' ? state.hash : undefined;
}

/**
 * A browser endpoint with the hash of a valid policy (sent to a Browser Server as X-RPA-Policy-Hash); as it is without
 * one. The hash says which policy the node runs under; it is not a secret and authenticates nobody.
 */
export function withPolicyHash(endpoint: BrowserEndpoint, state: PolicyState): BrowserEndpoint {
  const policyHash = policyHashOf(state);
  return policyHash === undefined ? endpoint : { ...endpoint, policyHash };
}

/**
 * What verification takes as `trusted`: the fingerprints of signing.trustedKeys when the policy lists any, else
 * 'any-candidate' (no policy, or one that lists none: every key of the verify credential counts).
 */
export function trustedKeysFor(state: PolicyState): TrustedKeys {
  const s = usable(state);
  return s.state === 'valid' && s.policy.trustedKeys.length ? [...s.policy.trustedKeys] : 'any-candidate';
}

/** The policy's acceptHmacUntil (the last day HMAC approvals run), or undefined: the engine's ACCEPT_HMAC_UNTIL applies. */
export function acceptHmacUntilFor(state: PolicyState): string | undefined {
  const s = usable(state);
  return s.state === 'valid' ? s.policy.acceptHmacUntil : undefined;
}

/** The policy's maxApprovalDays (how long an approval Sign Steps makes lasts), or undefined: MAX_APPROVAL_DAYS applies. */
export function approvalDaysFor(state: PolicyState): number | undefined {
  const s = usable(state);
  return s.state === 'valid' ? s.policy.maxApprovalDays : undefined;
}

/** The policy's ai (what may go to a chat model), or undefined: no limit from the policy ("on"). */
export function aiPolicyFor(state: PolicyState): AiPolicy | undefined {
  const s = usable(state);
  return s.state === 'valid' ? s.policy.ai : undefined;
}

/** Whether failed desktop items may carry failure evidence: false only when the policy sets desktop.evidence to "off". */
export function desktopEvidenceOn(state: PolicyState): boolean {
  const s = usable(state);
  return !(s.state === 'valid' && s.policy.desktopEvidence === 'off');
}

/**
 * For what needs a readable policy (a secret with Require Instance Policy on, a service that requires one): the valid
 * policy, or PolicyInvalidError when there is none or it is invalid. `what` starts the sentence ("This Site Login").
 */
export function requirePolicy(state: PolicyState, what: string): Extract<PolicyState, { state: 'valid' }> {
  const s = usable(state);
  if (s.state === 'unset') {
    throw new PolicyInvalidError(`${what} requires an instance policy, and this n8n process has none (${POLICY_FILE_ENV} and ${POLICY_ENV} are not set). Nothing ran.`);
  }
  return s;
}

const originOf = (url: string | undefined): string | undefined => {
  const u = url !== undefined && URL.canParse(url.trim()) ? new URL(url.trim()) : undefined;
  return u && u.hostname ? `${u.protocol}//${u.host}` : undefined;
};
const normalFingerprint = (value: string | undefined): string | undefined => {
  const hex = (value ?? '').replace(/[\s:]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined;
};

/**
 * The credential's address must be listed. When its entry pins fingerprints, the credential must pin at least one
 * certificate and every certificate it pins (all of them are trusted) must be among them.
 */
function checkService(list: readonly AllowedService[] | undefined, kind: 'browser' | 'control' | 'queue', credential: string, url: string | undefined, pinned: readonly string[]): void {
  if (!list) return;
  const origin = originOf(url);
  const entry = origin === undefined ? undefined : list.find((s) => s.origin === origin);
  if (!entry) {
    throw new InstancePolicyError(
      `the ${credential} credential's address${origin ? ` ${origin}` : ''} is not one of the services.${kind} addresses this n8n instance allows. Use an ${credential} credential for an allowed address, or ask the n8n administrator.`,
    );
  }
  if (!entry.fingerprints.length) return;
  const fingerprints = pinned.map(normalFingerprint);
  const none = !fingerprints.some((f) => f !== undefined);
  if (none || fingerprints.some((f) => f === undefined || !entry.fingerprints.includes(f))) {
    throw new InstancePolicyError(
      `the ${credential} credential must pin one of the certificate fingerprints services.${kind} lists for ${entry.origin}, and it ${none ? 'pins none' : 'pins another'}.`,
    );
  }
}

/**
 * Refuses a browser endpoint the policy does not list (InstancePolicyError), before anything connects. With
 * services.browser set, Local Browser (a browser inside n8n's own container) is refused: it is not a listed service.
 */
export function checkBrowserEndpoint(state: PolicyState, endpoint: BrowserEndpoint): void {
  const s = usable(state);
  if (s.state !== 'valid' || !s.policy.services.browser) return;
  if (endpoint.mode === 'local') {
    throw new InstancePolicyError(
      'the RPA Browser credential uses Local Browser, and this n8n instance allows only the browser services its policy lists (services.browser). Use an RPA Browser credential for one of them.',
    );
  }
  // A query or fragment can carry options a browser server reads (launch options with a proxy, for one): only the address counts.
  if (/[?#]/.test(endpoint.wsUrl ?? '')) {
    throw new InstancePolicyError(
      "the RPA Browser credential's Endpoint URL holds a query (?) or a fragment (#), and with services.browser set it may hold only a scheme, a host, a port and a path. Remove them; the token goes in the Token field.",
    );
  }
  checkService(s.policy.services.browser, 'browser', 'RPA Browser', endpoint.wsUrl, endpoint.fingerprint !== undefined ? [endpoint.fingerprint] : []);
}

/**
 * Refuses an RPA Control address the policy does not list, before anything connects. `caFingerprints`: the SHA-256 of
 * every CA certificate the credential trusts for a private chain (none: the system's CAs); with pins on the address,
 * every one of them must be pinned.
 */
export function checkControlAddress(state: PolicyState, address: { url: string; caFingerprints?: readonly string[] }): void {
  const s = usable(state);
  if (s.state !== 'valid') return;
  checkService(s.policy.services.control, 'control', 'RPA Control', address.url, address.caFingerprints ?? []);
}

/** What is said of an RPA Queue address when services.queue is absent and services.control is set and does not list it. */
export const queueAddressNotListed = (origin: string | undefined) =>
  `the RPA Queue credential's address${origin ? ` ${origin}` : ''} is not one this n8n instance allows: with services.control set, an RPA Queue address must be listed in services.queue of the instance policy.`;

/**
 * Refuses an RPA Queue address the policy does not allow, before anything connects. It never fails open on an upgrade:
 * on 0.3.0 the work queues lived at RPA Control, so services.control also pinned where queue keys and payloads went.
 * - services.queue set: the address must be one it lists (with pins on the address, every CA certificate the RPA Queue
 *   credential trusts must be pinned), as checkControlAddress checks RPA Control.
 * - services.queue absent and services.control set: the address must be one services.control lists, with its pins.
 * - neither set: any address.
 */
export function checkQueueAddress(state: PolicyState, address: { url: string; caFingerprints?: readonly string[] }): void {
  const s = usable(state);
  if (s.state !== 'valid') return;
  const { queue, control } = s.policy.services;
  const pinned = address.caFingerprints ?? [];
  if (queue || !control) return checkService(queue, 'queue', 'RPA Queue', address.url, pinned);
  // An RPA Queue address is https:// (http:// for localhost); services.control may list the same host as wss:// (ws://),
  // as a 0.3.0 install may have written it for its RPA Control credential. Either form allows it, with that entry's pins.
  const origin = originOf(address.url);
  const twin = origin?.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
  const entry = origin === undefined ? undefined : control.find((e) => e.origin === origin) ?? control.find((e) => e.origin === twin);
  if (!entry) throw new InstancePolicyError(queueAddressNotListed(origin));
  checkService([{ origin: origin!, fingerprints: entry.fingerprints }], 'control', 'RPA Queue', address.url, pinned);
}

/** The two settings of Run Steps that let unapproved steps run, as the node shows them. */
export type UnapprovedSetting = 'Require Signed Steps' | 'Allow Unsigned Writes';
const SIGNING_REQUIRED_FIX: Record<UnapprovedSetting, string> = {
  'Require Signed Steps': 'Require Signed Steps is off on this node. Turn on Require Signed Steps on this node',
  'Allow Unsigned Writes': "Allow Unsigned Writes is on in this node's Options. Turn off Allow Unsigned Writes on this node",
};
/** The refusal of a run under signing.required, after "instance policy: ". */
export const SIGNING_REQUIRED = (setting: UnapprovedSetting): string =>
  `signing.required is true on this n8n instance, so Run Steps runs only approved steps, and ${SIGNING_REQUIRED_FIX[setting]}, or have an administrator change the instance policy.`;

/**
 * Refuses a Run Steps item that could run steps nobody approved when signing.required is true (InstancePolicyError),
 * before anything connects: Require Signed Steps off, or Allow Unsigned Writes on. Without the key it refuses nothing.
 */
export function checkSigningRequired(state: PolicyState, settings: { requireSignedSteps: boolean; allowUnsignedWrites: boolean }): void {
  const s = usable(state);
  if (s.state !== 'valid' || !s.policy.signingRequired) return;
  if (!settings.requireSignedSteps) throw new InstancePolicyError(SIGNING_REQUIRED('Require Signed Steps'));
  if (settings.allowUnsignedWrites) throw new InstancePolicyError(SIGNING_REQUIRED('Allow Unsigned Writes'));
}

/** Whether a valid policy sets signing.required: true. Throws PolicyInvalidError for an invalid policy. */
export function signingRequiredFor(state: PolicyState): boolean {
  const s = usable(state);
  return s.state === 'valid' && s.policy.signingRequired;
}

/** The refusal of Fill and Submit Form under signing.required, after "instance policy: ". */
export const SIGNING_REQUIRED_FILL_FORM =
  'signing.required is true on this n8n instance, so it runs only approved steps, and Fill and Submit Form would submit a form with steps nobody approved. Put the form\'s steps into Run Steps and have them approved, or have an administrator change the instance policy.';

/** Refuses Fill and Submit Form under signing.required (InstancePolicyError), before anything connects. */
export function checkFillForm(state: PolicyState): void {
  if (signingRequiredFor(state)) throw new InstancePolicyError(SIGNING_REQUIRED_FILL_FORM);
}

/**
 * Why a desktop run's AI repair does not start under signing.required: on a desktop nothing at the network stops a
 * click, so a model would act in the app with steps nobody approved. The drift's message ends with it in brackets.
 */
export const SIGNING_REQUIRED_DESKTOP_REPAIR =
  'AI repair did not run because signing.required is true on this n8n instance, and on a desktop a repair would act in the app with steps nobody approved: fix the steps (Import Steps, or edit them) and have them approved';

export const DIRECT_RUNNER_OFF =
  'direct desktop runners are turned off on this n8n instance (desktop.direct is false), so the RPA Desktop Runner credential is not used. Ask the n8n administrator how desktop steps run here.';

/** Refuses a direct desktop runner (RPA Desktop Runner) when desktop.direct is false, before anything connects. */
export function checkDirectRunner(state: PolicyState): void {
  const s = usable(state);
  if (s.state === 'valid' && !s.policy.desktopDirect) throw new InstancePolicyError(DIRECT_RUNNER_OFF);
}
