// GET /metrics on the admin listener: Prometheus text (format 0.0.4), gauges and three counters (opens not answered,
// audit events delivered, audit deliveries failed).
//
// Only with a metrics token of METRICS_TOKEN_FILE (endpoint-tokens.mjs, config.mjs): without one, with a wrong one, and
// always when the setting is not set, the answer is 401 unauthorized before anything is read.
//
// Fixed metric names with the image's prefix (role.mjs: rpa_queue_ in RPA Queue, rpa_control_ in RPA Control; written
// below with rpa_control_), label names pool and status, and in RPA Queue queue and feeds, counts only. Never a machine name, a
// client key's name, a token, a hash, a payload or a reference, and never an error text: a scrape that cannot reach the
// database shows rpa_control_database_up 0 and leaves the database numbers out rather than show stale ones. The labels
// that hold a pool's name are the pool label of rpa_control_runs_waiting and rpa_control_machines, and RPA Queue's feeds
// (pool:<name>, as a person named what a queue feeds); nothing else of RPA Control's metrics names a pool, a machine or
// a key.
//
// Live numbers (connected machines, open channels, waiting runs, opens a machine did not answer in time, audit
// deliveries, the leader flag, the service listener's open connections) come from the parts that hold them, through
// provide(); until a part provides its number it is 0. The service listener's count is read at each scrape (a source
// may answer with a promise); when it cannot be read its sample is left out rather than shown as 0. Database numbers
// are read in one read-only transaction whose statement_timeout (SET LOCAL, so it works through a pooler) and
// per-query driver timeout are timeoutMs; one scrape's read at a time, reused for cacheMs. A read that fails or times out drops its connection.
//
// The audit outbox keeps every event that was not delivered, for good, so its numbers are read through partial indexes
// that hold only the rows counted (migrations 0001, 0005, 0010 and 0012), never by reading the whole table: a scrape costs
// the same however many delivered events the outbox holds. With no audit address set nothing waits for delivery (the
// outbox keeps every event and is the record): the pending and lag gauges are then 0 and not read at all, so the
// events stored over the years cost the scrape nothing, and an alert on the lag does not fire for an install that
// delivers nowhere.
//
// Without the machine side (RPA Queue) its series are not in a scrape at all, not even as 0:
// rpa_control_machines_connected, rpa_control_channels_open, rpa_control_runs_waiting,
// rpa_control_data_channel_open_timeouts_total and rpa_control_machines, whose read of the machines table is not made.
//
// rpa_control_runs_waiting and rpa_control_machines are by pool: one sample per pool of the machines table (the pool's
// spelling as stored, one per pool whatever the case of the names), 0 when nothing waits. The runs waiting come from the
// line on the replica that leads (the same per-pool numbers as the admin API's pool list), the others show 0.
//
// Without the work queues (RPA Control) their series are not in a scrape at all: rpa_queue_items, whose read of the
// queues and items is not made, and the feeds series below.
//
// RPA Queue (role.workQueues) has three series of its own, per thing its queues feed (targets.mjs), label feeds (browser
// or pool:<name>), read with the queue items: rpa_queue_feeds_limit (the limit on runs at once), rpa_queue_feeds_in_progress
// (the items in progress across the queues that feed it) and rpa_queue_feeds_demand (those plus the items ready now;
// deferred items and items in review are left out). What a browser autoscaler or a tool that powers machines on reads.
// Two more come from the replica's own memory (pool-read.mjs):
// rpa_queue_feeds_may_run (the most runs at once now: the limit, or for a Windows pool whose machines are followed the
// smaller of the limit and what they can take now) and rpa_queue_feeds_read_up (for a followed pool only: 1 when it
// has a good answer of the last freshMs, else 0). Only the replica that leads reads the pools: on the other both have no sample, so an
// alert on read_up 0 fires for the replica that leads alone.
//
// RPA Queue has one series of its own per queue, label queue, read with the queue items: rpa_queue_oldest_ready_seconds,
// how long the oldest item that can be handed out now (new) has been able to be handed out, from items.ready_at (when it
// was added, the time it was deferred to, or when it became new again), and 0 for a queue with none: a sample, never an
// absent series. Deferred items count from the time they were deferred to, not from when they were added; items in
// progress, in review or finished are not counted. It is read through items_ready_idx (migration 0019), one row per
// queue however many items wait, and reads ready_at only: the order in which items are handed out does not change.
//
// A name is the prefix and the series' own part: rpa_control_leader, rpa_queue_leader. A part that starts with the
// prefix's own word does not repeat it: queue_items, written below as rpa_control_queue_items, is rpa_queue_items
// (metricName).
import { sendError } from './http.mjs';
import { foldSql } from './names.mjs';
import { IMAGE_ROLE, ROLES } from './role.mjs';
import { TARGET_COUNTS_SQL } from './targets.mjs';

