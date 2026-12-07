// The work queues as the RPA node and the RPA Queue Trigger use them (docs/reference/rpa-control-protocol.md,
// "Work queues"): add, claim, complete, extend and defer, each a POST with the client key of the queue credential, and
// the read of one item, a GET with it.
// RPA Queue serves the work queues, with the RPA Queue credential. Its texts name the service the endpoint's credential
// names (serviceOf).
//
// Every request goes through control.ts send(): to the address the client key is bound to (rpaControlConfig) and nowhere
// else, with no proxy, no redirect followed and TLS verified. Every body is checked with the protocol's own parsers
// before it is sent (a read's path and query with the service's own read parser), and every answer with them after (a
// read's with the protocol's formats). What a failure says holds the queue, the item's id and the
// service's code, never a payload, a result, an error text, the client key or any other text of an answer.
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IDataObject } from 'n8n-workflow';
import { ConfigError } from './config.js';
import {
  attempt, codeOf, controlKeyRefused, getWhileNotLeader, pinnedLookup, RPA_CONTROL, RPA_CONTROL_LEADER_WAIT_MS, rpaControlReplicasChanging, send, serviceOf, unreachable,
  type Answer, type ControlProtocol, type QueueAddItem, type QueueItem, type QueueItemState, type RpaControlCheckOptions, type RpaControlEndpoint, type RpaService,
} from './control.js';

export type { QueueAddItem, QueueItem, QueueItemState } from './control.js';

/** How long a request waits for its whole answer (a claim: its wait, plus this). */
export const QUEUE_REQUEST_TIMEOUT_MS = 15_000;
/** An add of up to 16 MiB gets longer. */
export const QUEUE_ADD_TIMEOUT_MS = 60_000;
/** How often a complete or an extend is sent in all when its answer is lost (the contract lets both be sent again). */
export const QUEUE_RESEND_TRIES = 3;
/**
 * The most of an add, complete, extend, defer or read answer read: they are small. A read with its payload holds at
 * most a payload and a result of 256 KiB each and an error text of 8,192 characters.
 */
const MAX_ITEM_ANSWER_BYTES = 1024 * 1024;

/** The codes of the node's own (beside RPA Control's): no answer, an answer that is not RPA Control's, an unknown outcome. */
export const QUEUE_NODE_CODES = Object.freeze({ unreachable: 'unreachable', notRpaControl: 'not_rpa_control', outcomeUnknown: 'outcome_unknown' });

/**
 * A queue request that did not do what it asked. `code` is the service's code (lock_lost, forbidden, rate_limited, …) or
 * one of QUEUE_NODE_CODES. `transient`: waiting and asking again may help (a 5xx, a 429, no answer); a trigger then
 * polls again, an operation reports it. The message holds no value of an answer.
 */
export class QueueError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly transient: boolean,
    readonly retryAfterSeconds?: number,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'QueueError';
  }
}

/** The operations that send an item's lock token, as the node names them. */
export type LockOperation = 'Complete Queue Item' | 'Extend Queue Item Lock' | 'Defer Queue Item';
/** What a lock_lost means and what to do, as the node says it (a person reads it). `op` is the operation that got it. */
export const lockLost = (id: string, op: LockOperation, s: RpaService = RPA_CONTROL) =>
  `${s.name} no longer holds queue item ${id} for this workflow (lock_lost): the lock token is not the item's, the item was completed with another outcome, claimed again or decided by a person, or its lock ran out before this ${op} reached ${s.name}. Do not run its work again from this execution: check the item in ${s.name}, where a person decides an item in review.`;
export const lockLostQueueGuidance = (s: RpaService) =>
  `Do not run this item's work again: ${s.name} may have handed it to a person (review) or to another claimer. Check it in ${s.name}. If it happens often, choose a longer Lock Time, or extend the lock while the bot runs (Extend Queue Item Lock).`;
export const LOCK_LOST_QUEUE_GUIDANCE = lockLostQueueGuidance(RPA_CONTROL);

const queueForbidden = (at: string, queue: string, s: RpaService) =>
  `${s.name} at ${at} refused queue ${queue} (forbidden): the client key does not name this queue, or the queue does not exist. Ask an ${s.name} administrator to add the queue to the key's list of queues.`;
const noQueues = (at: string, s: RpaService) =>
  `${s.name} at ${at} has no work queues (not_found): it is older than this node. Update ${s.name} to the version of this node's package.`;
