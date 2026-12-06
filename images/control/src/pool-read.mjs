// RPA Queue follows the machines of the Windows pools its queues feed. A pool's limit on runs at once is a number a
// person set; RPA Queue does not know by itself whether the pool's machines are on. With RPA Control's address
// (config.mjs poolReadSettings: CONTROL_URL, CONTROL_KEY_FILE, CONTROL_CA_FILE) the replica that leads asks RPA
// Control's GET /v1/pools with a read-only client key, and a claim hands out an item of a pool's queue only while the
// items in progress across its queues are fewer than what the pool's machines can take now (queues.mjs placesOf):
//
//   places = min(limit, online - max(0, (online - free) + runsWaiting - inProgress))
//
// online, free and runsWaiting are the pool's in the last answer, inProgress the items in progress across the queues
// that feed it. The inner term is the work on the pool's machines that did not come from these queues; an item handed
// out whose run has not reached a machine yet makes it negative, so it is floored at 0. Without the settings a pool has
// its limit alone, exactly as before, and the browser service always does.
//
// Fail closed. A followed pool takes no run (0 places) unless it has a good answer that is at most
// QUEUE_POOL_READ.freshMs old (from when it was asked for) and names the pool. A read that ends unreachable does not
// replace a good answer still that fresh: RPA Control runs as two replicas behind one address, and the one that does not
// lead answers 503, so about half of the reads can fail while the pool's numbers are known. Every other outcome replaces
// the answer at once. Each other state has its own sentence for a person (STATE_TEXTS): waiting (this replica has led
// for less than one answer), unreachable (no answer, or none in time, or a 429 or 5xx, and no good answer that fresh),
// refused (401 or 403, or an answer for a key that is not read-only: the key), not_in_answer (the key does not name the
// pool, or no machine is enrolled in it) and unreadable (a redirect, another status, or an answer that is not what RPA
// Control sends). A lower number never stops a run in progress: the claim only hands out nothing more.
//
// Least privilege: RPA Queue takes a read-only key only. RPA Control answers GET /v1/pools for a full client key of the
// pool too (a tool of the operator's may read capacity with either), and says in the answer whether the key that asked
// is read-only (readOnly). An answer for any other key is refused (key_not_read_only), with its own sentence
// (KEY_NOT_READ_ONLY_TEXT), so RPA Queue never holds a key that could open runs on the pool's machines without saying so.
//
// The read: only on the replica that leads (leader.mjs subscribe), from when it starts to lead until it stops, and not
// after the stop (close). One request at a time, every intervalMs after the last one ended (retryMs after one that
// ended unreachable, so a good answer is had again well within freshMs), each ended after
// requestTimeoutMs, with no redirect followed, no proxy and no connection kept (agent: false), TLS 1.2 or later verified
// against the public CAs or, with CONTROL_CA_FILE, against that CA alone, at most maxAnswerBytes read, and a strict
// read of the answer (a count that is not a whole number from 0 up, or more free machines than online ones, makes the
// whole answer unreadable). The last answer is kept in memory, so a claim reads it under its database lock without a
// network call.
//
// What a person sees. One log line when a pool's state changes (not one per read), with what the queues feed, the state
// and, for a failure, a code (ETIMEDOUT, HTTP 401, EFBIG, invalid_answer): never the key, an error text or the answer.
// When what a pool can take may have risen (it was answered and its machines online, or its free machines less its runs
// waiting, went up), the claims waiting on its queues are woken (onRise), so a machine that comes back takes the next
// item within one interval.
import { request as httpsRequest } from 'node:https';
import { QUEUE_POOL_READ } from '../protocol/limits.mjs';
import { matchesFormat } from '../protocol/messages.mjs';
import { foldName } from './names.mjs';
import { ROLES } from './role.mjs';
import { POOL_PREFIX } from './targets.mjs';

