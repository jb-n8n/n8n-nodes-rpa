// Admin requests on any replica: the admin listener of a replica that does not lead passes each request (but /healthz
// and /metrics, which every replica answers itself) on to the replica that leads, and returns its answer. So the
// console behind one admin address, and a `control` command run in either replica's container, work with two replicas.
// The service listener does not do this: its clients retry 503 not_leader.
//
// Before it passes a request on, the replica that does not lead checks it itself (the `gate` server.mjs gives): an
// admin API request needs the admin key, checked against the same key file as the leader checks it, with the same 401;
// a console request is passed on only when it is one of the three sign-in routes or carries a session cookie of the
// console's form, and otherwise gets the same redirect to sign-in or 401 the leader would give. So an admin API request
// without the key never makes this replica read the database or reach the leader. A console request with a cookie of
// that form is passed on, and the leader is the one that checks the session.
//
// Where the leader is: the leader writes its admin listener's address into the leader row with the lease (leader.mjs,
// migration 0006), and a replica that does not lead reads it, with the holder and the epoch, for each request. No
// leader, a row not renewed within the fence (LEASE.fenceMs), no address (the leader's admin listener is on its
// loopback), this replica named as the holder, a target that is not allowed (below), or a leader that does not answer
// within FORWARD.timeoutMs or whose answer does not decrypt: 503 not_leader with Retry-After: 1, as without forwarding.
//
// The hop is encrypted and authenticated (AES-256-GCM) under keys derived from a key the replicas share through the
// database (forward_key, made once by a leader; never logged, sent or shown), so the caller's credentials (admin key,
// console cookie), the request and the answer (which may hold a key or token made just now) never cross the network
// between the replicas in the clear, and a target that is not a replica (a wrong row) learns nothing and can answer
// nothing. On the wire there is one POST to HOP_PATH on the leader's admin listener, whose body is the envelope of the
// whole request: method, target, the passed headers, the body, the caller's address and the time. The envelope's
// associated data names the leader's holder and epoch as the leader row gave them, so it is good for that leader's term
// only. The leader refuses (503 not_leader, nothing run) an envelope whose tag fails, whose time is more than
// FORWARD.maxSkewMs off its own clock, that names another holder or epoch, or whose nonce it has seen in the last
// FORWARD.replayMs; it logs a warning with the reason only, at most once a minute (check the replicas' clocks: NTP).
// The answer goes back in an envelope under the other direction's key, bound to the request's nonce.
//
// Envelope (ENVELOPE_VERSION "rpa-control-forward-v1"): keys = HKDF-SHA256(forward_key, salt none, info
// "rpa-control-forward-v1 request" | "... answer", 32 bytes). Bytes = nonce (12, random) || AES-256-GCM ciphertext ||
// tag (16). Plaintext = JSON: request { m: method, t: target, h: headers, b: body (base64), a: caller address,
// at: ms since 1970 }; answer { s: status, h: headers, b: body (base64) }. Associated data = version, direction, the
// leader's holder and epoch, one per line; the answer's also the request's nonce (hex).
//
// When the admin listener serves TLS (tls-client.mjs adminServesTls: the service has a certificate and the admin
// listener is not loopback-only, which it never is when there is a hop), the hop is HTTPS as well: the replica that
// does not lead trusts its certificate file alone and checks the name against the first public host (tls-client.mjs),
// over a connection of its own, and follows no redirect. The envelope is the same inside it.
//
// The leader runs the inner request on its own admin listener without a network: an in-memory connection handed to the
// listener's handlers (http.mjs acceptInner, never a TLS handshake), so the handlers get a real request and answer. The caller's address is tied
// to that connection object and nothing else; no header can set it, and no request from outside reaches that
// connection. A request that reaches a replica that does not lead on HOP_PATH is answered 503 not_leader, never passed
// on again.
//
// Whoever can read and write RPA Control's database is not defended against: they could point the leader row anywhere
// and hold the key, and can already make admin credentials there.
//
// Which address a replica writes (advertisedAdminAddress): the address its admin listener is bound to when that is one
// address; when it listens on every address (0.0.0.0 or ::), the local address of its connection to the database (the
// pod's address in Kubernetes, the task's in ECS with awsvpc, the container's in compose); when that is a loopback
// address (a database proxy beside it) or the connection is a Unix socket, the one address of its one network interface
// when it has exactly one. None (null) when the admin listener is on the loopback only, or no address is certain.
// A target is allowed only when it is an IP address (never a name), not unspecified, link-local or loopback, and on this
// replica's own admin port (the replicas run one configuration).
//
// The request passed on holds the caller's headers without the hop-by-hop ones (Connection and the headers it names,
// Keep-Alive, Transfer-Encoding, TE, Trailer, Upgrade, Proxy-*), Host, Content-Length, Expect and the client-address
// headers (X-Forwarded-For, Forwarded, X-Real-IP); its body is read in full (at most the admin API's limit: 413). The
// answer comes back with the leader's status, its headers without the hop-by-hop ones, a Content-Length of the body,
// Cache-Control: no-store (as every answer of RPA Control has it), and the body.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { duplexPair } from 'node:stream';
import { normalizeIp } from './address.mjs';
import { httpMessages, sendError } from './http.mjs';
import { LEASE } from './leader.mjs';
import { PREREAD_BODY, readBody } from './enroll.mjs';
import { IMAGE_ROLE } from './role.mjs';

