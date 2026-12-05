// A stand-in Postgres server for the tests that need one to misbehave: it speaks just enough of the v3 protocol for
// node-postgres (no TLS, cleartext password, simple and extended queries) and answers the queries RPA Control makes at
// start, for health, for metrics, for the lease (leader.mjs) and for the records of resumable channels. Modes:
//   ok      answer every query;
//   hang    accept connections and log in, never answer a query (a database that stopped answering);
//   silent  accept connections, never answer the start-up message;
//   refuse  close every new connection at once.
// kill() ends every open connection with FATAL 57P01, as a failover or an administrator would. The lease is held by
// another replica that keeps renewing it (leader: 'held', the default: the service follows and serves nothing but
// /healthz and /metrics), or free (leader: 'free': the service takes it at start and leads). queuesMade: the work queues
// RPA Control counts at start (server.mjs sayQueuesDeprecated), 0 unless given. owner: the service the database belongs
// to (db.mjs, the settings row service.owner), control unless given.
import net from 'node:net';
import { loadMigrations } from '../src/db.mjs';

const msg = (type, body) => {
  const b = Buffer.alloc(5 + body.length);
  b.write(type, 0, 'latin1');
  b.writeInt32BE(4 + body.length, 1);
  body.copy(b, 5);
  return b;
};
const cstr = (s) => Buffer.from(`${s}\0`, 'utf8');
const i16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
// Every column is text (type 25) but `version`, an int4 (type 23), as schema_migrations has it, and `key`, a bytea
// (type 17), as forward_key has it.
const TYPES = { version: 23, key: 17 };
const rowDesc = (cols) =>
  msg('T', Buffer.concat([i16(cols.length), ...cols.map((c) => Buffer.concat([cstr(c), i32(0), i16(0), i32(TYPES[c] ?? 25), i16(-1), i32(-1), i16(0)]))]));
const dataRow = (vals) =>
  msg('D', Buffer.concat([i16(vals.length), ...vals.map((v) => (v === null ? i32(-1) : Buffer.concat([i32(Buffer.byteLength(String(v))), Buffer.from(String(v))])))]));
const complete = (tag) => msg('C', cstr(tag));
const ready = () => msg('Z', Buffer.from('I'));
const table = (cols, rows) => [rowDesc(cols), ...rows.map(dataRow), complete(`SELECT ${rows.length}`)];
const fatal = (code, text) => msg('E', Buffer.concat([cstr('SFATAL'), cstr(`C${code}`), cstr(`M${text}`), Buffer.from('\0')]));

/**
 * Starts the stub on 127.0.0.1 and a free port.
 * @param {{ mode?: string, leader?: 'held' | 'free', queuesMade?: number, owner?: string }} [options]
 * @returns {Promise<{ port: number, url(user?: string, password?: string): string, mode: string, queries: string[],
 *   kill(): void, close(): Promise<void>, connections: number }>}
 */
export async function startPgStub({ mode = 'ok', leader = 'held', queuesMade = 0, owner = 'control' } = {}) {
  const files = await loadMigrations();
  const sockets = new Set();
  const stub = {
    mode,
    queries: [],
    get connections() {
      return sockets.size;
    },
  };

  function answer(sql) {
    const s = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(s)) return [complete(s.split(/\s/)[0].toUpperCase())];
    if (/^SET/i.test(s)) return [complete('SET')];
    if (s === 'SELECT 1') return table(['?column?'], [['1']]);
    if (s.includes('FROM leader') && s.includes('wait_ms')) {
      return table(['epoch', 'holder', 'wait_ms'], [leader === 'free' ? ['0', null, '0'] : ['1', 'another-host/replica', '10000']]);
    }
    if (s.includes('FROM leader') && s.includes('FOR UPDATE')) return table(['epoch', 'holder'], [['0', null]]);
    if (s.includes('FROM leader') && s.includes('FOR KEY SHARE')) return table(['hold'], [['2000']]);
    if (s.startsWith('UPDATE leader SET epoch')) return table(['epoch'], [['1']]);
    if (s.startsWith('UPDATE leader')) return [complete('UPDATE 1')];
    if (s.includes('INSERT INTO audit_outbox')) return table(['source_seq'], [['0']]);
    if (s.includes('FROM forward_key')) return table(['key'], [[`\\x${'5a'.repeat(32)}`]]);
    if (s.includes('to_regclass')) return table(['t'], [['schema_migrations']]);
    if (s.includes('AS owner FROM settings')) return table(['owner'], [[owner]]);
    if (s.startsWith('SELECT version, name, checksum')) return table(['version', 'name', 'checksum'], files.map((f) => [f.version, f.name, f.checksum]));
    if (s.includes('FROM machines')) return table(['status', 'n'], [['active', '3']]);
    if (s === 'SELECT count(*)::int AS n FROM queues') return table(['n'], [[String(queuesMade)]]);
    if (s.includes('FROM queues')) return table(['queue', 'status', 'n'], [['invoices', 'new', '4']]);
    if (s.includes('FROM audit_outbox')) return table(['pending', 'abandoned', 'lag'], [['2', '0', '12.5']]);
    // The records of resumable channels: none (the renewal and the sweep a leader runs every 20 s).
    if (/\b(FROM|INTO|UPDATE) channels\b/.test(s)) return table(['id'], []);
    return [msg('E', Buffer.concat([cstr('SERROR'), cstr('C42601'), cstr('Mthe stub does not know this query'), Buffer.from('\0')]))];
  }

  const server = net.createServer((sock) => {
    if (stub.mode === 'refuse') {
      sock.destroy();
      return;
    }
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let started = false;
    let pendingSql = '';
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === 80877103) {
            sock.write('N'); // SSLRequest: no TLS
            continue;
          }
          if (stub.mode === 'silent') return;
          started = true;
          sock.write(msg('R', i32(3))); // cleartext password
          continue;
        }
        if (buf.length < 5) return;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) return;
        const body = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);
        if (type === 'p') {
          sock.write(Buffer.concat([msg('R', i32(0)), msg('K', Buffer.concat([i32(4242), i32(1)])), ready()]));
        } else if (type === 'Q') {
          const sql = body.toString('utf8').replace(/\0$/, '');
          stub.queries.push(sql);
          if (stub.mode === 'hang') continue;
          sock.write(Buffer.concat([...answer(sql), ready()]));
        } else if (type === 'P') {
          const rest = body.subarray(body.indexOf(0) + 1);
          pendingSql = rest.subarray(0, rest.indexOf(0)).toString('utf8');
        } else if (type === 'S') {
          stub.queries.push(pendingSql);
          if (stub.mode === 'hang') continue;
          sock.write(Buffer.concat([msg('1', Buffer.alloc(0)), msg('2', Buffer.alloc(0)), ...answer(pendingSql), ready()]));
        } else if (type === 'X') {
          sock.end();
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.port = server.address().port;
  stub.url = (user = 'rpa_control_app', password = 'wrong-pass-123') => `postgres://${user}:${password}@127.0.0.1:${stub.port}/rpa_control`;
  stub.kill = () => {
    for (const s of sockets) {
      s.write(fatal('57P01', 'terminating connection due to administrator command'));
      s.destroy();
    }
  };
  stub.close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return stub;
}