const MACHINE_STATUSES = ['pending', 'active', 'revoked', 'released'];
/** Item statuses that are work still to do or to look at; done and failed are history. */
const QUEUE_STATUSES = ['new', 'deferred', 'in_progress', 'review'];

/**
 * Each series by its name in RPA Control, with its help text ({prefix}: the settings' prefix). RPA Queue's names are
 * the same with its prefix (metricName).
 */
const HELP = {
  rpa_control_database_up: '1 when the last metrics read of the database succeeded.',
  rpa_control_leader: '1 while this replica leads.',
  rpa_control_machines_connected: 'Machines with an authenticated machine leg on this replica.',
  rpa_control_channels_open: 'Data channels open on this replica.',
  rpa_control_runs_waiting: 'Worker connections waiting for a free machine, by pool (on the replica that leads).',
  rpa_control_service_connections: 'Connections open on the service listener of this replica ({prefix}SERVICE_MAX_CONNECTIONS holds at most).',
  rpa_control_data_channel_open_timeouts_total: 'Opens a machine did not answer with its data channel in time, on this replica since it started.',
  rpa_control_machines: 'Enrolled machines, by pool and status.',
  rpa_control_queue_items: 'Work queue items not finished, by queue and status.',
  rpa_control_audit_outbox_pending: 'Audit events waiting for delivery to the audit address (0 when no audit address is set: nothing is delivered then).',
  rpa_control_audit_outbox_abandoned: 'Audit events given up after 7 days of failed delivery and kept.',
  rpa_control_audit_outbox_lag_seconds: 'Age of the oldest audit event waiting for delivery (0 when none waits, or when no audit address is set).',
  rpa_control_audit_delivered_total: 'Audit events this replica delivered since it started.',
  rpa_control_audit_delivery_failures_total: 'Audit deliveries (requests) of this replica that failed since it started.',
};
/** The prefix the names above are written with. */
const WRITTEN = 'rpa_control_';
/**
 * A series' full name: the prefix (rpa_queue_ or rpa_control_), then its part, without the prefix's own word at the
 * start of the part (queue_items: rpa_queue_items).
 */