/** Limits of passing an admin request on. Constants, not settings. */
export const FORWARD = Object.freeze({
  /** The leader's whole answer within this; else 503 not_leader. The admin listener's own head limit. */
  timeoutMs: 10_000,
  /** An envelope whose time is further off the leader's clock than this is refused (keep the replicas on NTP). */
  maxSkewMs: 30_000,
  /** Nonces seen are kept this long (twice the skew), so an envelope cannot be run twice. */
  replayMs: 60_000,
  /** At most this many nonces kept; past it envelopes are refused until old ones expire (never forgotten early). */
  maxNonces: 100_000,
  /** The largest request envelope: the admin body limit in base64, a head of 16 KiB, and room. */
  maxEnvelopeBytes: 256 * 1024,
  /** The largest answer passed back (its envelope may be a third larger). */
  maxAnswerBytes: 32 * 1024 * 1024,
  /** At most one warning of each kind in this long. */
  warningMs: 60_000,
});

/** The one route of the hop, on the admin listener (under /v1/admin, so never on the service listener). */
export const HOP_PATH = '/v1/admin/replica-forward';
export const ENVELOPE_VERSION = 'rpa-control-forward-v1';

/** Never passed on, either way. Plus the headers a Connection header names. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authorization',
  'proxy-authenticate', 'http2-settings', 'host', 'content-length', 'expect', 'x-forwarded-for', 'forwarded', 'x-real-ip',
]);

const NOT_LEADER_HEADERS = Object.freeze({ 'Retry-After': '1' });
const ADDRESS = /^(?:\[([0-9a-fA-F:.]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):([1-9][0-9]{0,4})$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The two keys of the hop, one per direction, from the shared key. */
export function envelopeKeys(shared) {
  const derive = (direction) => Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), `${ENVELOPE_VERSION} ${direction}`, 32));
  return { request: derive('request'), answer: derive('answer') };
}

/** The associated data of an envelope: version, direction, the leader's term, and (an answer) the request's nonce. */
export const envelopeAad = (direction, { holder, epoch }, requestNonce) =>
  Buffer.from([ENVELOPE_VERSION, direction, String(holder), String(epoch), ...(requestNonce ? [requestNonce.toString('hex')] : [])].join('\n'));

/** nonce || ciphertext || tag of the JSON of value. */
export function seal(key, aad, value) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return { nonce, bytes: Buffer.concat([nonce, body, cipher.getAuthTag()]) };
}