/** A read by id refused 403 forbidden: only an audit key or a read-only key is (an item of another queue is not_found). */
const readKeyForbidden = (at: string, s: RpaService) =>
  `${s.name} at ${at} refused the client key (forbidden): it is an audit key or a read-only key. Use a client key that names the item's queue.`;
/** What is said of a read answered 404 not_found: the service answers an item of a queue the key does not name alike. */
export const noSuchQueueItem = (at: string, by: QueueItemLookup, s: RpaService = RPA_CONTROL) =>
  'id' in by
    ? `${s.name} at ${at} has no queue item ${by.id} in the queues the client key names (not_found).`
    : `${s.name} at ${at} has no item with this reference in queue ${by.queue} (not_found).`;
const notControlAnswer = (at: string, s: RpaService) =>
  `The service at ${at} did not answer as ${s.name} (no redirect is followed): is the ${s.name} URL of the credential ${s.name}'s own address?`;
const mismatch = (at: string, code: string, s: RpaService) =>
  `${s.name} at ${at} did not take the request (${code}): this node and ${s.name} may be versions that do not match. Update them to the same version.`;

/** Where to send and with what: the endpoint (its key bound to its address), the protocol module, and the test seams. */
export interface QueueClient {
  endpoint: RpaControlEndpoint;
  protocol: ControlProtocol;
  /** Tests give their own clock and resolver (control.ts RpaControlCheckOptions). */
  options?: RpaControlCheckOptions;
}

/** A ControlProtocolError of a parser as a ConfigError naming the field (never its value); anything else as it is. */
function refused(error: unknown, label: (field: string, code: string) => string): never {
  const e = error as { code?: unknown; field?: unknown };
  if (typeof e?.code === 'string' && typeof e?.field === 'string') throw new ConfigError(label(e.field, e.code));
  throw error;
}

/** What is wrong with a field of a body the node built, in the node's own words (the parameter's name). */
export function fieldProblem(field: string, code: string): string {
  const name = field.replace(/^items\.\d+\./, '');
  const big = code === 'too_large';
  switch (name) {
    case 'queue': return 'Queue must be a queue name: 1 to 63 letters, digits, dots, underscores or hyphens, starting with a letter or digit.';
    case 'item': return "Item ID must be the id of a queue item (1 to 64 letters, digits, underscores or hyphens): map it from the item the RPA Queue Trigger or Get Next Queue Item gave.";
    case 'lockToken': return 'Lock Token must be the lockToken of the item the RPA Queue Trigger or Get Next Queue Item gave (1 to 128 letters, digits, underscores or hyphens).';
    case 'payload': return big ? 'Payload is larger than 262,144 bytes as JSON text: keep large data elsewhere and put where to find it in the payload.' : 'Payload must be a JSON object, with no U+0000 character in it.';
    case 'result': return big ? 'Result is larger than 262,144 bytes as JSON text.' : 'Result must be a JSON object, with no U+0000 character in it.';
    case 'reference': return 'Reference must be 1 to 256 characters, with no control character and no line or paragraph separator.';
    case 'priority': return 'Priority must be a whole number from 0 to 100.';
    case 'deferUntil': case 'until': return 'Defer Until must be a date and time.';
    case 'lockSeconds': return 'Lock Time must be a whole number of seconds from 30 to 3,600.';
    case 'max': return 'Max Items must be a whole number from 1 to 50.';
    case 'limit': return 'Items at Once must be a whole number from 1 to 100.';
    default: return `${field} is not valid (${code}).`;
  }
}

/** Checks a body with RPA Control's parser before it is sent: a ConfigError names the field. */
function checked(parse: (text: string) => unknown, body: unknown): string {
  const text = JSON.stringify(body);
  const problem = parserProblem(() => parse(text));
  if (problem !== undefined) refused(problem, fieldProblem);
  return text;
}

/** A path from the protocol's builders: a ConfigError names the queue or the item when it is not one. */
function pathOf(build: () => string): string {
  let path = '';
  const problem = parserProblem(() => {
    path = build();
  });
  if (problem !== undefined) refused(problem, fieldProblem);
  return path;
}

/** What fn threw, or undefined when it returned. */
function parserProblem(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error ?? new Error('refused');
  }
}

