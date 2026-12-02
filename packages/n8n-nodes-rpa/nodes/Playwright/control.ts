// RPA Control (rpa-control/1, docs/reference/rpa-control-protocol.md) as the node sees it: the RPA Control credential
// read into an endpoint, and the check its credential test runs. Which addresses are accepted and what a client key
// looks like are decided by RPA Control's own protocol module (images/control/protocol/messages.mjs: audienceOf and
// parseSecret), which scripts/copy-assets.mjs ships in dist/control, so the node, RPA Control and the Windows machines
// accept the same addresses. It is loaded on first use, as the engine is (engine.ts).
//
// The client key goes to the RPA Control URL only: no proxy (agent: false), no redirect followed, TLS verified (with
// the credential's CA Certificate alone when it is filled), plain http only for localhost and 127.0.0.1. It is never in
// a message, and the endpoint holds it as a property JSON and logs do not show.
import { randomBytes, X509Certificate } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { ConfigError, type CredentialData } from './config.js';

/** The credential type (a stored identifier). */
export const RPA_CONTROL_CREDENTIAL = 'rpaControlApi';

/** What the node uses of RPA Control's protocol module (dist/control/messages.mjs and limits.mjs). */
export interface ControlProtocol {
  /** The host and port of an RPA Control URL, or throws: the address rule every peer of rpa-control/1 applies. */
  audienceOf(url: string): string;
  /** The secret as given when it has the format of its kind, or throws (the message never holds the value). */
  parseSecret(kind: 'clientKey', secret: unknown): string;
  /** An error answer's code and message, or throws. */
  parseErrorAnswer(text: unknown): { error: string; message: string };
  /** The protocol's paths: `connect` is the worker leg. */
  paths: { readonly connect: string };
}

/** Where the module is beside this file once built (dist/nodes/Playwright → dist/control). A constant, as in engine.ts. */
const CONTROL_DIR = '../../control/';
const loaded = new Map<string, Promise<ControlProtocol>>();

/**
 * Loads RPA Control's protocol module on first use. `dir` is the folder that holds messages.mjs and limits.mjs, as an
 * import specifier: the setup command, bundled into dist/setup.mjs, gives its own.
 */