const CONTROL = ROLES.control.product;
const QUEUE = ROLES.queue.product;
const P = ROLES.queue.settingsPrefix;

/** A pool's state, and the sentence a person reads for each but answered (not_followed: the limit alone counts). */
export const STATE_TEXTS = Object.freeze({
  not_followed: `${QUEUE} does not follow this pool's machines (${P}CONTROL_URL is not set): its limit on runs at once alone counts.`,
  waiting: `${QUEUE} has not had an answer from ${CONTROL} yet since this replica began to lead: nothing is handed out to this pool until the first answer.`,
  unreachable: `${CONTROL} cannot be reached or did not answer in time: nothing is handed out to this pool until it answers.`,
  refused: `${CONTROL} refused the key in ${P}CONTROL_KEY_FILE: nothing is handed out to this pool until that file holds a read-only key for it that ${CONTROL} accepts.`,
  not_in_answer: `${CONTROL}'s answer has no such pool: the key does not name it, or no machine is enrolled in it. Nothing is handed out to this pool.`,
  unreadable: `${CONTROL}'s answer cannot be read: nothing is handed out to this pool until it can.`,
});
/** The sentence for refused when the answer was for a key that is not read-only (reason key_not_read_only). */
export const KEY_NOT_READ_ONLY_TEXT = `The key in ${P}CONTROL_KEY_FILE is not a read-only key, and ${QUEUE} takes a read-only key only: nothing is handed out to this pool until that file holds one made with control key create --read-only --pools <names>.`;
/** The states a followed pool can be in. */
export const POOL_STATES = Object.freeze(['answered', 'waiting', 'unreachable', 'refused', 'not_in_answer', 'unreadable']);

/** The pool a target's name (as stored: browser, pool:<name>) names, or undefined for the browser service. */
export const poolOf = (target) => (typeof target === 'string' && target.startsWith(POOL_PREFIX) ? target.slice(POOL_PREFIX.length) : undefined);

/**
 * What a pool's machines can take now, by the rule above, from its entry of the answer ({ online, free, runsWaiting })
 * and the items in progress across the queues that feed it. Never below 0.
 */
export function placesBy({ online, free, runsWaiting }, inProgress) {
  const other = Math.max(0, online - free + runsWaiting - inProgress);
  return Math.max(0, online - other);
}

const whole = (v) => Number.isSafeInteger(v) && v >= 0;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const UTF8 = new TextDecoder('utf-8', { fatal: true });
/** The outcome of an answer that is not what RPA Control sends. */
const UNREADABLE = Object.freeze({ state: 'unreadable', reason: 'invalid_answer' });
/** The outcome of a well-formed answer for a key that is not read-only, and its log line. */
const NOT_READ_ONLY = Object.freeze({ state: 'refused', reason: 'key_not_read_only' });
const NOT_READ_ONLY_LINE = `the machines of a pool the work queues feed cannot be followed: the key in ${P}CONTROL_KEY_FILE is not a read-only key (control key create --read-only --pools <names> makes one), and nothing is handed out to it`;

/**
 * The strict read of GET /v1/pools' answer ({"readOnly": true, "pools": [{ pool, online, free, runsWaiting, ... }]}):
 * { state: answered, pools: folded pool name -> { pool, online, free, runsWaiting } }, the unreadable outcome, or
 * refused (key_not_read_only) for a well-formed answer whose readOnly is not true. Unreadable as a whole: text that is
 * not UTF-8 JSON, no pools list, an entry that is not an object, a pool name not of the protocol's name format or given
 * twice (without ASCII case), a count that is not a whole number from 0 up, more free machines than online ones. Other
 * fields are not read.
 * @param {Uint8Array} bytes
 */