export function metricName(prefix, part) {
  const word = prefix.replace(/^rpa_|_$/g, '');
  return `${prefix}${part.startsWith(`${word}_`) ? part.slice(word.length + 1) : part}`;
}
/** A series' name with a prefix, from its name in RPA Control. */
const renamed = (prefix, name) => metricName(prefix, name.slice(WRITTEN.length));
/** RPA Queue's own series, by their part after the prefix, with their help texts: per thing its queues feed. */
const FEEDS_HELP = {
  feeds_limit: 'The limit on runs at once of what work queues feed (the browser service or a Windows pool), by feeds.',
  feeds_in_progress: 'Work queue items in progress across the queues that feed it, by feeds.',
  feeds_demand: 'Work queue items ready now plus those in progress across the queues that feed it, by feeds (deferred items and items in review left out).',
  feeds_may_run: 'The most runs at once now, by feeds: the limit, or for a Windows pool whose machines are followed the smaller of the limit and what they can take now (on the replica that leads).',
  feeds_read_up: '1 when a followed Windows pool has a good answer from RPA Control of the last 15 seconds, else 0, by feeds (on the replica that leads).',
};
/** RPA Queue's own series per queue, by their part after the prefix, with their help texts. */
const QUEUE_HELP = {
  oldest_ready_seconds: 'How long the oldest work queue item that can be handed out now has been able to be handed out, by queue (0 for a queue with none).',
};
/** The series of the work queues among HELP's: in RPA Queue only. */
const QUEUE_SERIES = 'rpa_control_queue_items';
/** Every series' name with a prefix (RPA Queue's has the queue items and its own feeds series too). */
export const metricNames = (prefix) => Object.freeze([
  ...Object.keys(HELP).filter((name) => prefix === ROLES.queue.metricsPrefix || name !== QUEUE_SERIES).map((name) => renamed(prefix, name)),
  ...(prefix === ROLES.queue.metricsPrefix ? Object.keys(FEEDS_HELP).map((part) => metricName(prefix, part)) : []),
  ...(prefix === ROLES.queue.metricsPrefix ? Object.keys(QUEUE_HELP).map((part) => metricName(prefix, part)) : []),
]);
/** Every series' name in this image. */
export const METRIC_NAMES = metricNames(IMAGE_ROLE.metricsPrefix);
/** The metrics that only grow (counters, named ..._total); every other one is a gauge. */
const COUNTERS = new Set(['rpa_control_data_channel_open_timeouts_total', 'rpa_control_audit_delivered_total', 'rpa_control_audit_delivery_failures_total']);

/** The live sources a later part may provide, and the metric each feeds. */
const SOURCES = {
  machinesConnected: 'rpa_control_machines_connected',
  channelsOpen: 'rpa_control_channels_open',
  runsWaiting: 'rpa_control_runs_waiting',
  serviceConnections: 'rpa_control_service_connections',
  openTimeouts: 'rpa_control_data_channel_open_timeouts_total',
  auditDelivered: 'rpa_control_audit_delivered_total',
  auditFailures: 'rpa_control_audit_delivery_failures_total',
  leader: 'rpa_control_leader',
};
/**
 * The series of the machine side: left out, not shown as 0, in RPA Queue, so that it shows no machine offline and no
 * run waiting, and no alert on them fires.
 */
const MACHINE_SOURCES = new Set(['machinesConnected', 'channelsOpen', 'runsWaiting', 'openTimeouts']);
/** The sources whose sample is left out, not shown as 0, when they give no number: a wrong count would mislead. */
const LEFT_OUT_WHEN_UNREAD = new Set(['serviceConnections']);

/**
 * The reads of the audit outbox, each through a partial index (see the top); `control audit` (audit.mjs) reads the same
 * way. pending: the events waiting for delivery (0005's index on seq, or another of 0001 and 0010 on the same rows).
 * abandoned: the events given up (0012's index). lag: the age of the event waiting longest, read from the first one
 * by seq, one step into 0005's index (seq is the order events were stored in; created_at is their transaction's start,
 * so the two orders differ by a transaction's length at most).
 */
const OUTBOX_QUERIES = {
  pending: 'SELECT count(*) AS pending FROM audit_outbox WHERE delivered_at IS NULL AND abandoned_at IS NULL',
  abandoned: 'SELECT count(*) AS abandoned FROM audit_outbox WHERE abandoned_at IS NOT NULL',
  lag: `SELECT extract(epoch FROM now() - created_at) AS lag FROM audit_outbox
         WHERE delivered_at IS NULL AND abandoned_at IS NULL ORDER BY seq LIMIT 1`,
};