/** The value of an envelope, or undefined when it is malformed or its tag fails. */
export function open(key, aad, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < NONCE_BYTES + TAG_BYTES + 2) return undefined;
  const nonce = bytes.subarray(0, NONCE_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    const text = Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)), decipher.final()]);
    return { nonce: Buffer.from(nonce), value: JSON.parse(text.toString('utf8')) };
  } catch {
    return undefined;
  }
}

/** "host:port" as the leader row holds it ("[v6]:port" for IPv6). */
const hostPort = (ip, port) => (isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`);

const isLoopback = (ip) => ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'));
const isUnspecified = (ip) => ip === '0.0.0.0' || ip === '::';
const isLinkLocal = (ip) => (isIP(ip) === 4 ? ip.startsWith('169.254.') : /^fe[89ab]/i.test(ip));

/** The leader row's admin address as { host, port }, or undefined when it is not an IP address and port. */
export function parseAdminAddress(text) {
  const m = typeof text === 'string' ? ADDRESS.exec(text) : null;
  if (!m) return undefined;
  const ip = normalizeIp(m[1] ?? m[2]);
  const port = Number(m[3]);
  if (ip === undefined || port > 65_535) return undefined;
  return { host: ip, port };
}

/** Whether a target from the leader row may be called: not unspecified, link-local or loopback, and on ownPort. */
export function targetAllowed(target, ownPort) {
  return target !== undefined && !isUnspecified(target.host) && !isLinkLocal(target.host) && !isLoopback(target.host) && target.port === ownPort;
}

/**
 * The address this replica's admin listener is reached at by the other replica, or null (see the header).
 * @param {{ address: string, port: number }} bound the admin server's address()
 * @param {{ connect: Function }} pool
 * @param {{ interfaces?: typeof networkInterfaces }} [options]
 */
export async function advertisedAdminAddress(bound, pool, { interfaces = networkInterfaces } = {}) {
  const ip = normalizeIp(bound?.address);
  if (ip === undefined || isLoopback(ip)) return null;
  if (!isUnspecified(ip)) return hostPort(ip, bound.port);
  // On every address: IPv4 only for 0.0.0.0; either for ::.
  const fits = (a) => a !== undefined && !isLoopback(a) && !isUnspecified(a) && !isLinkLocal(a) && (ip === '::' || isIP(a) === 4);
  let local;
  try {
    const client = await pool.connect();
    try {
      local = normalizeIp(client.connection?.stream?.localAddress);
    } finally {
      client.release();
    }
  } catch {
    local = undefined;
  }
  if (fits(local)) return hostPort(local, bound.port);
  const all = Object.values(interfaces()).flat().filter((i) => i && !i.internal).map((i) => normalizeIp(i.address)).filter(fits);
  const distinct = [...new Set(all)];
  return distinct.length === 1 ? hostPort(distinct[0], bound.port) : null;
}

/** The headers to pass on, as { name: value | value[] } (a header given twice stays twice). */
function passedHeaders(rawHeaders) {
  const named = new Set();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'connection') for (const t of rawHeaders[i + 1].split(',')) named.add(t.trim().toLowerCase());
  }
  const out = {};
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (HOP_BY_HOP.has(name) || named.has(name)) continue;
    const v = rawHeaders[i + 1];
    out[name] = out[name] === undefined ? v : [].concat(out[name], v);
  }
  return out;
}

/** Headers of an envelope: an object of strings or lists of strings, or undefined. */
function cleanHeaders(h) {
  if (h === null || typeof h !== 'object' || Array.isArray(h)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    const name = k.toLowerCase();
    if (HOP_BY_HOP.has(name)) continue;
    if (typeof v === 'string') out[name] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[name] = v;
    else return undefined;
  }
  return out;
}

/** One HTTP exchange over a connection; resolves to { status, rawHeaders, body } within timeoutMs and maxBytes. */
function exchange(options, body, { timeoutMs, maxBytes, request }) {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(timeoutMs);
    // One request per connection: no agent's pool (an in-memory connection comes from createConnection, which an
    // agent would ignore).
    const out = request({ ...options, ...(options.createConnection ? {} : { agent: false }), setHost: false, signal }, (res) => {
      const chunks = [];
      let size = 0;
      let done = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          out.destroy(new Error('the answer is too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        done = true;
        resolve({ status: res.statusCode, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
      res.on('close', () => done || reject(new Error('the answer ended early')));
    });
    out.on('error', reject);
    out.end(body);
  });
}

/**
 * Forwarding for the admin listener (http.mjs createListener's `forwarding`; server.mjs registers its route).
 * @param {{ pool: { query: Function }, writes: { query: Function }, log: any,
 *   leader: { holder: string | null, readonly epoch: number | null }, maxBodyBytes: number, now?: () => number,
 *   timeoutMs?: number, times?: typeof LEASE, request?: typeof httpRequest, acceptTarget?: (target: { host: string, port: number }, ownPort: number) => boolean,
 *   role?: typeof IMAGE_ROLE, gate?: (req: any, res: any, ctx: any) => boolean, tls?: ReturnType<typeof import('./tls-client.mjs').pinnedTlsOptions> }} options
 *   role: the service's (config.role), whose name its messages give (the image's unless given);
 *   tls: the hop's TLS options when the admin listener serves TLS (server.mjs), plain HTTP without;
 *   gate: the check of a request before it is passed on (server.mjs): true when it has answered the request itself;
 *   pool: reads (the leader row, the key); writes: the leader's checked writes (leader.fenced), for making the key;
 *   leader: this replica's name and the epoch it leads under; maxBodyBytes: the admin API's body limit; now: the wall
 *   clock of the envelopes (tests move it); acceptTarget: targetAllowed (tests on one host allow the loopback)
 */
export function createAdminForwarding({
  pool, writes, log, leader, maxBodyBytes, now = Date.now, timeoutMs = FORWARD.timeoutMs, times = LEASE, request, acceptTarget = targetAllowed,
  role = IMAGE_ROLE, gate, tls,
}) {
  const texts = httpMessages(role);
  /** The hop's client: HTTPS with the pinned options when the admin listener serves TLS. */
  const hopRequest = request ?? (tls ? httpsRequest : httpRequest);
  /** The keys, once read (the shared key never changes). */
  let keys;
  /** The admin listener (attach): its server's port, and its handlers for inner requests. */
  let listener;
  let server;
  /** In-memory connections of inner requests -> the caller's address. */
  const inner = new WeakMap();
  /** Nonces seen -> when they may be forgotten. */
  const nonces = new Map();
  const lastWarning = new Map();

  /** A warning of one kind at most once per warningMs; fields never hold a header, a key or an envelope. */
  function warn(kind, msg, fields) {
    const t = now();
    if (t - (lastWarning.get(kind) ?? -Infinity) < FORWARD.warningMs) return;
    lastWarning.set(kind, t);
    log.warn(msg, fields);
  }

  async function readKeys() {
    if (keys !== undefined) return keys;
    const { rows } = await pool.query('SELECT key FROM forward_key WHERE id');
    if (rows[0]?.key instanceof Buffer && rows[0].key.length === 32) keys = envelopeKeys(rows[0].key);
    return keys;
  }

  /** Makes the shared key when there is none: a leader write (on leadership, server.mjs). */
  async function ensureKey() {
    if ((await readKeys()) !== undefined) return;
    await writes.query('INSERT INTO forward_key (id, key) VALUES (true, $1) ON CONFLICT (id) DO NOTHING', [randomBytes(32)]);
    await readKeys();
  }

  /** The leader's term and admin target, or undefined (no leader, stale row, this replica, a target not allowed). */
  async function leaderTarget() {
    const { rows } = await pool.query(
      `SELECT holder, epoch::text AS epoch, admin_address FROM leader
        WHERE id AND holder IS NOT NULL AND renewed_at > now() - make_interval(secs => $1::double precision)`,
      [times.fenceMs / 1000],
    );
    const row = rows[0];
    if (row === undefined || row.holder === leader.holder) return undefined;
    const target = parseAdminAddress(row.admin_address);
    if (target === undefined || !acceptTarget(target, server?.address()?.port)) {
      warn('address', 'admin requests cannot be passed on to the replica that leads: its admin listener is on its loopback, or its address is not known or not allowed; they are answered 503 not_leader', { leader: row.holder });
      return undefined;
    }
    return { ...target, term: { holder: row.holder, epoch: row.epoch } };
  }

  function notLeader(res) {
    res.shouldKeepAlive = false;
    sendError(res, 503, 'not_leader', texts.not_leader, NOT_LEADER_HEADERS);
  }

  /** Writes an answer passed back (status, headers without hop-by-hop ones, body). */
  function answerWith(req, res, { status, headers, body }) {
    const back = { ...headers };
    back['content-length'] = String(body.length);
    back['cache-control'] = 'no-store';
    res.writeHead(status, back);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // ---- the replica that does not lead

  async function forward(req, res, ctx, body) {
    let target;
    let k;
    try {
      target = await leaderTarget();
      k = target === undefined ? undefined : await readKeys();
    } catch (err) {
      log.warn('could not read where the replica that leads is', { error: { code: err?.code } });
      return notLeader(res);
    }
    if (target === undefined || k === undefined) return notLeader(res);
    const wrapped = { m: req.method, t: req.url, h: passedHeaders(req.rawHeaders), b: body.toString('base64'), a: normalizeIp(ctx.address) ?? null, at: now() };
    const sent = seal(k.request, envelopeAad('request', target.term), wrapped);
    let got;
    try {
      got = await exchange(
        { ...tls, host: target.host, port: target.port, method: 'POST', path: HOP_PATH, headers: { host: hostPort(target.host, target.port), 'content-type': 'application/octet-stream', 'content-length': String(sent.bytes.length) } },
        sent.bytes,
        { timeoutMs, maxBytes: Math.ceil(FORWARD.maxAnswerBytes * 1.4), request: hopRequest },
      );
    } catch (err) {
      warn('unanswered', 'the replica that leads did not answer an admin request passed on to it', { error: { code: err?.code ?? err?.name } });
      return notLeader(res);
    }
    const opened = got.status === 200 ? open(k.answer, envelopeAad('answer', target.term, sent.nonce), got.body) : undefined;
    const a = opened?.value;
    const headers = cleanHeaders(a?.h);
    if (!Number.isInteger(a?.s) || a.s < 200 || a.s > 599 || headers === undefined || typeof a.b !== 'string') {
      if (got.status === 200) warn('answer', `the replica named as the leader gave an answer that does not decrypt: it is not a replica of this ${role.product}, or it does not share its database`);
      return notLeader(res);
    }
    return answerWith(req, res, { status: a.s, headers, body: Buffer.from(a.b, 'base64') });
  }

  // ---- the leader

  /** Whether a nonce is new (then it is kept); prunes the expired ones. */
  function freshNonce(nonce) {
    const t = now();
    for (const [n, until] of nonces) {
      if (until > t) break;
      nonces.delete(n);
    }
    const id = nonce.toString('hex');
    if (nonces.has(id)) return 'replay';
    if (nonces.size >= FORWARD.maxNonces) return 'full';
    nonces.set(id, t + FORWARD.replayMs);
    return undefined;
  }

  /** Runs an inner request on this listener over an in-memory connection (no TLS handshake); resolves to its answer. */
  function runInner({ m, t, h, b, a }) {
    const [mine, theirs] = duplexPair();
    inner.set(theirs, a);
    listener.acceptInner(theirs);
    const body = Buffer.from(b, 'base64');
    return exchange(
      { method: m, path: t, headers: { ...h, host: 'replica', 'content-length': String(body.length) }, createConnection: () => mine },
      body,
      { timeoutMs, maxBytes: FORWARD.maxAnswerBytes, request: httpRequest },
    );
  }

  /** POST HOP_PATH on the leader: opens the envelope, runs the request, seals the answer. */
  async function hopRoute(req, res) {
    const refuse = (reason) => {
      warn(`envelope-${reason}`, 'an admin request passed on by another replica was refused: check that the replicas\' clocks agree (NTP) and that they use one database', { reason });
      return notLeader(res);
    };
    const bytes = await readBody(req, FORWARD.maxEnvelopeBytes);
    if (bytes === undefined) return refuse('size');
    const term = { holder: leader.holder, epoch: leader.epoch === null || leader.epoch === undefined ? null : String(leader.epoch) };
    let k;
    try {
      k = await readKeys();
    } catch {
      k = undefined;
    }
    if (k === undefined || term.holder === null || term.epoch === null) return refuse('no key');
    const opened = open(k.request, envelopeAad('request', term), bytes);
    if (opened === undefined) return refuse('tag');
    const v = opened.value;
    const headers = cleanHeaders(v?.h);
    if (typeof v?.m !== 'string' || !/^[A-Z]{1,16}$/.test(v.m) || typeof v.t !== 'string' || !v.t.startsWith('/') || /[\s\0]/.test(v.t)
      || headers === undefined || typeof v.b !== 'string' || !Number.isFinite(v.at) || (v.a !== null && normalizeIp(v.a) === undefined)) {
      return refuse('malformed');
    }
    if (Math.abs(now() - v.at) > FORWARD.maxSkewMs) return refuse('time');
    const seen = freshNonce(opened.nonce);
    if (seen !== undefined) return refuse(seen);
    const path = v.t.split('?')[0];
    if (path === HOP_PATH || path === '/healthz' || path === '/metrics') return refuse('target');
    let answer;
    try {
      answer = await runInner({ ...v, h: headers });
    } catch (err) {
      log.warn('an admin request passed on by another replica did not finish', { error: { code: err?.code ?? err?.name } });
      return notLeader(res);
    }
    const sealed = seal(k.answer, envelopeAad('answer', term, opened.nonce), { s: answer.status, h: passedHeaders(answer.rawHeaders), b: answer.body.toString('base64') });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': sealed.bytes.length, 'Cache-Control': 'no-store' });
    res.end(sealed.bytes);
    return undefined;
  }

  /** A request of the in-memory connection of an inner request (only this process makes those). */
  const isInner = (req) => inner.has(req.socket);

  /**
   * A request the listener hands over (http.mjs): an inner request (the leader runs it with the caller's address from
   * its envelope), or any request while this replica does not lead (HOP_PATH: 503 not_leader; then the gate, which may
   * answer it here; else passed on).
   * @param {{ leading: () => boolean, run: () => void, notLeader: () => void }} steps
   */
  async function handle(req, res, ctx, { leading, run, notLeader: refuse }) {
    if (isInner(req)) {
      if (!leading()) return refuse();
      const a = inner.get(req.socket);
      if (a !== null && a !== undefined) ctx.address = a;
      return run();
    }
    if (leading()) return run();
    if (ctx.path === HOP_PATH) return refuse();
    if (gate?.(req, res, ctx)) return undefined;
    const body = await readBody(req, maxBodyBytes);
    if (body === undefined) {
      res.shouldKeepAlive = false;
      return sendError(res, 413, 'too_large', 'The request body is larger than the admin API accepts.');
    }
    req[PREREAD_BODY] = body;
    return forward(req, res, ctx, body);
  }

  return {
    /** Registers HOP_PATH on the admin listener and keeps its server (for inner requests and its own port). */
    attach(admin) {
      listener = admin;
      server = admin.server;
      admin.route('POST', HOP_PATH, hopRoute);
    },
    /** Whether the listener hands this request over (else it runs it, or answers not_leader, itself). */
    applies: (req, leading) => !leading || isInner(req),
    handle,
    ensureKey,
  };
}