export function parseAnswer(bytes) {
  let body;
  try {
    body = JSON.parse(UTF8.decode(bytes));
  } catch {
    return UNREADABLE;
  }
  if (!isObject(body) || !Array.isArray(body.pools)) return UNREADABLE;
  const pools = new Map();
  for (const p of body.pools) {
    if (!isObject(p) || !matchesFormat('name', p.pool)) return UNREADABLE;
    if (!whole(p.online) || !whole(p.free) || !whole(p.runsWaiting) || p.free > p.online) return UNREADABLE;
    const key = foldName(p.pool);
    if (pools.has(key)) return UNREADABLE;
    pools.set(key, Object.freeze({ pool: p.pool, online: p.online, free: p.free, runsWaiting: p.runsWaiting }));
  }
  // Both services are built from one source, so an RPA Control without the field is refused like any other key.
  if (body.readOnly !== true) return NOT_READ_ONLY;
  return { state: 'answered', pools };
}

/** A failure's code, safe to log: a system or TLS code, never a message. */
const codeOf = (err) => (typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : 'error');

/** The state of an answer that is not 200: refused for the key, unreachable for an answer that says try later, else unreadable. */
function byStatus(status) {
  const reason = `HTTP ${status}`;
  if (status === 401 || status === 403) return { state: 'refused', reason };
  if (status === 429 || (status >= 500 && status <= 599)) return { state: 'unreachable', reason };
  return { state: 'unreadable', reason };
}

/**
 * One GET /v1/pools to RPA Control: resolves to { state: answered, pools } or { state, reason }, never rejects. HTTPS
 * only (the address is config.mjs's), no redirect followed, no proxy, no connection kept, TLS 1.2 or later, verified
 * against `ca` alone when it is set. The whole exchange is ended after timeoutMs; more than maxBytes of an answer is
 * unreadable (EFBIG).
 * @param {{ url: string, key: string, ca?: string }} settings config.poolRead
 * @param {{ timeoutMs: number, maxBytes: number, signal?: AbortSignal }} limits
 */
