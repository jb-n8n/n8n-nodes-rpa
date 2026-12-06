// Enrollment: POST /v1/enroll on the service listener. A machine makes its key, then sends { token, name, publicKey,
// proof, currentKeyProof? } (the protocol module's parseEnrollRequest reads it; no second parser here). In one
// transaction RPA Control spends one use of the token (tokens.mjs: hash, expiry and a use left, checked and taken in
// one statement), checks the proof, decides on the name and writes the machine, and records an audit event; a refusal
// rolls all of it back, so it uses nothing. The answer is { machineId, name, pool, status }.
//
// The proof is the new key's signature of the `enroll` text: the audience (one of the configured public host names,
// as the machine leg checks it: never the request's Host), the name, the public key and the token's hash. The rules
// for the name, in order:
// - a name nobody has: a new machine in the token's pool, `active`, or `pending` when admins approve new machines;
// - a `released` name: goes to the first valid token of the same pool, as a new machine with a new id; with a token of
//   another pool it is name_taken;
// - a `revoked` name: name_taken until an admin releases it;
// - an `active` or `pending` name: the same public key is a repeat (same id and status, one token use); a new key with
//   a currentKeyProof made by the name's current key is a move (same id; the status never becomes active: a pending
//   machine stays pending, and an active one becomes pending when admins approve new machines); anything else is
//   name_taken.
// A key belongs to one `active` or `pending` name (the unique index machines_public_key_live_key): a new name, or a
// move, with a key another such name holds is name_taken too, with a message that says so.
// A key that was revoked is never accepted again, a repeat included (revoked_keys, or a revoked machine's row):
// machine_revoked. Names are compared without ASCII case (names.mjs) and kept as first written.
//
// A machine id is 16 random bytes (128 bits) written as a uuid: the machines table's key, and the id the machine signs
// with and the machine leg looks up (newMachineUuid). Every enrollment, a repeat and a move included, is an audit event
// machine.enroll with the alert flag. The token is never logged, put in an event or a message.
//
// Refused enrollments are limited per address (address-limit.mjs): an address with ENROLL_REFUSALS.limit refused
// enrollments (any 4xx answer of the route) in ENROLL_REFUSALS.windowMs is answered 429 rate_limited with Retry-After
// for the rest of the window, before its body is read or anything is asked of the database. The address is the one the
// listener decided (behind a proxy of TRUSTED_PROXIES, the client address it reported), so a machine with a good token
// is never held back by another address's refusals.
import { randomBytes } from 'node:crypto';
import { ControlProtocolError } from '../protocol/errors.mjs';
import { CONTROL_ERRORS, ENROLL_LIMITS } from '../protocol/limits.mjs';
import { nameKey, parseEnrollRequest, signedText, verifySignature } from '../protocol/messages.mjs';
import { createAddressLimit } from './address-limit.mjs';
import { recordEvent } from './audit.mjs';
import { foldName, foldSql } from './names.mjs';
import { spendTokenUse } from './tokens.mjs';
import { ROLES } from './role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;

/** The messages of enrollment's refusals: fixed text, never a value the caller sent. */
export const ENROLL_MESSAGES = Object.freeze({
  token_invalid: 'The enrollment token is unknown, expired or used up.',
  proof_invalid: `The proof does not verify: sign the enrollment text with the machine's key, for the host name this ${PRODUCT} is configured with.`,
  name_taken: 'This machine name belongs to another machine, or to a revoked one an admin has not released. Choose another name, or ask an admin.',
  key_taken: 'This key is enrolled under another name: enroll that name again, or make a new key for this one.',
  machine_revoked: 'This key was revoked and is never accepted again: make a new key.',
  too_large: `The enrollment request is larger than ${PRODUCT} accepts.`,
  rate_limited: 'Too many enrollments from this address were refused just now; try again after Retry-After seconds.',
});

/** Refused enrollments one address may have per window; past it the address is answered 429 until the window ends. */
export const ENROLL_REFUSALS = Object.freeze({ limit: 20, windowMs: 60_000 });

/** The audience each configured public host name stands for: the port always written, 443 when none is given. */
export function audiences(publicHosts) {
  return publicHosts.map((h) => (/:[0-9]+$/.test(h) ? h : `${h}:443`));
}