/**
 * What fn gave, or what it threw. Errors are thrown after the catch block, never in it (the community lint reads every
 * throw in a catch as an error n8n should wrap).
 */
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** A request that got no answer, said as one whose outcome is not known (`sentence` says what may have happened). */
function lostAnswer(error: unknown, sentence: string): unknown {
  return error instanceof QueueError && error.code === QUEUE_NODE_CODES.unreachable
    ? new QueueError(QUEUE_NODE_CODES.outcomeUnknown, `${error.message} ${sentence}`, false)
    : error;
}

/** The whole seconds of an answer's Retry-After, as the protocol reads it. */
function retryAfterOf(answer: Answer, protocol: ControlProtocol): number | undefined {
  return answer.retryAfter === undefined ? undefined : protocol.retryAfterSeconds([answer.retryAfter]) ?? undefined;
}

/** What a request is about, for what its failure says: the queue or the item, the operation that holds a lock, or the read of one item. */
interface About { queue?: string; id?: string; op?: LockOperation; read?: QueueItemLookup }

/** A refusal (any answer but 200) as a QueueError: the service's code when it sent one, else the status's class. */
function refusal(answer: Answer, code: string | undefined, c: QueueClient, what: About): QueueError {
  const at = c.endpoint.origin;
  const s = serviceOf(c.endpoint);
  const status = answer.status;
  const retry = retryAfterOf(answer, c.protocol);
  if (code === 'lock_lost') return new QueueError(code, lockLost(what.id ?? '', what.op ?? 'Complete Queue Item', s), false, undefined, status);
  if (code === 'forbidden') return new QueueError(code, what.read && 'id' in what.read ? readKeyForbidden(at, s) : queueForbidden(at, what.queue ?? '', s), false, undefined, status);
  if (code === 'unauthorized') return new QueueError(code, controlKeyRefused(at, s), false, undefined, status);
  if (code === 'not_leader') return new QueueError(code, rpaControlReplicasChanging(at, s), true, retry, status);
  if (code === 'rate_limited') return new QueueError(code, `${s.name} at ${at} holds as many claims of this client key as it allows (rate_limited): one key serves about 100 published queue triggers. Try again shortly, or give some workflows another client key.`, true, retry, status);
  if (code === 'internal_error') return new QueueError(code, `${s.name} at ${at} failed inside (internal_error): try again; if it stays, ${s.name}'s log says why.`, true, retry, status);
  if (code === 'invalid_message' || code === 'too_large') return new QueueError(code, mismatch(at, code, s), false, undefined, status);
  if (code) return new QueueError(code, `${s.name} at ${at} answered ${code}: try again, and if it stays, ${s.name}'s log says why.`, status >= 500 || status === 429, retry, status);
  // A read's 404 not_found: no such item (the node sends only paths the read parser reads). Else the listener's own 404
  // for a path it does not serve: a service without work queues.
  if (status === 404 && attempt(() => (JSON.parse(answer.body) as { error?: unknown }).error) === 'not_found') {
    return new QueueError('not_found', what.read ? noSuchQueueItem(at, what.read, s) : noQueues(at, s), false, undefined, status);
  }
  // Not one of RPA Control's answers (a proxy's page, a redirect): by the status's class; a 3xx is never followed.
  const transient = status >= 500 || status === 429;
  return new QueueError(QUEUE_NODE_CODES.notRpaControl, transient ? `${notControlAnswer(at, s)} It answered with a server error; trying again.` : notControlAnswer(at, s), transient, retry, status);
}

/**
 * A request answered 200, or a QueueError: a POST with its JSON body, or a GET (a read) when there is none. 503
 * not_leader is asked again within control.ts's wait for a leader (getWhileNotLeader), which `signal` ends at once;
 * `oneTry` (the trigger's claim, which its loop asks again by the same rule) sends it once.
 */
async function post(c: QueueClient, path: string, body: string | undefined, o: { timeoutMs: number; maxBytes: number; signal?: AbortSignal; oneTry?: boolean; what: About }): Promise<string> {
  const lookup = pinnedLookup(c.options?.resolve ?? ((host) => dnsLookup(host)));
  const headers = { Authorization: `Bearer ${c.endpoint.clientKey}`, Accept: 'application/json' };
  const method = body === undefined ? 'GET' : 'POST';
  const once = () => send(c.endpoint, { method, path, headers, ...(body === undefined ? {} : { body }), timeoutMs: o.timeoutMs, lookup, maxBytes: o.maxBytes, ...(o.signal ? { signal: o.signal } : {}) });
  const waited = await settle(async () => (o.oneTry ? { answer: await once(), leaderless: false } : await getWhileNotLeader(once, c.protocol, c.options ?? {}, o.signal)));
  if (!waited.ok) throw new QueueError(QUEUE_NODE_CODES.unreachable, unreachable(waited.error, c.endpoint.origin, serviceOf(c.endpoint)), true);
  const { answer } = waited.value;
  if (answer.status === 200) return answer.body;
  throw refusal(answer, codeOf(answer.body, c.protocol), c, o.what);
}