export function loadControlProtocol(dir: string = CONTROL_DIR): Promise<ControlProtocol> {
  let protocol = loaded.get(dir);
  if (!protocol) {
    protocol = Promise.all([import(`${dir}messages.mjs`), import(`${dir}limits.mjs`)]).then(([messages, limits]) => ({
      audienceOf: messages.audienceOf,
      parseSecret: messages.parseSecret,
      parseErrorAnswer: messages.parseErrorAnswer,
      paths: { connect: limits.CONTROL_PATHS.connect },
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
  /** Not enumerable: JSON, logs and copies of the endpoint do not show it. */
  readonly clientKey: string;
}

export const RPA_CONTROL_URL_REFUSED =
  "The RPA Control URL in the RPA Control credential is refused: give RPA Control's host name with https:// or wss://, such as https://rpa.example.com. Plain http:// and ws:// only for localhost and 127.0.0.1; no user name or password, IPv6 address, path, query or fragment.";
export const RPA_CONTROL_URL_MISSING = 'The RPA Control credential needs the RPA Control URL, such as https://rpa.example.com.';
export const RPA_CONTROL_KEY_MISSING = 'The RPA Control credential needs the Client Key that RPA Control made for this n8n.';
export const RPA_CONTROL_CA_REFUSED =
  "The CA Certificate in the RPA Control credential is not a PEM certificate: paste the certificate authority's certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.";
export const RPA_CONTROL_CA_PRIVATE_KEY =
  "The CA Certificate in the RPA Control credential holds a private key: remove it, and paste only the certificate authority's certificate.";

/** Why a client key is refused, by what it looks like; never any part of it. */
export function clientKeyRefused(key: string): string {
  const what = 'The Client Key in the RPA Control credential';
  if (key.startsWith('rpa_ak_')) return `${what} is RPA Control's admin key, which never goes into n8n: make a client key for this n8n in RPA Control, and paste that.`;
  if (key.startsWith('rpa_et_')) return `${what} is an enrollment token, which enrolls a Windows machine: make a client key for this n8n in RPA Control, and paste that.`;
  return `${what} is not a client key: one starts with rpa_ck_ and has 50 characters. Copy it again from where RPA Control showed it.`;
}

/**
 * The value fn returns, or undefined when it throws. A refusal is then thrown outside the catch block (the community
 * lint reads every throw in a catch as an error n8n should wrap).
 */
function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

const LABELS = { url: 'RPA Control URL', clientKey: 'Client Key', ca: 'CA Certificate' } as const;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The CA Certificate's certificates as PEM, each one read as an X.509 certificate, or a ConfigError. */
function caCertificates(text: string): string {
  if (/PRIVATE KEY/.test(text)) throw new ConfigError(RPA_CONTROL_CA_PRIVATE_KEY);
  const blocks = text.match(PEM_CERTIFICATE) ?? [];
  if (!blocks.length || text.replace(PEM_CERTIFICATE, '').trim()) throw new ConfigError(RPA_CONTROL_CA_REFUSED);
  if (blocks.some((block) => attempt(() => new X509Certificate(block)) === undefined)) throw new ConfigError(RPA_CONTROL_CA_REFUSED);
  return blocks.join('\n');
}

/**
 * The RPA Control credential (rpaControlApi) → endpoint, or a ConfigError that names the field and never shows its
 * value. The fields take no expression (noDataExpression): n8n drops the "=" of such a field on a run, so an expression
 * arrives as its own text and is refused by name. Item data never chooses where the client key goes.
 */
export function rpaControlConfig(data: CredentialData, protocol: ControlProtocol): RpaControlEndpoint {
  for (const [field, label] of Object.entries(LABELS)) {
    const v = data[field];
    if (typeof v === 'string' && (v.trimStart().startsWith('=') || v.includes('{{'))) {
      throw new ConfigError(`${label} in the RPA Control credential must be typed in, not set with an expression.`);
    }
  }
  const url = typeof data.url === 'string' ? data.url.trim() : '';
  if (!url) throw new ConfigError(RPA_CONTROL_URL_MISSING);
  const audience = attempt(() => protocol.audienceOf(url));
  if (audience === undefined) throw new ConfigError(RPA_CONTROL_URL_REFUSED);
  // The address alone: a path would be dropped silently (the protocol's paths are absolute), so it is refused.
  const after = /^[^:]+:\/\/[^/?#]*(.*)$/s.exec(url)?.[1];
  if (after !== '' && after !== '/') throw new ConfigError(RPA_CONTROL_URL_REFUSED);
  const scheme = url.slice(0, url.indexOf(':')).toLowerCase();
  const tls = scheme === 'https' || scheme === 'wss';

  const key = typeof data.clientKey === 'string' ? data.clientKey.trim() : '';
  if (!key) throw new ConfigError(RPA_CONTROL_KEY_MISSING);
  if (attempt(() => protocol.parseSecret('clientKey', key)) === undefined) throw new ConfigError(clientKeyRefused(key));

  const caText = typeof data.ca === 'string' ? data.ca.trim() : '';
  const ca = caText ? caCertificates(caText) : undefined;
  const endpoint = {
    origin: `${tls ? 'https' : 'http'}://${audience}`,
    wsOrigin: `${tls ? 'wss' : 'ws'}://${audience}`,
    audience,
    ...(ca ? { ca } : {}),
  };
  return Object.defineProperty(endpoint, 'clientKey', { value: key, enumerable: false }) as RpaControlEndpoint;
}

/** How long each request of the credential test waits for an answer. */
export const RPA_CONTROL_TEST_TIMEOUT_MS = 10_000;
/** How many times the test asks when a replica that does not lead answers (503 not_leader, Retry-After: 1). */
export const RPA_CONTROL_TEST_TRIES = 3;
const MAX_ANSWER_BYTES = 65_536;

interface Answer { status: number; retryAfter?: string; body: string }

/** One GET to the endpoint's own address: no proxy, no redirect followed, at most MAX_ANSWER_BYTES of body read. */
function get(endpoint: RpaControlEndpoint, path: string, headers: OutgoingHttpHeaders, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, endpoint.origin);
    const tls = url.protocol === 'https:';
    const options = { method: 'GET', headers, agent: false as const, ...(tls ? { rejectUnauthorized: true, ...(endpoint.ca ? { ca: endpoint.ca } : {}) } : {}) };
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer'), { code: 'TIMEOUT' })), timeoutMs);
    const done = <T>(settle: (v: T) => void) => (v: T) => {
      clearTimeout(timer);
      settle(v);
    };
    const onAnswer = (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => done(resolve)({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'], body: Buffer.concat(chunks).toString('utf8') });
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) {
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
      socket.destroy();
      done(resolve)({ status: res.statusCode ?? 101, body: '' });
    });
    req.on('error', done(reject));
    req.end();
  });
}

const TLS_UNTRUSTED = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE', 'CERT_CHAIN_TOO_LONG',
]);

/** Why the endpoint could not be reached, from the error's code only (an error's own message is never shown). */
function unreachable(error: unknown, at: string, timeoutMs: number): string {
  const raw = (error as { code?: unknown } | undefined)?.code;
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,64}$/.test(raw) ? raw : undefined;
  if (code === 'TIMEOUT') return `Could not reach RPA Control at ${at}: no answer within ${Math.round(timeoutMs / 1000)} s. Is it running, and is the address right?`;
  if (code && TLS_UNTRUSTED.has(code)) {
    return `RPA Control at ${at} has a certificate n8n does not trust (${code}). If your own certificate authority made it, paste that authority's certificate in CA Certificate.`;
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return `RPA Control at ${at} has a certificate for another host name (${code}): use the host name its certificate names.`;
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return `RPA Control at ${at} has a certificate that is expired or not valid yet (${code}).`;
  return `Could not reach RPA Control at ${at}${code ? ` (${code})` : ''}. Is it running, and is the address right?`;
}

/** The code of an error answer (its format allows only a-z, 0-9 and _), or undefined. */
const codeOf = (body: string, protocol: ControlProtocol): string | undefined => attempt(() => protocol.parseErrorAnswer(body).error);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Retry-After as whole seconds, at most 3 s here (a credential test is waited for); 1 s when it says nothing usable. */
const retryAfterMs = (value: string | undefined) => (value !== undefined && /^\d{1,4}$/.test(value) ? Math.min(Number(value), 3) : 1) * 1000;

export interface RpaControlCheck { status: 'OK' | 'Error'; message: string }

/**
 * The credential test: GET /healthz without the key (is RPA Control up, with its database), then the authenticated
 * no-op: the worker leg's upgrade request with the client key and without a machine or a pool. RPA Control checks the
 * key before anything else of a worker's request (the protocol's "Checks, in order"), so 400 invalid_message means it
 * accepted the key and refused only the missing target; nothing waits, nothing is opened, no machine is reserved. 401 is
 * a refused key. A 503 from a replica that does not lead is asked again (RPA_CONTROL_TEST_TRIES).
 */
export async function checkRpaControl(
  endpoint: RpaControlEndpoint, protocol: ControlProtocol, { timeoutMs = RPA_CONTROL_TEST_TIMEOUT_MS, tries = RPA_CONTROL_TEST_TRIES } = {},
): Promise<RpaControlCheck> {
  const at = endpoint.origin;
  const fail = (message: string): RpaControlCheck => ({ status: 'Error', message: message.split(endpoint.clientKey).join('[client key]') });
  let health: Answer;
  try {
    health = await get(endpoint, '/healthz', {}, timeoutMs);
  } catch (error) {
    return fail(unreachable(error, at, timeoutMs));
  }
  if (health.status >= 300 && health.status < 400) {
    return fail(`RPA Control at ${at} answered with a redirect (HTTP ${health.status}), which this test does not follow: give the address RPA Control answers at itself. The client key was not sent.`);
  }
  if (health.status !== 200) return fail(`RPA Control at ${at} is not ready: /healthz answered HTTP ${health.status}. The client key was not sent.`);

  let answer: Answer | undefined;
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (answer) await sleep(retryAfterMs(answer.retryAfter));
    const headers = {
      Authorization: `Bearer ${endpoint.clientKey}`,
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    };
    try {
      answer = await get(endpoint, protocol.paths.connect, headers, timeoutMs);
    } catch (error) {
      return fail(unreachable(error, at, timeoutMs));
    }
    if (answer.status !== 503) break;
  }
  const { status, body } = answer as Answer;
  const code = codeOf(body, protocol);
  const said = code ? ` (${code})` : '';
  if (status === 400) return { status: 'OK', message: `Connected to RPA Control at ${at}: it accepted the client key.` };
  if (status === 429) {
    return { status: 'OK', message: `Connected to RPA Control at ${at}: it accepted the client key, which is at one of its limits right now${said}. Runs through it wait and try again.` };
  }
  if (status === 401) return fail(`RPA Control at ${at} refused the client key${said}. Check the Client Key: it may be revoked or expired, or made by another RPA Control.`);
  if (status === 503) return fail(`RPA Control at ${at} answered HTTP 503${said} ${tries} times: none of its replicas that answered leads. Test again in a minute.`);
  if (status >= 300 && status < 400) {
    return fail(`RPA Control at ${at} answered with a redirect (HTTP ${status}), which this test does not follow: give the address RPA Control answers at itself.`);
  }
  if (status === 101) return fail(`The service at ${at} accepted a worker's connection without a machine or a pool, which RPA Control refuses: is this the address of RPA Control?`);
  return fail(`The service at ${at} answered HTTP ${status}${said} to a worker's request: is this the address of RPA Control's service, not its admin address?`);
}