/** A new machine id: 16 random bytes as a uuid (36 characters of the protocol's machine id format). */
export function newMachineUuid() {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Where the admin listener keeps a body it has read already (admin-forward.mjs reads it to check a proof). */
export const PREREAD_BODY = Symbol('rpa-control.preread-body');

/**
 * A request's body, at most maxBytes: a Buffer, or undefined when it is larger (a declared Content-Length over the
 * limit is refused before anything is read). A body read already (PREREAD_BODY) is that body. A request whose
 * connection closed before this was called is an error at once: its 'close' has passed, and waiting for it would wait
 * for ever (a queue add that waited for its turn, queues.mjs).
 */
export function readBody(req, maxBytes) {
  const preread = req[PREREAD_BODY];
  if (preread !== undefined) return Promise.resolve(preread.length > maxBytes ? undefined : preread);
  if (req.destroyed) return Promise.reject(Object.assign(new Error('the request ended before its body'), { code: 'ECONNRESET' }));
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      resolve(undefined);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        settle(resolve, undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle(resolve, Buffer.concat(chunks)));
    req.on('error', (err) => settle(reject, err));
    req.on('close', () => settle(reject, Object.assign(new Error('the request ended before its body'), { code: 'ECONNRESET' })));
  });
}

/** Bytes as UTF-8 text, or undefined when they are not valid UTF-8. */
export function utf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Whether `signature` is `publicKey`'s signature of the purpose's text for one of the audiences. */
function signedFor(audienceList, purpose, publicKey, fields, signature) {
  return audienceList.some((audience) => verifySignature(publicKey, signedText(purpose, { audience, ...fields }), signature));
}

/** Whether a key was revoked: listed in revoked_keys, or the key of a revoked machine. */
async function keyRevoked(client, publicKey) {
  const { rows } = await client.query(
    "SELECT EXISTS (SELECT 1 FROM revoked_keys WHERE public_key = $1) OR EXISTS (SELECT 1 FROM machines WHERE public_key = $1 AND status = 'revoked') AS revoked",
    [publicKey],
  );
  return rows[0].revoked === true;
}

const refused = (error, message = error) => ({ error, message });

/** The unique index on the key of pending and active machines (migration 0009). */
const KEY_INDEX = 'machines_public_key_live_key';

/** The decision for one request, inside the transaction. Returns { answer, outcome } or { error }. */
async function decide(client, request, { audiences: audienceList, approveNewMachines }) {
  const token = await spendTokenUse(client, request.token);
  if (token === undefined) return refused('token_invalid');
  const fields = { name: request.name, publicKey: request.publicKey, tokenHash: token.hash };
  if (!signedFor(audienceList, 'enroll', request.publicKey, fields, request.proof)) return refused('proof_invalid');

  const { rows } = await client.query(`SELECT id, name, pool, public_key, status FROM machines WHERE ${foldSql('name')} = $1 FOR UPDATE`, [foldName(request.name)]);
  const row = rows[0];
  const newStatus = approveNewMachines ? 'pending' : 'active';
  let outcome;
  if (row === undefined) outcome = 'new';
  else if (row.status === 'released') {
    if (nameKey(row.pool) !== nameKey(token.pool)) return refused('name_taken');
    outcome = 'released_name';
  } else if (row.status !== 'active' && row.status !== 'pending') return refused('name_taken');
  else if (row.public_key === request.publicKey) outcome = 'repeat';
  else if (request.currentKeyProof !== undefined) {
    if (!signedFor(audienceList, 'enroll-current-key', row.public_key, fields, request.currentKeyProof)) return refused('proof_invalid');
    outcome = 'new_key';
  } else return refused('name_taken');

  if (await keyRevoked(client, request.publicKey)) return refused('machine_revoked');

  let machine;
  if (outcome === 'repeat') machine = row;
  else if (outcome === 'new_key') {
    const status = row.status === 'active' && !approveNewMachines ? 'active' : 'pending';
    const r = await client.query('UPDATE machines SET public_key = $2, status = $3 WHERE id = $1 RETURNING id, name, pool, status', [row.id, request.publicKey, status]);
    machine = r.rows[0];
  } else {
    if (outcome === 'released_name') await client.query('DELETE FROM machines WHERE id = $1', [row.id]);
    const r = await client.query(
      'INSERT INTO machines (id, name, pool, public_key, status, enrolled_by_token) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, pool, status',
      [newMachineUuid(), request.name, token.pool, request.publicKey, newStatus, token.id],
    );
    machine = r.rows[0];
  }
  const answer = { machineId: machine.id, name: machine.name, pool: machine.pool, status: machine.status };
  await recordEvent(client, 'machine.enroll', {
    actor: `token:${token.id}`,
    token: { id: token.id, pool: token.pool },
    outcome,
    alert: true,
    machine: { id: answer.machineId, name: answer.name, pool: answer.pool, status: answer.status },
  });
  return { answer, outcome };
}