/** An answer of 200 read with the protocol's parser, or a QueueError (not the service's answer). */
function parsed<T extends object>(c: QueueClient, parse: (text: string) => T, body: string): T {
  const value = attempt(() => parse(body));
  if (value === undefined) throw new QueueError(QUEUE_NODE_CODES.notRpaControl, notControlAnswer(c.endpoint.origin, serviceOf(c.endpoint)), false, undefined, 200);
  return value;
}

/** Checks one item of an add, and its queue's name, before it is sent: a ConfigError names the field. */
export function checkQueueAddItem(c: QueueClient, queue: string, item: QueueAddItem): void {
  pathOf(() => c.protocol.queue.queuePath(queue, 'items'));
  checked(c.protocol.queue.parseAdd, { items: [item] });
}

/**
 * Adds 1 to 100 items to a queue in one request (one transaction in the service). Never sent again after a lost answer:
 * without references, a second add would add the items twice (with them, it would skip them, but the node cannot tell).
 */
export async function addQueueItems(c: QueueClient, queue: string, items: QueueAddItem[]): Promise<{ added: { index: number; id: string }[]; skipped: { index: number; reference: string; id: string }[] }> {
  const path = pathOf(() => c.protocol.queue.queuePath(queue, 'items'));
  const body = checked(c.protocol.queue.parseAdd, { items });
  const sent = await settle(() => post(c, path, body, { timeoutMs: QUEUE_ADD_TIMEOUT_MS, maxBytes: MAX_ITEM_ANSWER_BYTES, what: { queue } }));
  if (!sent.ok) throw lostAnswer(sent.error, 'The items may have been added or not. With a Reference on each item, adding them again skips the ones that were added.');
  return parsed(c, c.protocol.queue.parseAddAnswer, sent.value);
}

/** What a claim asks for (the protocol's names). */
export interface QueueClaim { max: number; waitMs: number; lockSeconds: number; watcher: string; limit: number; peek?: boolean }

/**
 * Claims (or with `peek`, only reads) up to `max` items. Sent once: the items a claim took whose answer was lost go to
 * review when their lock runs out (a 503 not_leader took nothing, and is asked again). `signal` ends a waiting claim at
 * once (a trigger that stops), and makes the claim one try: the trigger asks again by itself, by the same rule for
 * not_leader.
 */
export async function claimQueueItems(c: QueueClient, queue: string, claim: QueueClaim, signal?: AbortSignal): Promise<QueueItem[]> {
  const path = pathOf(() => c.protocol.queue.queuePath(queue, 'next'));
  const body = checked(c.protocol.queue.parseClaim, claim);
  const maxBytes = c.protocol.queue.limits.maxClaimAnswerBytes + 1024;
  const text = await post(c, path, body, { timeoutMs: claim.waitMs + QUEUE_REQUEST_TIMEOUT_MS, maxBytes, ...(signal ? { signal, oneTry: true } : {}), what: { queue } });
  return parsed(c, c.protocol.queue.parseClaimAnswer, text).items;
}

/** How a claimer completes an item (the protocol's names). */
export interface QueueComplete { lockToken: string; outcome: 'done' | 'business' | 'system'; result?: Record<string, unknown>; error?: string; submitted?: boolean }

/**
 * Sends a request for an item that RPA Control lets be sent again (complete, extend). After a lost answer: again, up to
 * QUEUE_RESEND_TRIES tries in all with the protocol's backoff between, then outcome_unknown (`unknown` says it). After a
 * transient answer (a 5xx, RPA Control's or a proxy's, and a not_leader that outlasted its own wait; not a 429): again
 * with the protocol's backoff and the answer's Retry-After as its floor, while that wait ends within
 * RPA_CONTROL_LEADER_WAIT_MS of the first try, then that answer's error as it is. Any other refusal is thrown at once.
 * `repeatLockLost`, when given, is what a lock_lost answered to a repeat says instead (as outcome_unknown): the first
 * send may have been recorded and the item gone on since. `signal`, when given, ends the request and every wait at once,
 * and nothing is sent again after it.
 */