const QUERIES = {
  // One spelling per pool, as the pool list of the admin API shows it: pools are one pool without ASCII case, and the
  // smallest spelling of all its machines (every status) is the one shown.
  machines: `WITH m AS (SELECT ${foldSql('pool')} AS key, pool, status FROM machines)
             SELECT min(min(pool)) OVER (PARTITION BY key) AS pool, key, status, count(*) AS n
               FROM m GROUP BY key, status ORDER BY key, status`,
  queues: `SELECT q.name AS queue, s.status, count(i.id) AS n
             FROM queues q
            CROSS JOIN unnest($1::text[]) AS s(status)
             LEFT JOIN items i ON i.queue = q.name AND i.status = s.status
            GROUP BY q.name, s.status
            ORDER BY q.name, s.status`,
};

/**
 * Each queue and how long its oldest item that can be handed out now has been able to be handed out, in whole seconds (0
 * for a queue with none): the first of the queue's new items by ready_at, one step into items_ready_idx (0019).
 */
export const OLDEST_READY_SQL = `SELECT q.name AS queue, coalesce(greatest(0, floor(extract(epoch FROM now() - o.ready_at))), 0)::bigint AS seconds
  FROM queues q
  LEFT JOIN LATERAL (SELECT i.ready_at FROM items i WHERE i.queue = q.name AND i.status = 'new' ORDER BY i.ready_at LIMIT 1) o ON true
 ORDER BY q.name`;