export function readPools(settings, { timeoutMs, maxBytes, signal }) {
  return new Promise((resolve) => {
    let done = false;
    let timer;
    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    let req;
    try {
      req = httpsRequest(new URL('/v1/pools', settings.url), {
        method: 'GET',
        headers: { Authorization: `Bearer ${settings.key}`, Accept: 'application/json', 'User-Agent': ROLES.queue.auditSource },
        agent: false,
        minVersion: 'TLSv1.2',
        ...(settings.ca !== undefined ? { ca: settings.ca } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      finish({ state: 'unreachable', reason: codeOf(err) });
      return;
    }
    timer = setTimeout(() => {
      finish({ state: 'unreachable', reason: 'ETIMEDOUT' });
      req.destroy();
    }, timeoutMs);
    req.on('response', (res) => {
      res.on('error', (err) => finish({ state: 'unreachable', reason: codeOf(err) }));
      if (res.statusCode !== 200) {
        finish(byStatus(res.statusCode));
        req.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          finish({ state: 'unreadable', reason: 'EFBIG' });
          req.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      res.on('end', () => finish(parseAnswer(Buffer.concat(chunks))));
      // An answer cut off before its end.
      res.on('close', () => finish({ state: 'unreachable', reason: 'ECONNRESET' }));
    });
    req.on('error', (err) => finish({ state: 'unreachable', reason: codeOf(err) }));
    req.end();
  });
}

/** The pool targets as stored: what the state lines and the wakes name. */
const TARGETS_SQL = "SELECT name, pool FROM queue_targets WHERE kind = 'pool' ORDER BY name";

/**
 * The read of the pools' machines, for RPA Queue.
 * @param {{ settings?: { url: string, key: string, ca?: string }, db: { query: Function }, log: any,
 *   leader: { isLeader: () => boolean, subscribe: (fn: (change: { leading: boolean }) => void) => () => void },
 *   now?: () => number, times?: Partial<typeof QUEUE_POOL_READ>, request?: typeof readPools }} options settings: config.poolRead
 *   (undefined: no pool is followed); db: reads the pool targets; now: the monotonic clock; times: the interval and
 *   limits (tests make them short); request: the GET (tests may stand in for it)
 */
export function createPoolRead({ settings, db, log, leader, now = () => performance.now(), times: given = {}, request = readPools }) {
  const times = { ...QUEUE_POOL_READ, ...given };
  const following = settings !== undefined;
  const risers = new Set();
  /** Whether this replica reads now (it leads), and the run of reads it is in (a run that ended changes nothing). */
  let running = false;
  let run = 0;
  let closed = false;
  let timer;
  let inFlight;
  /**
   * The outcome that counts in this run: { state: answered, pools, at } or { state, reason }; undefined before the first
   * read ends. A read that ends unreachable leaves a good answer at most freshMs old in place.
   */
  let last;
  /** The pool targets as last read: name as stored -> pool; and whether the last read of them failed (logged once). */
  let targets = new Map();
  let targetsFailing = false;
  /** What each target was at the last read, for the state lines and the wakes: name -> { state, online, spare }. */
  const shown = new Map();

  /** A pool's state now, and its entry when answered (or the reason of a failure that has its own sentence). */
  function liveOf(pool) {
    if (!following) return { state: 'not_followed' };
    if (!running || !leader.isLeader() || last === undefined) return { state: 'waiting' };
    if (last.state !== 'answered') return { state: last.state, reason: last.reason };
    if (now() - last.at > times.freshMs) return { state: 'unreachable' };
    const entry = last.pools.get(foldName(pool));
    return entry === undefined ? { state: 'not_in_answer' } : { state: 'answered', entry };
  }

  async function loadTargets() {
    try {
      const { rows } = await db.query({ text: TARGETS_SQL, query_timeout: times.requestTimeoutMs });
      targets = new Map(rows.map((r) => [r.name, r.pool]));
      targetsFailing = false;
    } catch (err) {
      // The last list is kept: it only names the state lines and the wakes, never what a claim may hand out.
      if (!targetsFailing) log.warn('could not read the pools the work queues feed', { error: err });
      targetsFailing = true;
    }
  }

  /** After a read: one line per target whose state changed, and the wakes of those whose places may have risen. */
  function report(reason) {
    for (const name of [...shown.keys()]) if (!targets.has(name)) shown.delete(name);
    for (const [name, pool] of targets) {
      const live = liveOf(pool);
      const e = live.entry;
      const next = { state: live.state, online: e?.online ?? 0, spare: e === undefined ? -Infinity : e.free - e.runsWaiting };
      const before = shown.get(name);
      shown.set(name, next);
      if (before?.state !== next.state) {
        const fields = { feeds: name, state: next.state, from: before?.state ?? null };
        if (next.state === 'answered') log.info('the machines of a pool the work queues feed are followed', { ...fields, online: next.online });
        else log.warn(next.state === 'refused' && reason === NOT_READ_ONLY.reason ? NOT_READ_ONLY_LINE : 'the machines of a pool the work queues feed cannot be followed: nothing is handed out to it', { ...fields, ...(reason !== undefined && next.state !== 'not_in_answer' ? { reason } : {}) });
      }
      const rose = next.state === 'answered' && (before?.state !== 'answered' || next.online > before.online || next.spare > before.spare);
      if (rose) {
        for (const fn of risers) {
          try {
            fn(name);
          } catch (err) {
            log.error('could not wake the claims of a pool', { error: err });
          }
        }
      }
    }
  }

  /**
   * One read of a run: the targets and the answer, side by side; nothing of it counts once the run ended. Resolves to the
   * read's state (undefined once the run ended).
   */
  async function round(mine) {
    const controller = new AbortController();
    inFlight = controller;
    const sentAt = now();
    const [, outcome] = await Promise.all([
      loadTargets(),
      request(settings, { timeoutMs: times.requestTimeoutMs, maxBytes: times.maxAnswerBytes, signal: controller.signal }),
    ]);
    if (inFlight === controller) inFlight = undefined;
    if (mine !== run || !running) return undefined;
    const kept = outcome.state === 'unreachable' && last?.state === 'answered' && now() - last.at <= times.freshMs;
    if (!kept) last = outcome.state === 'answered' ? { state: 'answered', pools: outcome.pools, at: sentAt } : { state: outcome.state, reason: outcome.reason };
    report(outcome.reason);
    return outcome.state;
  }

  function schedule(mine, ms) {
    timer = setTimeout(() => {
      let next = times.intervalMs;
      round(mine)
        .then((state) => {
          if (state === 'unreachable') next = times.retryMs;
        })
        .catch((err) => log.error('the read of the pools failed', { error: err }))
        .finally(() => {
          if (mine === run && running) schedule(mine, next);
        });
    }, ms);
    timer.unref?.();
  }

  /** This replica starts to lead: every followed pool has 0 places until the first answer, asked at once. */
  function begin() {
    if (!following || closed || running) return;
    running = true;
    run++;
    last = undefined;
    schedule(run, 0);
  }

  /** This replica stops leading (or the service stops): no more reads, the one in flight cut off, the answer dropped. */
  function end() {
    if (!running) return;
    running = false;
    run++;
    clearTimeout(timer);
    inFlight?.abort();
    inFlight = undefined;
    last = undefined;
    shown.clear();
  }

  const unsubscribe = leader.subscribe((change) => (change.leading ? begin() : end()));
  if (leader.isLeader()) begin();

  return {
    /** Whether a pool's machines are followed at all (RPA Control's address is set). */
    following,
    /** Whether this replica can say what the pools take now: it follows none, or it leads and reads. */
    get knows() {
      return !following || running;
    },
    /**
     * The places of what queues feed now, for a claim (under its lock: no network call): Infinity for the browser
     * service and for a pool that is not followed (its limit alone counts), else what the pool's machines can take.
     * @param {string} target its name as stored
     * @param {number} inProgress the items in progress across its queues
     */
    places(target, inProgress) {
      const pool = poolOf(target);
      if (pool === undefined) return Infinity;
      const live = liveOf(pool);
      if (live.state === 'not_followed') return Infinity;
      return live.state === 'answered' ? placesBy(live.entry, inProgress) : 0;
    },
    /**
     * What `feeds list`, the admin API, the console and the metrics show of a thing fed, besides its own fields:
     * followed (its machines are read), machinesOnline (null unless answered), mayRunNow (the most runs at once now:
     * the limit, or the smaller of the limit and what the machines can take; 0 for a followed pool not answered), and
     * for a pool its state, with its sentence (stateText) unless answered: for a key that is not read-only, its own.
     */
    view(target, limit, inProgress) {
      const pool = poolOf(target);
      if (pool === undefined) return { followed: false, machinesOnline: null, mayRunNow: limit };
      const live = liveOf(pool);
      if (live.state === 'not_followed') return { followed: false, machinesOnline: null, mayRunNow: limit, state: live.state, stateText: STATE_TEXTS.not_followed };
      const answered = live.state === 'answered';
      return {
        followed: true,
        machinesOnline: answered ? live.entry.online : null,
        mayRunNow: answered ? Math.min(limit, placesBy(live.entry, inProgress)) : 0,
        state: live.state,
        ...(answered ? {} : { stateText: live.reason === NOT_READ_ONLY.reason ? KEY_NOT_READ_ONLY_TEXT : STATE_TEXTS[live.state] }),
      };
    },
    /** fn(target) when what a pool can take may have risen (queues.mjs wakes the claims of that target). */
    onRise(fn) {
      risers.add(fn);
      return () => risers.delete(fn);
    },
    /** The stop: no more reads, ever. */
    close() {
      closed = true;
      unsubscribe();
      end();
    },
  };
}