async function resent(
  c: QueueClient, id: string, op: LockOperation, path: string, body: string, unknown: string, o: { repeatLockLost?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const { repeatLockLost, signal } = o;
  const { sleep = (ms: number) => waitFor(ms, signal), random = Math.random, now = Date.now } = c.options ?? {};
  const started = now();
  let lost = 0;
  let answered = 0;
  for (let sends = 1; ; sends++) {
    const sent = await settle(() => post(c, path, body, { timeoutMs: QUEUE_REQUEST_TIMEOUT_MS, maxBytes: MAX_ITEM_ANSWER_BYTES, ...(signal ? { signal } : {}), what: { id, op } }));
    if (sent.ok) return sent.value;
    if (signal?.aborted) throw sent.error;
    const e = sent.error instanceof QueueError ? sent.error : undefined;
    if (e?.code === QUEUE_NODE_CODES.unreachable) {
      lost++;
      if (lost >= QUEUE_RESEND_TRIES) throw lostAnswer(sent.error, unknown);
      await sleep(c.protocol.reconnectDelayMs({ action: 'retry', attempt: lost - 1, random: random() }));
      continue;
    }
    if (sends > 1 && e?.code === 'lock_lost' && repeatLockLost !== undefined) {
      throw new QueueError(QUEUE_NODE_CODES.outcomeUnknown, repeatLockLost, false);
    }
    if (!e?.transient || e.code === 'rate_limited') throw sent.error;
    const asked = e.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: e.retryAfterSeconds };
    const wait = c.protocol.reconnectDelayMs({ action: 'retry', attempt: answered++, ...asked, random: random() });
    if (now() - started + wait > RPA_CONTROL_LEADER_WAIT_MS) throw sent.error;
    await sleep(wait);
  }
}

/**
 * Completes an item. Sent again after a lost answer or a server error: RPA Control answers a repeat with the same lock
 * token and outcome with the item as it is, so a 200 means the outcome was applied once. While the item keeps that
 * token, that is; an outcome that gave the item back for another attempt lets it be claimed again with a new token, and
 * a repeat after that is lock_lost though this complete was recorded: so a lock_lost to a repeat is outcome_unknown.
 */
export async function completeQueueItem(c: QueueClient, id: string, complete: QueueComplete): Promise<QueueItemState> {
  const path = pathOf(() => c.protocol.queue.itemPath(id, 'complete'));
  const body = checked(c.protocol.queue.parseComplete, complete);
  const n = serviceOf(c.endpoint).name;
  const unknown = `${n} did not answer ${QUEUE_RESEND_TRIES} tries to complete queue item ${id}, so it may or may not have recorded the outcome. Do not run the item's work again: if nothing was recorded, the item goes to review when its lock runs out.`;
  const repeatLockLost = `${n} answered lock_lost when the complete of queue item ${id} was sent again after its first answer was lost or a server error: the first send may have recorded the outcome, and the item may since have gone on to another attempt or another claimer. Do not run the item's work again: the item's state in ${n} says which (the Queues page of ${n}'s console, or List Review Items when it is in review).`;
  return parsed(c, c.protocol.queue.parseItemAnswer, await resent(c, id, 'Complete Queue Item', path, body, unknown, { repeatLockLost }));
}

/** A wait that ends early, at once, when `signal` aborts. */
function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** The path and the body of an extend, checked before anything is sent: a ConfigError names the item or the lock token. */
function extendRequest(c: QueueClient, id: string, lockToken: string, lockSeconds: number): { path: string; body: string } {
  return { path: pathOf(() => c.protocol.queue.itemPath(id, 'extend')), body: checked(c.protocol.queue.parseExtend, { lockToken, lockSeconds }) };
}

/** Checks an extend as extendQueueItem would send it, sending nothing: a ConfigError names the item or the lock token. */
export function checkExtend(c: QueueClient, id: string, lockToken: string, lockSeconds: number): void {
  extendRequest(c, id, lockToken, lockSeconds);
}

/**
 * Lengthens an item's lock: it then runs lockSeconds from the service's clock (at most the queue's lock setting). Sent
 * again as a complete is: a repeat only sets the lock again. A lock_lost, to a repeat as well, means the lock is gone.
 * `signal`, when given, ends the request and its waits at once (a run whose execution was stopped).
 */