/** A label value in the text format: backslash, double quote and line feed escaped. */
const label = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
/** A sample value: a finite number (true is 1), else 0. pg returns counts as strings. */
const num = (v) => {
  const n = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** The database numbers are read at most once per cacheMs; each query of the read gets timeoutMs, the read twice that. */
export const METRICS_DEFAULTS = Object.freeze({ cacheMs: 5_000, timeoutMs: 3_000 });

/**
 * @param {{ pool: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }, audit?: { endpoint?: object },
 *   machines?: boolean, feeds?: boolean, prefix?: string, cacheMs?: number, timeoutMs?: number,
 *   follow?: { knows: boolean, view: Function } }} options audit: config.audit; with no
 *   endpoint (no audit address) nothing waits for delivery, so the pending and lag gauges are 0 and not read. Without
 *   the option the outbox is read as with an audit address. machines: false in RPA Queue (config.role.machines), which
 *   leaves the machine side's series out (default true). feeds: true in RPA Queue (config.role.workQueues), which reads and
 *   shows the queue items and the series per thing its queues feed (default false: neither is read or shown). prefix: the names' (config.role.metricsPrefix; default
 *   this image's). follow: RPA Queue's read of the pools' machines (pool-read.mjs), for what may run now and whether a
 *   followed pool's read is good (without it: the limit, and no followed pool).
 */
export function createMetrics({
  pool, audit, machines: machineSide = true, feeds: feedsSide = false, prefix = IMAGE_ROLE.metricsPrefix, cacheMs = METRICS_DEFAULTS.cacheMs,
  timeoutMs = METRICS_DEFAULTS.timeoutMs, follow,
}) {
  const named = (written) => renamed(prefix, written);
  const delivers = audit === undefined || audit.endpoint !== undefined;
  const live = Object.fromEntries(Object.keys(SOURCES).map((k) => [k, () => 0]));
  // runsWaiting is shown by pool, below, not as one number.
  const sources = Object.entries(SOURCES).filter(([key]) => key !== 'runsWaiting' && (machineSide || !MACHINE_SOURCES.has(key)));
  live.runsWaiting = () => [];
  /** The pools of the machines table, from the last good read: folded name -> name as stored. */
  let names = new Map();
  let last; // { at, db }
  let inFlight;

  async function read() {
    const client = await pool.connect();
    let failed = false;
    const q = (text, values) => client.query({ text, values, query_timeout: timeoutMs });
    try {
      await q('BEGIN READ ONLY');
      await q(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
      const machines = machineSide ? (await q(QUERIES.machines)).rows : undefined;
      const queues = feedsSide ? (await q(QUERIES.queues, [QUEUE_STATUSES])).rows : undefined;
      const feeds = feedsSide ? (await q(TARGET_COUNTS_SQL)).rows : undefined;
      const oldest = feedsSide ? (await q(OLDEST_READY_SQL)).rows : undefined;
      const outbox = { pending: 0, abandoned: (await q(OUTBOX_QUERIES.abandoned)).rows[0]?.abandoned, lag: 0 };
      if (delivers) {
        outbox.pending = (await q(OUTBOX_QUERIES.pending)).rows[0]?.pending;
        // No row: nothing waits, and the lag is 0.
        outbox.lag = (await q(OUTBOX_QUERIES.lag)).rows[0]?.lag ?? 0;
      }
      await q('COMMIT');
      return { machines, queues, feeds, oldest, outbox };
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      // A connection whose read failed is in an unknown state: the pool closes it instead of reusing it.
      client.release(failed ? true : undefined);
    }
  }

  async function readDatabase() {
    // The driver's timeouts end each query; this bounds the whole read, the wait for a connection included.
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), 2 * timeoutMs);
    });
    const reading = read();
    reading.catch(() => {}); // a late failure after the timeout is not an unhandled rejection
    try {
      return await Promise.race([reading, timeout]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function database() {
    if (last && Date.now() - last.at < cacheMs) return last.db;
    inFlight ??= readDatabase().then((db) => {
      last = { at: Date.now(), db };
      inFlight = undefined;
      return db;
    });
    return inFlight;
  }

  return {
    /**
     * Gives the function a live number comes from: machinesConnected, channelsOpen, runsWaiting, openTimeouts,
     * auditDelivered, auditFailures, serviceConnections (counts) and leader (boolean). A function may answer with a
     * promise. A source that throws or gives no number counts 0; serviceConnections then has no sample.
     * @param {Partial<Record<keyof typeof SOURCES, () => number | boolean | Promise<number | undefined>>>} sources
     */
    provide(sources) {
      for (const [k, fn] of Object.entries(sources)) {
        if (!Object.hasOwn(SOURCES, k) || typeof fn !== 'function') throw new TypeError(`${k} is not a metric source (${Object.keys(SOURCES).join(', ')})`);
      }
      Object.assign(live, sources);
    },

    /** The text of one scrape. */
    async render() {
      const lines = [];
      // written: the series' name in RPA Control (HELP's key); the line holds its name with this prefix.
      const gauge = (written, samples) => {
        const name = named(written);
        lines.push(`# HELP ${name} ${HELP[written].replace('{prefix}', prefix.toUpperCase())}`, `# TYPE ${name} ${COUNTERS.has(written) ? 'counter' : 'gauge'}`);
        for (const [labels, v] of samples) lines.push(`${name}${labels} ${num(v)}`);
      };
      /** One of RPA Queue's feeds series (FEEDS_HELP), a gauge. */
      const feedsGauge = (part, samples) => {
        const name = metricName(prefix, part);
        lines.push(`# HELP ${name} ${FEEDS_HELP[part]}`, `# TYPE ${name} gauge`);
        for (const [labels, v] of samples) lines.push(`${name}${labels} ${num(v)}`);
      };
      const db = await database();
      gauge('rpa_control_database_up', [['', db ? 1 : 0]]);
      for (const [key, written] of sources) {
        let v;
        try {
          v = await live[key]();
        } catch {
          v = undefined;
        }
        if (LEFT_OUT_WHEN_UNREAD.has(key) && !(Number.isInteger(v) && v >= 0)) gauge(written, []);
        else gauge(written, [['', v ?? 0]]);
      }
      if (db?.machines) {
        // A pool's name as it is stored, kept for a read that fails: the series keep their one spelling.
        names = new Map(db.machines.map((r) => [r.key, r.pool]));
      }
      if (machineSide) {
        // Every pool of the machines table gives a sample, 0 when nothing waits; a pool only the line knows (none can be
        // waited for without a machine row) is shown too, by the name a machine of it enrolled with.
        const spelling = new Map(names);
        const counts = new Map([...names.keys()].map((k) => [k, 0]));
        let rows;
        try {
          rows = await live.runsWaiting();
        } catch {
          rows = undefined;
        }
        for (const r of Array.isArray(rows) ? rows : []) {
          if (typeof r?.poolKey !== 'string') continue;
          counts.set(r.poolKey, num(r.runsWaiting));
          if (!spelling.has(r.poolKey)) spelling.set(r.poolKey, typeof r.name === 'string' ? r.name : r.poolKey);
        }
        gauge('rpa_control_runs_waiting', [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, n]) => [`{pool="${label(spelling.get(k))}"}`, n]));
      }
      if (db) {
        if (db.machines) {
          const byPool = new Map();
          for (const r of db.machines) {
            if (!byPool.has(r.key)) byPool.set(r.key, { pool: r.pool, byStatus: new Map() });
            byPool.get(r.key).byStatus.set(r.status, r.n);
          }
          gauge('rpa_control_machines', [...byPool.values()].flatMap(({ pool, byStatus }) => MACHINE_STATUSES.map((s) => [`{pool="${label(pool)}",status="${s}"}`, byStatus.get(s) ?? 0])));
        }
        if (db.queues) {
          gauge(
            QUEUE_SERIES,
            db.queues.filter((r) => QUEUE_STATUSES.includes(r.status)).map((r) => [`{queue="${label(r.queue)}",status="${r.status}"}`, r.n]),
          );
        }
        if (db.oldest) {
          const name = metricName(prefix, 'oldest_ready_seconds');
          lines.push(`# HELP ${name} ${QUEUE_HELP.oldest_ready_seconds}`, `# TYPE ${name} gauge`);
          for (const r of db.oldest) lines.push(`${name}{queue="${label(r.queue)}"} ${num(r.seconds)}`);
        }
        if (db.feeds) {
          const of = (r) => `{feeds="${label(r.name)}"}`;
          feedsGauge('feeds_limit', db.feeds.map((r) => [of(r), r.run_limit]));
          feedsGauge('feeds_in_progress', db.feeds.map((r) => [of(r), r.in_progress]));
          feedsGauge('feeds_demand', db.feeds.map((r) => [of(r), num(r.in_progress) + num(r.ready)]));
          // From this replica's memory: none on a replica that does not lead while pools are followed.
          const known = follow === undefined || follow.knows;
          const views = known ? db.feeds.map((r) => [of(r), follow === undefined ? { followed: false, mayRunNow: r.run_limit } : follow.view(r.name, num(r.run_limit), num(r.in_progress))]) : [];
          feedsGauge('feeds_may_run', views.map(([l, v]) => [l, v.mayRunNow]));
          feedsGauge('feeds_read_up', views.filter(([, v]) => v.followed).map(([l, v]) => [l, v.state === 'answered' ? 1 : 0]));
        }
        gauge('rpa_control_audit_outbox_pending', [['', db.outbox.pending]]);
        gauge('rpa_control_audit_outbox_abandoned', [['', db.outbox.abandoned]]);
        gauge('rpa_control_audit_outbox_lag_seconds', [['', db.outbox.lag ?? 0]]);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}

/**
 * The route handler for GET and HEAD /metrics.
 * @param {(req: any, res: any, ctx?: any) => boolean} gate the metrics token's check (endpoint-tokens.mjs tokenGate): false when it
 *   has answered 401
 */
export function metricsRoute(metrics, gate) {
  if (typeof gate !== 'function') throw new TypeError('/metrics needs the check of its token');
  return async (req, res, ctx) => {
    if (!gate(req, res, ctx)) return undefined;
    let text;
    try {
      text = await metrics.render();
    } catch {
      return sendError(res, 500, 'internal_error');
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
  };
}