/**
 * Enrolls a machine: the parsed request (parseEnrollRequest) in one transaction. Returns { answer, outcome } or
 * { error, message } (error: token_invalid, proof_invalid, name_taken, machine_revoked; message: its ENROLL_MESSAGES
 * key, key_taken for a key another name holds), after which nothing has changed.
 * @param {{ connect(): Promise<any> }} db
 * @param {{ token: string, name: string, publicKey: string, proof: string, currentKeyProof?: string }} request
 * @param {{ audiences: string[], approveNewMachines: boolean }} options
 */
export async function enroll(db, request, options) {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await decide(client, request, options);
    await client.query(result.error ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    // Two enrollments of the same new name at once: the second finds the name taken when it inserts. A key another
    // pending or active name holds is refused by its own index.
    if (err?.code === '23505') return refused('name_taken', err.constraint === KEY_INDEX ? 'key_taken' : 'name_taken');
    throw err;
  } finally {
    client.release(broken ? true : undefined);
  }
}

/**
 * The route: POST /v1/enroll. Answers 200 { machineId, name, pool, status }, or the protocol's refusal (400
 * invalid_message naming the first wrong field, 413 too_large, 403 token_invalid, 400 proof_invalid, 409 name_taken,
 * 410 machine_revoked). The body is read up to ENROLL_LIMITS.maxBodyBytes (16 KiB) before it is parsed: a caller with
 * no identity yet cannot make RPA Control hold more of its request than an enrollment needs.
 * An address with too many refused enrollments is answered 429 rate_limited first (ENROLL_REFUSALS).
 * @param {{ pool: { connect(): Promise<any> }, config: { publicHosts: readonly string[], approveNewMachines?: boolean },
 *   log: { info: Function }, now?: () => number }} options
 */
export function enrollRoute({ pool, config, log, now = Date.now }) {
  const options = { audiences: audiences(config.publicHosts), approveNewMachines: config.approveNewMachines === true };
  const refusals = createAddressLimit({ limit: ENROLL_REFUSALS.limit, windowMs: ENROLL_REFUSALS.windowMs, now });
  return async (req, res, ctx) => {
    const wait = refusals.blockedFor(ctx.address);
    if (wait > 0) {
      // The body is not read: the connection is closed after the answer.
      res.shouldKeepAlive = false;
      return ctx.error(CONTROL_ERRORS.rate_limited.http, 'rate_limited', ENROLL_MESSAGES.rate_limited, { 'Retry-After': String(wait) });
    }
    const refuse = (status, code, message) => {
      refusals.note(ctx.address);
      return ctx.error(status, code, message);
    };
    const bytes = await readBody(req, ENROLL_LIMITS.maxBodyBytes);
    if (bytes === undefined) return refuse(CONTROL_ERRORS.too_large.http, 'too_large', ENROLL_MESSAGES.too_large);
    const text = utf8(bytes);
    let request;
    try {
      if (text === undefined) throw new ControlProtocolError('invalid_message', '$');
      request = parseEnrollRequest(text);
    } catch (err) {
      if (!(err instanceof ControlProtocolError)) throw err;
      const where = err.field === '$'
        ? (err.code === 'too_large' ? 'the body is too large' : 'the body is not a JSON object')
        : `the field ${err.field} is ${err.code === 'too_large' ? 'too large' : 'missing or not valid'}`;
      return refuse(CONTROL_ERRORS[err.code].http, err.code, `The enrollment request is not valid: ${where}.`);
    }
    const result = await enroll(pool, request, options);
    if (result.error) return refuse(CONTROL_ERRORS[result.error].http, result.error, ENROLL_MESSAGES[result.message]);
    log.info('machine enrolled', { machineId: result.answer.machineId, pool: result.answer.pool, status: result.answer.status, outcome: result.outcome });
    return ctx.json(200, result.answer);
  };
}