export async function extendQueueItem(c: QueueClient, id: string, lockToken: string, lockSeconds: number, signal?: AbortSignal): Promise<QueueItemState> {
  const { path, body } = extendRequest(c, id, lockToken, lockSeconds);
  const unknown = `${serviceOf(c.endpoint).name} did not answer ${QUEUE_RESEND_TRIES} tries to extend the lock of queue item ${id}: its lock may run out at the time the item says.`;
  return parsed(c, c.protocol.queue.parseItemAnswer, await resent(c, id, 'Extend Queue Item Lock', path, body, unknown, signal ? { signal } : {}));
}

/**
 * Gives an item back, not to be claimed before `until`; with maxDeferrals, RPA Control puts it in review instead once it
 * was deferred that often (the answer's status says which). Sent once (a defer sent again after it was applied is
 * lock_lost), but asked again after a 503 not_leader, which applied nothing. `signal`, when given, ends the request and
 * its wait for a leader at once (a trigger that gives items back as it stops).
 */
export async function deferQueueItem(c: QueueClient, id: string, lockToken: string, until: string, maxDeferrals?: number, signal?: AbortSignal): Promise<QueueItemState> {
  const path = pathOf(() => c.protocol.queue.itemPath(id, 'defer'));
  const body = checked(c.protocol.queue.parseDefer, { lockToken, until, ...(maxDeferrals !== undefined ? { maxDeferrals } : {}) });
  const sent = await settle(() => post(c, path, body, { timeoutMs: QUEUE_REQUEST_TIMEOUT_MS, maxBytes: MAX_ITEM_ANSWER_BYTES, ...(signal ? { signal } : {}), what: { id, op: 'Defer Queue Item' } }));
  if (!sent.ok) throw lostAnswer(sent.error, `Queue item ${id} may have been deferred or not; if not, it goes to review when its lock runs out.`);
  return parsed(c, c.protocol.queue.parseItemAnswer, sent.value);
}

/** How Get Queue Item finds an item: by the id an add answered, or by its reference in a queue. */
export type QueueItemLookup = { id: string } | { queue: string; reference: string };

/**
 * One item as RPA Queue answers a read of it (docs/reference/rpa-control-protocol.md, "Reading one item"): never its lock
 * token, and its payload only when it was asked for. `status`, `failureKind` and `reason` are kept as the service says
 * them.
 */
export type QueueItemRecord = QueueItemState & {
  queue: string; reference?: string; final: boolean; reason?: string; createdAt: string; updatedAt: string; result?: unknown; error?: string; payload?: unknown;
};

/**
 * The path and query of a read, checked with the service's own read parser before anything is sent: a ConfigError names
 * the item, the queue or the reference when the service would refuse it. The reference is escaped as
 * encodeURIComponent does (a space is %20, never +); the queue name is a name of the protocol's format, as on an add.
 */
function readTarget(c: QueueClient, by: QueueItemLookup, payload: boolean): string {
  const flag = payload ? 'payload=true' : '';
  if ('id' in by) {
    const path = `/v1/items/${by.id}`;
    const read = attempt(() => c.protocol.queue.parseItemRead(path, flag));
    if (!read || !('id' in read) || read.id !== by.id) throw new ConfigError(fieldProblem('item', 'invalid_message'));
    return flag ? `${path}?${flag}` : path;
  }
  const path = pathOf(() => c.protocol.queue.queuePath(by.queue, 'items'));
  // encodeURIComponent throws on a lone surrogate, which no reference holds.
  const escaped = attempt(() => encodeURIComponent(by.reference));
  const query = escaped === undefined ? undefined : `reference=${escaped}${flag ? `&${flag}` : ''}`;
  const read = query === undefined ? undefined : attempt(() => c.protocol.queue.parseItemRead(path, query));
  if (!read || !('reference' in read) || read.reference !== by.reference) throw new ConfigError(fieldProblem('reference', 'invalid_message'));
  return `${path}?${query}`;
}

/**
 * A read's answer as the record, or undefined when it is not one: every field checked with the protocol's formats, only
 * the fields of the answer kept, in its order. The item must be the one asked for (its id, or its reference), and
 * hold a payload exactly when one was asked for (one sent unasked is dropped).
 */
