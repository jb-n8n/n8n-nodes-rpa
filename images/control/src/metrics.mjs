// GET /metrics on the admin listener: Prometheus text (format 0.0.4), gauges and three counters (opens not answered,
// audit events delivered, audit deliveries failed).
//
// Fixed metric names, two label names (status and queue), counts only. Never a machine name, a pool, a client key's
// name, a token, a hash, a payload or a reference, and never an error text: a scrape that cannot reach the database
// shows rpa_control_database_up 0 and leaves the database numbers out rather than show stale ones.
//
// Live numbers (connected machines, open channels, waiting runs, opens a machine did not answer in time, audit
// deliveries, the leader flag) come from the parts that hold them,
// through provide(); until a part provides its number it is 0. Database numbers are read with three queries in one
// read-only transaction whose statement_timeout (SET LOCAL, so it works through a pooler) and per-query driver timeout
// are timeoutMs; one scrape's read at a time, reused for cacheMs. A read that fails or times out drops its connection.
import { sendError } from './http.mjs';

const MACHINE_STATUSES = ['pending', 'active', 'revoked', 'released'];
/** Item statuses that are work still to do or to look at; done, failed and abandoned are history. */
const QUEUE_STATUSES = ['new', 'deferred', 'in_progress', 'review'];

const HELP = {
  rpa_control_database_up: '1 when the last metrics read of the database succeeded.',
  rpa_control_leader: '1 while this replica leads.',
  rpa_control_machines_connected: 'Machines with an authenticated machine leg on this replica.',
  rpa_control_channels_open: 'Data channels open on this replica.',
  rpa_control_runs_waiting: 'Worker connections waiting for a free machine on this replica.',
  rpa_control_data_channel_open_timeouts_total: 'Opens a machine did not answer with its data channel in time, on this replica since it started.',
  rpa_control_machines: 'Enrolled machines, by status.',
  rpa_control_queue_items: 'Work queue items not finished, by queue and status.',
  rpa_control_audit_outbox_pending: 'Audit events not yet delivered.',
  rpa_control_audit_outbox_abandoned: 'Audit events given up after 7 days of failed delivery and kept.',
  rpa_control_audit_outbox_lag_seconds: 'Age of the oldest audit event not yet delivered (0 when none waits).',
  rpa_control_audit_delivered_total: 'Audit events this replica delivered since it started.',
  rpa_control_audit_delivery_failures_total: 'Audit deliveries (requests) of this replica that failed since it started.',
};
export const METRIC_NAMES = Object.freeze(Object.keys(HELP));
/** The metrics that only grow (counters, named ..._total); every other one is a gauge. */
const COUNTERS = new Set(['rpa_control_data_channel_open_timeouts_total', 'rpa_control_audit_delivered_total', 'rpa_control_audit_delivery_failures_total']);

/** The live sources a later part may provide, and the metric each feeds. */
const SOURCES = {
  machinesConnected: 'rpa_control_machines_connected',
  channelsOpen: 'rpa_control_channels_open',
  runsWaiting: 'rpa_control_runs_waiting',
  openTimeouts: 'rpa_control_data_channel_open_timeouts_total',
  auditDelivered: 'rpa_control_audit_delivered_total',
  auditFailures: 'rpa_control_audit_delivery_failures_total',
  leader: 'rpa_control_leader',
};

const QUERIES = {
  machines: 'SELECT status, count(*) AS n FROM machines GROUP BY status',
  queues: `SELECT q.name AS queue, s.status, count(i.id) AS n
             FROM queues q
            CROSS JOIN unnest($1::text[]) AS s(status)
             LEFT JOIN items i ON i.queue = q.name AND i.status = s.status
            GROUP BY q.name, s.status
            ORDER BY q.name, s.status`,
  outbox: `SELECT count(*) FILTER (WHERE abandoned_at IS NULL) AS pending,
                  count(*) FILTER (WHERE abandoned_at IS NOT NULL) AS abandoned,
                  extract(epoch FROM now() - min(created_at) FILTER (WHERE abandoned_at IS NULL)) AS lag
             FROM audit_outbox
            WHERE delivered_at IS NULL`,
};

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
 * @param {{ pool: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }, cacheMs?: number, timeoutMs?: number }} options
 */
export function createMetrics({ pool, cacheMs = METRICS_DEFAULTS.cacheMs, timeoutMs = METRICS_DEFAULTS.timeoutMs }) {
  const live = Object.fromEntries(Object.keys(SOURCES).map((k) => [k, () => 0]));
  let last; // { at, db }
  let inFlight;

  async function read() {
    const client = await pool.connect();
    let failed = false;
    const q = (text, values) => client.query({ text, values, query_timeout: timeoutMs });
    try {
      await q('BEGIN READ ONLY');
      await q(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
      const machines = await q(QUERIES.machines);
      const queues = await q(QUERIES.queues, [QUEUE_STATUSES]);
      const outbox = await q(QUERIES.outbox);
      await q('COMMIT');
      return { machines: machines.rows, queues: queues.rows, outbox: outbox.rows[0] ?? {} };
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
     * auditDelivered, auditFailures (counts) and leader (boolean). A source that throws or gives no number counts 0.
     * @param {Partial<Record<keyof typeof SOURCES, () => number | boolean>>} sources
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
      const gauge = (name, samples) => {
        lines.push(`# HELP ${name} ${HELP[name]}`, `# TYPE ${name} ${COUNTERS.has(name) ? 'counter' : 'gauge'}`);
        for (const [labels, v] of samples) lines.push(`${name}${labels} ${num(v)}`);
      };
      const db = await database();
      gauge('rpa_control_database_up', [['', db ? 1 : 0]]);
      for (const [key, name] of Object.entries(SOURCES)) {
        let v;
        try {
          v = live[key]();
        } catch {
          v = 0;
        }
        gauge(name, [['', v]]);
      }
      if (db) {
        const byStatus = new Map(db.machines.map((r) => [r.status, r.n]));
        gauge('rpa_control_machines', MACHINE_STATUSES.map((s) => [`{status="${s}"}`, byStatus.get(s) ?? 0]));
        gauge(
          'rpa_control_queue_items',
          db.queues.filter((r) => QUEUE_STATUSES.includes(r.status)).map((r) => [`{queue="${label(r.queue)}",status="${r.status}"}`, r.n]),
        );
        gauge('rpa_control_audit_outbox_pending', [['', db.outbox.pending]]);
        gauge('rpa_control_audit_outbox_abandoned', [['', db.outbox.abandoned]]);
        gauge('rpa_control_audit_outbox_lag_seconds', [['', db.outbox.lag ?? 0]]);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}

/** The route handler for GET and HEAD /metrics. */
export function metricsRoute(metrics) {
  return async (req, res) => {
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