function itemRecordOf(text: string, p: ControlProtocol, by: QueueItemLookup, withPayload: boolean): QueueItemRecord | undefined {
  const parsed = attempt(() => JSON.parse(text) as unknown);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const r = parsed as Record<string, unknown>;
  const has = (name: string) => Object.hasOwn(r, name);
  const is = (format: string) => (v: unknown) => p.queue.matchesFormat(format, v);
  const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const isReference = (v: unknown) => typeof v === 'string' && [...v].length >= 1 && [...v].length <= p.queue.limits.maxReferenceChars;
  const required: [string, (v: unknown) => boolean][] = [
    ['id', is('queueItemId')], ['queue', is('name')], ['status', is('queueEnumValue')], ['final', (v) => typeof v === 'boolean'], ['attempt', count],
    ['deferrals', count], ['createdAt', is('time')], ['updatedAt', is('time')],
  ];
  const optional: [string, (v: unknown) => boolean][] = [
    ['reference', isReference], ['failureKind', is('queueEnumValue')], ['reason', is('queueEnumValue')], ['lockedUntil', is('time')], ['deferUntil', is('time')],
    ['error', (v) => typeof v === 'string'],
  ];
  if (required.some(([name, ok]) => !has(name) || !ok(r[name])) || optional.some(([name, ok]) => has(name) && !ok(r[name]))) return undefined;
  if ('id' in by ? r.id !== by.id : r.reference !== by.reference) return undefined;
  if (withPayload && !has('payload')) return undefined;
  const kept = (name: string) => (has(name) ? { [name]: r[name] } : {});
  return {
    id: r.id, queue: r.queue, ...kept('reference'), status: r.status, final: r.final, attempt: r.attempt, deferrals: r.deferrals, ...kept('failureKind'),
    ...kept('reason'), createdAt: r.createdAt, updatedAt: r.updatedAt, ...kept('lockedUntil'), ...kept('deferUntil'), ...kept('result'), ...kept('error'),
    ...(withPayload ? { payload: r.payload } : {}),
  } as QueueItemRecord;
}

/**
 * One item as RPA Queue has it now, by its id or by its reference in a queue, with its payload only when `o.payload` is
 * true (RPA Queue records such a read in its audit trail). A GET that changes nothing: asked again after a 503
 * not_leader, as the other requests are; a read whose answer was lost fails unreachable. No such item, and an item of a
 * queue the key does not name, is not_found; by reference, a queue the key does not name is forbidden, as an add there.
 */
export async function getQueueItem(c: QueueClient, by: QueueItemLookup, o: { payload?: boolean } = {}): Promise<QueueItemRecord> {
  const payload = o.payload === true;
  const target = readTarget(c, by, payload);
  const what: About = 'id' in by ? { id: by.id, read: by } : { queue: by.queue, read: by };
  const text = await post(c, target, undefined, { timeoutMs: QUEUE_REQUEST_TIMEOUT_MS, maxBytes: MAX_ITEM_ANSWER_BYTES, what });
  return parsed(c, (body) => {
    const record = itemRecordOf(body, c.protocol, by, payload);
    if (!record) throw new Error('not an item');
    return record;
  }, text);
}

/**
 * The watcher of a claimer: the workflow's id and the node's id, `<workflow>:<node>`, in the protocol's watcher format
 * (other characters become _, at most 128). The same node of the same workflow is the same watcher on every main.
 */
export function watcherOf(workflowId: string | undefined, nodeId: string | undefined): string {
  const clean = (v: string | undefined, fallback: string) => (v && v.length ? v : fallback).replace(/[^A-Za-z0-9_.:-]/g, '_');
  return `${clean(workflowId, 'unsaved')}:${clean(nodeId, 'node')}`.slice(0, 128);
}

/**
 * A claimed or peeked item as an n8n item's json: the queue it came from, then the protocol's fields, deferrals (how
 * often the item was deferred) after the attempt.
 */
export function queueItemJson(queue: string, item: QueueItem, peeked = false): IDataObject {
  return {
    id: item.id, queue, reference: item.reference ?? null, attempt: item.attempt,
    deferrals: item.deferrals,
    ...(item.lockToken !== undefined ? { lockToken: item.lockToken, lockedUntil: item.lockedUntil, lockSeconds: item.lockSeconds } : {}),
    ...(peeked ? { peeked: true } : {}),
    payload: item.payload as IDataObject,
  };
}
