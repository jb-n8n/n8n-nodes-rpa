// Constraints, triggers and indexes of the shipped schema. Each test runs in its own schema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUEUE_LIMITS } from '../protocol/limits.mjs';
import { parseQueueAddAnswer, parseQueueClaimAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { migrate } from '../src/db.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, appSkip, withDatabase, withSchema, inSchema, newAppPool, makeQueues } from './helpers.js';
import { LOOPBACK, memoryLog, queueConfig } from './service-helpers.js';

const HEX = 'a'.repeat(64);
const UUID = '11111111-1111-4111-8111-111111111111';

async function fresh(fn) {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await fn((sql, params) => inSchema(pool, schema, (c) => c.query(sql, params)), pool, schema);
  });
}

const CHECK_OR_UNIQUE_OR_FK = new Set(['23514', '23505', '23503']);
// PostgreSQL 18 reports a RESTRICT foreign key as restrict_violation (23001); 16 and 17 report 23503. Accepted only
// with a constraint name, which a trigger's restrict_violation does not carry: the name check below then proves it is
// that foreign key that refused.
const RESTRICT_FK = '23001';

/** The statement fails with the named constraint (or, with a code, with that SQLSTATE and message). */
async function refuses(q, sql, params, constraint) {
  await assert.rejects(q(sql, params), (e) => {
    const restrictFk = constraint !== undefined && e.code === RESTRICT_FK;
    assert.ok(CHECK_OR_UNIQUE_OR_FK.has(e.code) || restrictFk, `unexpected error ${e.code} ${e.message}`);
    if (constraint) assert.equal(e.constraint, constraint);
    return true;
  });
}

/** The statement is refused by a trigger (restrict_violation, 23001). */
async function guarded(q, sql, params, message) {
  await assert.rejects(q(sql, params), (e) => {
    assert.equal(e.code, '23001', `unexpected error ${e.code} ${e.message}`);
    if (message) assert.match(e.message, message);
    return true;
  });
}

const TOKEN = "INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, $2, $3, now() + interval '1 day', $4)";

test('secret columns accept only 64 lowercase hex characters', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const bad = ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${HEX.slice(0, 63)}\n`, 'rpa_ck_' + 'A'.repeat(43)];
    for (const v of bad) {
      await refuses(q, TOKEN, [v, 'p', 1, 'admin'], 'tokens_hash_sha256');
      await refuses(q, "INSERT INTO client_keys (hash, name, created_by) VALUES ($1, 'k', 'admin')", [v], 'client_keys_hash_sha256');
      await refuses(q, "INSERT INTO sessions (id_hash, subject, expires_at) VALUES ($1, 'u', now() + interval '1 hour')", [v], 'sessions_id_hash_sha256');
    }
    await q(TOKEN, [HEX, 'p', 1, 'admin']);
    await q("INSERT INTO client_keys (hash, name, created_by) VALUES ($1, 'k', 'admin')", ['0123456789abcdef'.repeat(4)]);
    await q("INSERT INTO sessions (id_hash, subject, expires_at) VALUES ($1, 'u', now() + interval '1 hour')", [HEX]);
    await refuses(q, TOKEN, [HEX, 'p', 1, 'admin'], 'tokens_hash_unique');
  });
});

test('tokens: uses_left within 0 to 500', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await q(TOKEN, ['b'.repeat(64), 'p', 0, 'admin']);
    await q(TOKEN, ['c'.repeat(64), 'p', 500, 'admin']);
    await refuses(q, TOKEN, ['d'.repeat(64), 'p', -1, 'admin'], 'tokens_uses_left_range');
    await refuses(q, TOKEN, ['d'.repeat(64), 'p', 501, 'admin'], 'tokens_uses_left_range');
    await refuses(q, 'UPDATE tokens SET uses_left = uses_left - 1 WHERE hash = $1', ['b'.repeat(64)], 'tokens_uses_left_range');
    await refuses(q, "INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, 'p', 1, now() - interval '1 day', 'a')", ['d'.repeat(64)], 'tokens_expiry_window');
  });
});

test('tokens: the expiry window is 168 hours across a daylight-saving change, in any time zone', { skip: dbSkip }, async () => {
  await fresh(async (q, pool, schema) => {
    await inSchema(pool, schema, async (c) => {
      await c.query("SET LOCAL TimeZone = 'Europe/Berlin'");
      // 2027-03-28 is the spring change in Berlin: seven calendar days there are only 167 hours.
      const created = "'2027-03-25 12:00:00 Europe/Berlin'::timestamptz";
      const ins = (h) => `INSERT INTO tokens (hash, pool, uses_left, created_at, expires_at, created_by) VALUES ($1, 'p', 1, ${created}, ${created} + ${h}, 'a')`;
      await c.query(ins("interval '168 hours'"), ['e'.repeat(64)]);
      await c.query('SAVEPOINT s');
      await assert.rejects(c.query(ins("interval '168 hours 1 second'"), ['f'.repeat(64)]), (e) => e.constraint === 'tokens_expiry_window');
      await c.query('ROLLBACK TO s');
      // 7 calendar days would be 167 hours here; a column that meant days would then differ across zones.
      await c.query(ins("interval '167 hours'"), ['9'.repeat(64)]);
    });
  });
});

test('machines: unique name, status values, key and version sizes, token reference', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = "INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'finance', 'key-' || $1, $2)";
    for (const s of ['pending', 'active', 'revoked', 'released']) await q(ins, [`m-${s}`, s]);
    await refuses(q, ins, ['m-bad', 'enabled'], 'machines_status_valid');
    await refuses(q, ins.replace("'key-' || $1", "'key-other'"), ['m-active', 'active'], 'machines_name_unique');
    await refuses(q, ins, ['', 'active'], 'machines_name_valid');
    await refuses(q, "INSERT INTO machines (name, pool, public_key, status, enrolled_by_token) VALUES ('x', 'p', 'k', 'active', gen_random_uuid())", [], 'machines_enrolled_by_token_fkey');
    const t = await q(`${TOKEN} RETURNING id`, [HEX, 'finance', 1, 'admin']);
    await q("INSERT INTO machines (name, pool, public_key, status, enrolled_by_token) VALUES ('viaT', 'finance', 'k', 'active', $1)", [t.rows[0].id]);
    await q('DELETE FROM tokens WHERE id = $1', [t.rows[0].id]);
    assert.equal((await q("SELECT enrolled_by_token FROM machines WHERE name = 'viaT'")).rows[0].enrolled_by_token, null);
    // One key belongs to one pending or active name; revoked and released rows may share it.
    const same = ins.replace("'key-' || $1", "'same'");
    await q(same, ['dup-1', 'active']);
    await refuses(q, same, ['dup-2', 'active'], 'machines_public_key_live_key');
    await refuses(q, same, ['dup-2', 'pending'], 'machines_public_key_live_key');
    for (const s of ['revoked', 'released']) await q(same, [`dup-${s}`, s]);
    await refuses(q, "UPDATE machines SET status = 'active' WHERE name = 'dup-released'", [], 'machines_public_key_live_key');
  });
});

test('machines.public_key is capped at 1024 by the CHECK, below what the index can hold', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = "INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', $2, 'active')";
    // Random-looking text does not compress, so the index entry is as large as the key.
    const key = (n) => Array.from({ length: n }, (_, i) => ((i * 7919 + 13) % 94) + 33).map((c) => String.fromCharCode(c)).join('');
    await q(ins, ['k1024', key(1024)]);
    await refuses(q, ins, ['k1025', key(1025)], 'machines_public_key_valid');
    await refuses(q, ins, ['k3000', key(3000)], 'machines_public_key_valid');
    await refuses(q, "INSERT INTO machines (name, pool, public_key, status, version) VALUES ('v65', 'p', 'k', 'active', $1)", ['1'.repeat(65)], 'machines_version_valid');
    await q("INSERT INTO machines (name, pool, public_key, status, version) VALUES ('v64', 'p', 'k', 'active', $1)", ['1'.repeat(64)]);
  });
});

test('client keys: arrays without null, expiry and revocation after creation', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await q("INSERT INTO client_keys (hash, name, pools, queues, expires_at, created_by) VALUES ($1, 'k', '{finance,hr}', '{invoices}', now() + interval '30 days', 'admin')", [HEX]);
    assert.deepEqual((await q('SELECT pools, queues FROM client_keys')).rows[0], { pools: ['finance', 'hr'], queues: ['invoices'] });
    await refuses(q, "INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, 'k', ARRAY[NULL]::text[], 'a')", ['b'.repeat(64)], 'client_keys_pools_no_null');
    const ins = "INSERT INTO client_keys (hash, name, created_by, created_at, expires_at, revoked_at) VALUES ($1, 'k', 'a', now(), $2, $3)";
    await refuses(q, ins, ['c'.repeat(64), new Date(Date.now() - 1000), null], 'client_keys_expiry_after_creation');
    await refuses(q, ins, ['c'.repeat(64), null, new Date(Date.now() - 60000)], 'client_keys_revoked_after_creation');
    await q(ins, ['c'.repeat(64), null, null]);
    await q(ins, ['d'.repeat(64), new Date(Date.now() + 60000), new Date(Date.now() + 1000)]);
  });
});

test('client keys: a second value is a hash, whole or absent, never the first one, and its expiry after its making', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    // A row as the previous release writes it gets its first value's id and time.
    const made = (await q("INSERT INTO client_keys (hash, name, created_by) VALUES ($1, 'k', 'a') RETURNING id, value_id, value_created_at, created_at", [HEX])).rows[0];
    assert.match(made.value_id, /^[0-9a-f-]{36}$/);
    assert.equal(made.value_created_at.getTime(), made.created_at.getTime());
    const set = 'UPDATE client_keys SET next_value_id = $2, next_hash = $3, next_created_at = now(), next_expires_at = $4 WHERE id = $1';
    for (const v of ['A'.repeat(64), 'rpa_ck_' + 'A'.repeat(43), 'b'.repeat(63)]) await refuses(q, set, [made.id, UUID, v, null], 'client_keys_next_hash_sha256');
    await refuses(q, set, [made.id, UUID, HEX, null], 'client_keys_values_differ');
    await refuses(q, set, [made.id, made.value_id, 'b'.repeat(64), null], 'client_keys_values_differ');
    await refuses(q, set, [made.id, UUID, 'b'.repeat(64), new Date(Date.now() - 60000)], 'client_keys_next_expiry_after_creation');
    await refuses(q, 'UPDATE client_keys SET next_hash = $2 WHERE id = $1', [made.id, 'b'.repeat(64)], 'client_keys_next_whole');
    await refuses(q, 'UPDATE client_keys SET next_expires_at = now() + interval \'1 day\' WHERE id = $1', [made.id], 'client_keys_next_whole');
    await q(set, [made.id, UUID, 'b'.repeat(64), new Date(Date.now() + 60000)]);
    const other = (await q("INSERT INTO client_keys (hash, name, created_by) VALUES ($1, 'k2', 'a') RETURNING id", ['c'.repeat(64)])).rows[0];
    await refuses(q, set, [other.id, '22222222-2222-4222-8222-222222222222', 'b'.repeat(64), null], 'client_keys_next_hash_unique');
  });
});

test('leader: one row, epoch never goes down, row never deleted', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await refuses(q, 'INSERT INTO leader (id, epoch) VALUES (false, 1)', [], 'leader_single_row');
    await refuses(q, 'INSERT INTO leader (id, epoch) VALUES (true, 1)', [], 'leader_pkey');
    await guarded(q, 'UPDATE leader SET epoch = -1', [], /epoch cannot go down/);
    const take = "UPDATE leader SET epoch = epoch + 1, holder = $1, renewed_at = now() WHERE holder IS NULL OR renewed_at < now() - interval '10 seconds' RETURNING epoch";
    assert.equal((await q(take, ['a'])).rows[0].epoch, '1');
    assert.equal((await q(take, ['b'])).rowCount, 0);
    assert.equal((await q('UPDATE leader SET epoch = 1, holder = NULL RETURNING epoch')).rows[0].epoch, '1', 'the same epoch is allowed');
    await q('UPDATE leader SET epoch = 7');
    await guarded(q, 'UPDATE leader SET epoch = 6', [], /epoch cannot go down/);
    await guarded(q, 'DELETE FROM leader', [], /cannot be deleted/);
    assert.equal((await q('SELECT epoch FROM leader')).rows[0].epoch, '7');
  });
});

const CHANNEL = '0123456789abcdef'.repeat(2);
const CHANNEL_ROW = "INSERT INTO channels (id, machine_id, client_key_id, lease_until) VALUES ($1, $2, $3, now() + interval '10 minutes')";

/** A machine and a client key for channel rows: [machineId, keyId]. */
async function channelOwners(q, n = 1) {
  const m = await q("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'finance', 'k-' || $1, 'active') RETURNING id::text", [`m-${n}`]);
  const k = await q("INSERT INTO client_keys (hash, name, created_by) VALUES ($1, 'k', 'admin') RETURNING id::text", [String(n).repeat(64)]);
  return [m.rows[0].id, k.rows[0].id];
}

test('channels: no column for a secret; the id, the machine, the key and the lease are checked', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const cols = await q("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'channels' ORDER BY ordinal_position");
    assert.deepEqual(cols.rows.map((r) => r.column_name), ['id', 'machine_id', 'client_key_id', 'opened_at', 'lease_until']);
    const [machine, key] = await channelOwners(q);
    for (const bad of ['', CHANNEL.toUpperCase(), `${CHANNEL}0`, CHANNEL.slice(1), `${CHANNEL.slice(0, 31)}g`, `rpa_ch_${'a'.repeat(25)}`]) {
      await refuses(q, CHANNEL_ROW, [bad, machine, key], 'channels_id_valid');
    }
    await refuses(q, CHANNEL_ROW, [CHANNEL, UUID, key], 'channels_machine_id_fkey');
    await refuses(q, CHANNEL_ROW, [CHANNEL, machine, UUID], 'channels_client_key_id_fkey');
    await refuses(q, "INSERT INTO channels (id, machine_id, client_key_id, lease_until) VALUES ($1, $2, $3, now())", [CHANNEL, machine, key], 'channels_lease_after_open');
    await q(CHANNEL_ROW, [CHANNEL, machine, key]);
    await refuses(q, CHANNEL_ROW, [CHANNEL, machine, key], 'channels_pkey');
  });
});

test('channels: a row goes with its machine and with its client key', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const [m1, k1] = await channelOwners(q, 1);
    const [m2, k2] = await channelOwners(q, 2);
    await q(CHANNEL_ROW, ['a'.repeat(32), m1, k1]);
    await q(CHANNEL_ROW, ['b'.repeat(32), m2, k2]);
    await q(CHANNEL_ROW, ['c'.repeat(32), m2, k1]);
    await q('DELETE FROM machines WHERE id = $1', [m1]);
    await q('DELETE FROM client_keys WHERE id = $1', [k2]);
    assert.deepEqual((await q('SELECT id FROM channels')).rows, [{ id: 'c'.repeat(32) }]);
  });
});

test('channels: the sweep and a machine\'s rows use their indexes', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const idx = await q("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'channels' ORDER BY indexname");
    assert.deepEqual(idx.rows.map((r) => r.indexname), ['channels_lease_until_idx', 'channels_machine_id_idx', 'channels_pkey']);
    assert.match(idx.rows[0].indexdef, /\(lease_until\)/);
    assert.match(idx.rows[1].indexdef, /\(machine_id\)/);
  });
});

const OUTBOX = 'INSERT INTO audit_outbox (source, source_instance, source_seq, event) VALUES ($1, $2, $3, $4) RETURNING seq';
const I1 = '22222222-2222-4222-8222-222222222222';

test('audit outbox: uniqueness per source, instance and sequence; event shape and sizes', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const a = await q(OUTBOX, ['node-1', I1, 1, '{"type":"bot.run"}']);
    const b = await q(OUTBOX, ['node-1', I1, 2, '{"type":"bot.run"}']);
    assert.ok(BigInt(b.rows[0].seq) > BigInt(a.rows[0].seq));
    await q(OUTBOX, ['node-2', I1, 1, '{"type":"bot.run"}']);
    // A restarted poster: same source, new instance, counter starts at 1 again: stored.
    await q(OUTBOX, ['node-1', UUID, 1, '{"type":"bot.run"}']);
    await refuses(q, OUTBOX, ['node-1', I1, 1, '{"type":"bot.run"}'], 'audit_outbox_source_unique');
    await refuses(q, OUTBOX, ['node-3', I1, 1, '[1]'], 'audit_outbox_event_object');
    await refuses(q, OUTBOX, ['node-3', I1, 1, JSON.stringify({ pad: 'x'.repeat(65536) })], 'audit_outbox_event_size');
    await q(OUTBOX, ['node-3', I1, 1, JSON.stringify({ pad: 'x'.repeat(65000) })]);
    await assert.rejects(q("INSERT INTO audit_outbox (source, source_seq, event) VALUES ('s', 1, '{}')"), { code: '23502' }); // source_instance is required
    await refuses(q, 'UPDATE audit_outbox SET attempts = -1', [], 'audit_outbox_attempts_nonnegative');
    await refuses(q, "UPDATE audit_outbox SET last_error = repeat('e', 2049) WHERE source = 'node-2'", [], 'audit_outbox_last_error_size');
    await q("UPDATE audit_outbox SET last_error = repeat('e', 2048) WHERE source = 'node-2'");
    await refuses(q, "UPDATE audit_outbox SET delivered_at = now(), abandoned_at = now() WHERE source = 'node-2'", [], 'audit_outbox_one_outcome');
  });
});

test('audit outbox: only delivery bookkeeping changes, and only a delivered row is deleted', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = async (n) => (await q(OUTBOX, ['s', I1, n, '{"type":"t"}'])).rows[0].seq;
    const seq = await ins(1);
    for (const [col, val] of [
      ['source', "'other'"],
      ['source_instance', `'${UUID}'`],
      ['source_seq', '5'],
      ['event', `'{"type":"changed"}'`],
      ['created_at', "now() + interval '1 hour'"],
    ]) {
      await guarded(q, `UPDATE audit_outbox SET ${col} = ${val} WHERE seq = ${seq}`, [], /cannot be changed/);
    }
    // seq is a GENERATED ALWAYS identity: the database itself refuses to update it.
    await assert.rejects(q(`UPDATE audit_outbox SET seq = 999 WHERE seq = ${seq}`), { code: '428C9' });
    // Allowed: the retry bookkeeping (attempts, next_attempt_at, last_error, failing_since) and the two marks, once.
    await q("UPDATE audit_outbox SET attempts = attempts + 1, next_attempt_at = now() + interval '1 minute', last_error = 'boom', failing_since = now() WHERE seq = $1", [seq]);
    // Not allowed: deleting an undelivered row.
    await guarded(q, 'DELETE FROM audit_outbox WHERE seq = $1', [seq], /undelivered audit event cannot be deleted/);
    await q('UPDATE audit_outbox SET delivered_at = now() WHERE seq = $1', [seq]);
    // A delivered row is deleted only once it is a day old (the least RPA_CONTROL_AUDIT_RETENTION_DAYS allows).
    await guarded(q, 'DELETE FROM audit_outbox WHERE seq = $1', [seq], /kept for at least a day/);
    await age(q, seq, '25 hours');
    assert.equal((await q('DELETE FROM audit_outbox WHERE seq = $1', [seq])).rowCount, 1);
    const seq2 = await ins(2);
    await guarded(q, 'DELETE FROM audit_outbox WHERE seq = $1', [seq2], null);
    // An event given up after its days of retries (abandoned) is kept for good: it never reached the receiver.
    await q('UPDATE audit_outbox SET abandoned_at = now() WHERE seq = $1', [seq2]);
    await age(q, seq2, '400 days');
    await guarded(q, 'DELETE FROM audit_outbox WHERE seq = $1', [seq2], /undelivered audit event cannot be deleted/);
  });
});

/** Moves a row's times back, as time passing would: the owner turns the guard off for one transaction (tests only). */
async function age(q, seq, interval) {
  await q(`DO $$ BEGIN
    ALTER TABLE audit_outbox DISABLE TRIGGER audit_outbox_guard_update;
    UPDATE audit_outbox SET created_at = created_at - interval '${interval}', delivered_at = delivered_at - interval '${interval}',
      abandoned_at = abandoned_at - interval '${interval}' WHERE seq = ${Number(seq)};
    ALTER TABLE audit_outbox ENABLE TRIGGER audit_outbox_guard_update;
  END $$`);
}

test('audit outbox: the delivery marks are written once, at the time of their transaction, and the table is never truncated', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = async (n) => (await q(OUTBOX, ['s', I1, n, '{"type":"t"}'])).rows[0].seq;
    // Delivered: the mark cannot be moved, cleared or joined by an abandoned mark.
    const d = await ins(1);
    await guarded(q, "UPDATE audit_outbox SET delivered_at = now() - interval '2 days' WHERE seq = $1", [d], /time of its transaction/);
    await guarded(q, "UPDATE audit_outbox SET delivered_at = now() + interval '1 hour' WHERE seq = $1", [d], /time of its transaction/);
    await q('UPDATE audit_outbox SET delivered_at = now() WHERE seq = $1', [d]);
    await guarded(q, 'UPDATE audit_outbox SET delivered_at = NULL WHERE seq = $1', [d], /delivery mark of an audit event cannot be changed/);
    await guarded(q, 'UPDATE audit_outbox SET delivered_at = now() WHERE seq = $1', [d], /delivery mark of an audit event cannot be changed/);
    await guarded(q, "UPDATE audit_outbox SET delivered_at = delivered_at - interval '2 days' WHERE seq = $1", [d], /delivery mark of an audit event cannot be changed/);
    await guarded(q, 'UPDATE audit_outbox SET abandoned_at = now() WHERE seq = $1', [d], /delivered audit event cannot be marked abandoned/);
    // Abandoned: the same, the other way round.
    const a = await ins(2);
    await guarded(q, "UPDATE audit_outbox SET abandoned_at = now() - interval '8 days' WHERE seq = $1", [a], /time of its transaction/);
    await q('UPDATE audit_outbox SET abandoned_at = now() WHERE seq = $1', [a]);
    await guarded(q, 'UPDATE audit_outbox SET abandoned_at = NULL WHERE seq = $1', [a], /abandoned mark of an audit event cannot be changed/);
    await guarded(q, 'UPDATE audit_outbox SET abandoned_at = now() WHERE seq = $1', [a], /abandoned mark of an audit event cannot be changed/);
    await guarded(q, 'UPDATE audit_outbox SET delivered_at = now() WHERE seq = $1', [a], /abandoned audit event cannot be marked delivered/);
    await guarded(q, 'UPDATE audit_outbox SET abandoned_at = NULL, delivered_at = now() WHERE seq = $1', [a], /abandoned/);
    // An undelivered row cannot be marked delivered long ago, to be deleted at once.
    const u = await ins(3);
    await guarded(q, "UPDATE audit_outbox SET delivered_at = '2000-01-01' WHERE seq = $1", [u], /time of its transaction/);
    // Both marks at once: the table's own rule.
    await refuses(q, 'UPDATE audit_outbox SET delivered_at = now(), abandoned_at = now() WHERE seq = $1', [u], 'audit_outbox_one_outcome');
    // The rows are all still there, and the table cannot be emptied at once.
    await guarded(q, 'TRUNCATE audit_outbox', [], /cannot be truncated/);
    assert.equal((await q('SELECT count(*)::int AS n FROM audit_outbox')).rows[0].n, 3);
  });
});

test('audit outbox: delivery and retention indexes are partial on the outcome columns', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const r = await q("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'audit_outbox'");
    const def = (n) => r.rows.find((x) => x.indexname === n)?.indexdef ?? '';
    assert.match(def('audit_outbox_pending_idx'), /WHERE \(\(delivered_at IS NULL\) AND \(abandoned_at IS NULL\)\)/);
    assert.match(def('audit_outbox_finished_idx'), /WHERE \(\(delivered_at IS NOT NULL\) OR \(abandoned_at IS NOT NULL\)\)/);
    // The abandoned events have an index of their own, so counting them reads no other row (0012).
    assert.match(def('audit_outbox_abandoned_idx'), /\(abandoned_at\) WHERE \(abandoned_at IS NOT NULL\)$/);
  });
});

test('queues and items: statuses, defaults, lock rule, unique reference, queue keys never change', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    // Every queue names what it feeds (0018): a queue without a target is refused before any CHECK is looked at.
    await assert.rejects(q("INSERT INTO queues (name) VALUES ('invoices')"), (e) => e.code === '23502' && e.column === 'target');
    await makeQueues({ query: q }, ['invoices']);
    assert.deepEqual((await q('SELECT max_attempts, visibility_s, retention_days FROM queues')).rows[0], { max_attempts: 3, visibility_s: 3600, retention_days: 30 });
    await refuses(q, "INSERT INTO queues (name, target, max_attempts) VALUES ('x', 'browser', 0)", [], 'queues_max_attempts_positive');
    // A queue's lock is in the protocol's lock range, 30 to 3,600 seconds.
    await refuses(q, "INSERT INTO queues (name, target, visibility_s) VALUES ('x', 'browser', 29)", [], 'queues_visibility_range');
    await refuses(q, "INSERT INTO queues (name, target, visibility_s) VALUES ('x', 'browser', 3601)", [], 'queues_visibility_range');

    const statuses = (await q("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'items_status_valid' AND connamespace = current_schema()::regnamespace")).rows[0].def;
    assert.deepEqual([...statuses.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort(), ['deferred', 'done', 'failed', 'in_progress', 'new', 'review']);

    const ins = 'INSERT INTO items (queue, reference, status, defer_until) VALUES ($1, $2, $3, $4)';
    for (const s of ['new', 'done', 'failed', 'review']) await q(ins, ['invoices', `r-${s}`, s, null]);
    await refuses(q, ins, ['invoices', 'r-ab', 'abandoned', null], 'items_status_valid');
    await q(ins, ['invoices', 'r-deferred', 'deferred', new Date(Date.now() + 3600_000)]);
    await refuses(q, ins, ['invoices', 'r-d2', 'deferred', null], 'items_deferred_has_time');
    await refuses(q, ins, ['invoices', 'r-x', 'queued', null], 'items_status_valid');
    await refuses(q, ins, ['invoices', 'r-new', 'new', null], 'items_queue_reference_key');
    await refuses(q, ins, ['nope', 'r-n', 'new', null], 'items_queue_fkey');
    // (PostgreSQL checks CHECK constraints by name: the claimer is given, so the lock rule is the one that refuses.)
    await refuses(q, "INSERT INTO items (queue, reference, status, claimed_by, watcher) VALUES ('invoices', 'r-ip', 'in_progress', gen_random_uuid(), 'w1')", [], 'items_claimed_has_lock');
    // An item in progress names its claimer (client key and watcher), which the limit counts.
    await refuses(q, "INSERT INTO items (queue, reference, status, lock_token, locked_until) VALUES ('invoices', 'r-ip', 'in_progress', gen_random_uuid(), now() + interval '10 minutes')", [], 'items_claimed_has_claimer');
    await q(`INSERT INTO items (queue, reference, status, lock_token, locked_until, claimed_by, watcher)
             VALUES ('invoices', 'r-ip', 'in_progress', gen_random_uuid(), now() + interval '10 minutes', gen_random_uuid(), 'w1')`);
    await refuses(q, "UPDATE items SET outcome = 'failed' WHERE reference = 'r-ip'", [], 'items_outcome_valid');
    await refuses(q, 'UPDATE items SET attempts = -1', [], 'items_attempts_nonnegative');
    await q("INSERT INTO queues (name, target) VALUES ('other', 'browser')");
    await q(ins, ['other', 'r-new', 'new', null]);
    await q("INSERT INTO items (queue) VALUES ('invoices'), ('invoices')");
    // Neither a delete nor a rename of a queue that has items (names never change: access is held by name).
    await refuses(q, "DELETE FROM queues WHERE name = 'invoices'", [], 'items_queue_fkey');
    await refuses(q, "UPDATE queues SET name = 'renamed' WHERE name = 'invoices'", [], 'items_queue_fkey');
  });
});

test('items: a new item has no time; the sweeper update passes and uses the deferred index', { skip: dbSkip }, async () => {
  await fresh(async (q, pool, schema) => {
    await makeQueues({ query: q }, ['q']);
    await refuses(q, "INSERT INTO items (queue, status, defer_until) VALUES ('q', 'new', now() + interval '1 hour')", [], 'items_new_has_no_time');
    await refuses(q, "INSERT INTO items (queue, status, defer_until) VALUES ('q', 'new', now() - interval '1 hour')", [], 'items_new_has_no_time');
    await q("INSERT INTO items (queue, status, defer_until) VALUES ('q', 'deferred', now() + interval '1 hour')");
    await refuses(q, "UPDATE items SET status = 'new'", [], 'items_new_has_no_time');
    // The sweeper: items whose time has come become new, with the time cleared.
    await q("INSERT INTO items (queue, status, defer_until) VALUES ('q', 'deferred', now() - interval '1 minute')");
    const sweep = "UPDATE items SET status = 'new', defer_until = NULL WHERE status = 'deferred' AND defer_until <= now()";
    assert.equal((await q(sweep)).rowCount, 1);
    assert.deepEqual((await q('SELECT status, count(*)::int AS n FROM items GROUP BY 1 ORDER BY 1')).rows, [{ status: 'deferred', n: 1 }, { status: 'new', n: 1 }]);
    // With many deferred items the sweeper finds the due ones through items_deferred_idx.
    await inSchema(pool, schema, async (c) => {
      await c.query("INSERT INTO items (queue, status, defer_until) SELECT 'q', 'deferred', now() + g * interval '1 minute' FROM generate_series(1, 5000) g");
      await c.query("INSERT INTO items (queue) SELECT 'q' FROM generate_series(1, 5000)");
      await c.query('ANALYZE items');
      const plan = await c.query(`EXPLAIN ${sweep}`);
      assert.match(plan.rows.map((r) => r['QUERY PLAN']).join('\n'), /items_deferred_idx/);
    });
  });
});

test('items: failure_kind values and the statuses that may carry one', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await makeQueues({ query: q }, ['q']);
    const ins = "INSERT INTO items (queue, status, failure_kind) VALUES ('q', $1, $2)";
    for (const s of ['failed', 'review']) for (const k of ['business', 'system', 'cancelled', null]) await q(ins, [s, k]);
    await refuses(q, ins, ['failed', 'other'], 'items_failure_kind_valid');
    for (const s of ['new', 'done']) await refuses(q, ins, [s, 'system'], 'items_failure_kind_status');
    await refuses(q, "INSERT INTO items (queue, status, failure_kind, defer_until) VALUES ('q', 'deferred', 'system', now())", [], 'items_failure_kind_status');
  });
});

test('items: payload and result within the compact limit are stored however long their text form; the backstop past it; the length of error', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await makeQueues({ query: q }, ['q']);
    const ins = (column, value) => q(`INSERT INTO items (queue, ${column}) VALUES ('q', $1) RETURNING octet_length(${column}::text) AS n`, [value]).then((r) => r.rows[0].n);
    // The worst case a compact payload of at most 262,144 bytes can be (migration 0013): 37,448 times 5e-324, which
    // PostgreSQL writes as "0." and 324 digits, each after ", ".
    const worst = JSON.stringify({ '': Array(37448).fill(5e-324) });
    assert.equal(Buffer.byteLength(worst), 262142);
    for (const column of ['payload', 'result']) assert.equal(await ins(column, worst), 12282950, column);
    // As negative numbers and as the largest number in full, within 262,144 compact bytes too.
    const negative = JSON.stringify({ '': Array(32767).fill(-5e-324) });
    assert.ok(Buffer.byteLength(negative) <= 262144);
    assert.ok((await ins('payload', negative)) <= 12320768);
    const large = JSON.stringify({ '': Array(37448).fill(1e308) });
    assert.ok(Buffer.byteLength(large) <= 262144);
    assert.equal(await ins('payload', large), 6 + 37448 * 309 + 37447 * 2 + 2);
    // The backstop: one byte of text form over 47 * 262,144 is refused, whatever the compact size.
    const text = (bytes) => JSON.stringify({ a: 'x'.repeat(bytes - 9) }); // {"a": "…"} as PostgreSQL writes it: 9 bytes of structure
    assert.equal(await ins('payload', text(12320768)), 12320768);
    await refuses(q, "INSERT INTO items (queue, payload) VALUES ('q', $1)", [text(12320769)], 'items_payload_size');
    await refuses(q, "INSERT INTO items (queue, result) VALUES ('q', $1)", [text(12320769)], 'items_result_size');
    // Multi-byte text counts in bytes, and compressible text still counts in full.
    await refuses(q, "INSERT INTO items (queue, payload) VALUES ('q', $1)", [JSON.stringify({ a: 'é'.repeat(6160385) })], 'items_payload_size');
    await q("INSERT INTO items (queue, error) VALUES ('q', repeat('e', 8192))");
    await refuses(q, "INSERT INTO items (queue, error) VALUES ('q', repeat('e', 8193))", [], 'items_error_size');
  });
});

test('sessions and settings: shape and size caps', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await refuses(q, "INSERT INTO sessions (id_hash, subject, created_at, expires_at) VALUES ($1, 'u', now(), now() - interval '1 s')", [HEX], 'sessions_expiry_after_creation');
    await refuses(q, "INSERT INTO sessions (id_hash, subject, expires_at, claims) VALUES ($1, 'u', now() + interval '1 h', $2)", [HEX, JSON.stringify({ p: 'x'.repeat(16384) })], 'sessions_claims_size');
    await q("INSERT INTO sessions (id_hash, subject, expires_at, claims) VALUES ($1, 'u', now() + interval '1 h', $2)", [HEX, JSON.stringify({ p: 'x'.repeat(16000) })]);
    await q("INSERT INTO settings (key, value) VALUES ('retention', '{\"days\": 30}')");
    await assert.rejects(q("INSERT INTO settings (key, value) VALUES ('retention', '1')"), { code: '23505' });
    await refuses(q, "INSERT INTO settings (key, value) VALUES ('big', $1)", [JSON.stringify({ p: 'x'.repeat(65536) })], 'settings_value_size');
    await q("INSERT INTO settings (key, value) VALUES ('ok', $1)", [JSON.stringify({ p: 'x'.repeat(65000) })]);
  });
});

test('storage options: items and machines leave room for updates', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const r = await q("SELECT relname, reloptions FROM pg_class WHERE relname IN ('items', 'machines') AND relnamespace = current_schema()::regnamespace");
    const opts = Object.fromEntries(r.rows.map((x) => [x.relname, x.reloptions]));
    assert.deepEqual([...opts.machines].sort(), ['fillfactor=85']);
    assert.deepEqual(
      [...opts.items].sort(),
      ['autovacuum_analyze_scale_factor=0.02', 'autovacuum_vacuum_scale_factor=0.02', 'fillfactor=85'],
    );
  });
});

test('the claim query takes the highest priority, oldest first, and skips locked rows', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await makeQueues(c, ['q']);
      await c.query("INSERT INTO items (queue, reference, priority) VALUES ('q', 'low-old', 0), ('q', 'high-old', 5), ('q', 'high-new', 5), ('q', 'low-new', 0)");
      await c.query("INSERT INTO items (queue, reference, priority, status, defer_until) VALUES ('q', 'future', 99, 'deferred', now() + interval '1 hour')");
    });
    const claim = "SELECT reference FROM items WHERE queue = 'q' AND status = 'new' ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED";
    const clients = [await pool.connect(), await pool.connect(), await pool.connect()];
    try {
      for (const c of clients) {
        await c.query('BEGIN');
        await c.query(`SET LOCAL search_path TO "${schema}"`);
      }
      const got = [];
      for (const c of clients) got.push((await c.query(claim)).rows[0].reference);
      assert.deepEqual(got, ['high-old', 'high-new', 'low-old'], 'three concurrent claimers get three different items, never the deferred one');
    } finally {
      for (const c of clients) {
        await c.query('ROLLBACK').catch(() => {});
        c.release();
      }
    }
  });
});

test('the claim reads a few blocks however many deferred items wait in the queue', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await makeQueues(c, ['q']);
      await c.query("INSERT INTO items (queue, priority, status, defer_until) SELECT 'q', g % 10, 'deferred', now() + interval '1 day' + g * interval '1 second' FROM generate_series(1, 10000) g");
      await c.query("INSERT INTO items (queue, priority, reference) VALUES ('q', 0, 'the-one')");
      await c.query('ANALYZE items');
      const plan = await c.query(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM items WHERE queue = $1 AND status = 'new' ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED",
        ['q'],
      );
      const root = plan.rows[0]['QUERY PLAN'][0].Plan;
      const text = JSON.stringify(root);
      assert.match(text, /items_claim_idx/);
      assert.doesNotMatch(text, /"Node Type":"Sort"/);
      const blocks = (n) => (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0);
      assert.ok(blocks(root) < 20, `the claim read ${blocks(root)} shared blocks`);
    });
  });
});

test('the sweeper index serves deferred items by time', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await makeQueues(c, ['q']);
      await c.query("INSERT INTO items (queue, status, defer_until) SELECT 'q', 'deferred', now() + g * interval '1 second' FROM generate_series(1, 5000) g");
      await c.query("INSERT INTO items (queue) SELECT 'q' FROM generate_series(1, 5000)");
      await c.query('ANALYZE items');
      const plan = await c.query("EXPLAIN SELECT id FROM items WHERE status = 'deferred' AND defer_until <= now() + interval '10 seconds'");
      assert.match(plan.rows.map((r) => r['QUERY PLAN']).join('\n'), /items_deferred_idx/);
    });
  });
});

// The runtime role has data rights only (README, "Database roles"). Needs RPA_CONTROL_TEST_APP_DATABASE_URL.
test('the runtime role can work with rows but cannot change the schema or delete an undelivered audit event', { skip: appSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const app = newAppPool();
    const as = (sql, params) => inSchema(app, schema, (c) => c.query(sql, params));
    try {
      // What a queue feeds, and the queue: both written at run time by the service.
      await makeQueues({ query: as }, ['q']);
      const id = (await as("INSERT INTO items (queue, reference) VALUES ('q', 'r') RETURNING id")).rows[0].id;
      await as("UPDATE items SET status = 'done' WHERE id = $1", [id]);
      assert.equal((await as('DELETE FROM items WHERE id = $1', [id])).rowCount, 1);
      // The records of resumable channels: written, moved forward and deleted at run time.
      const [machine, key] = await channelOwners(as);
      await as(CHANNEL_ROW, [CHANNEL, machine, key]);
      await as("UPDATE channels SET lease_until = now() + interval '20 minutes' WHERE id = $1", [CHANNEL]);
      assert.equal((await as('DELETE FROM channels WHERE id = $1', [CHANNEL])).rowCount, 1);

      await assert.rejects(as('CREATE TABLE x (id int)'), { code: '42501' });
      await assert.rejects(as('DROP TABLE items'), { code: '42501' });
      await assert.rejects(as('DROP TRIGGER leader_guard_update ON leader'), { code: '42501' });
      await assert.rejects(as('ALTER TABLE leader DISABLE TRIGGER ALL'), { code: '42501' });
      await assert.rejects(as('TRUNCATE leader'), { code: '42501' });
      // The bookkeeping tables are read-only for the runtime role: only the owner role writes them.
      assert.ok((await as('SELECT count(*) FROM schema_migrations')).rowCount === 1);
      await as('SELECT id FROM schema_migrations_lock');
      await assert.rejects(as("INSERT INTO schema_migrations (version, name, checksum) VALUES (99, 'x', $1)", [HEX]), { code: '42501' });
      await assert.rejects(as("UPDATE schema_migrations SET name = 'x'"), { code: '42501' });
      await assert.rejects(as('DELETE FROM schema_migrations'), { code: '42501' });
      await assert.rejects(as('UPDATE schema_migrations_lock SET id = id'), { code: '42501' });
      await assert.rejects(as('DELETE FROM schema_migrations_lock'), { code: '42501' });

      const seq = (await as(OUTBOX, ['s', I1, 1, '{"type":"t"}'])).rows[0].seq;
      await guarded(as, 'DELETE FROM audit_outbox WHERE seq = $1', [seq], /undelivered/);
      await as('UPDATE audit_outbox SET delivered_at = now() WHERE seq = $1', [seq]);
      await guarded(as, 'DELETE FROM audit_outbox WHERE seq = $1', [seq], /kept for at least a day/);
      await guarded(as, 'UPDATE audit_outbox SET delivered_at = NULL WHERE seq = $1', [seq], /cannot be changed/);
      await assert.rejects(as('ALTER TABLE audit_outbox DISABLE TRIGGER audit_outbox_guard_update'), { code: '42501' });
      await assert.rejects(as('TRUNCATE audit_outbox'), { code: '42501' });
      await age((sql, params) => inSchema(pool, schema, (c) => c.query(sql, params)), seq, '2 days');
      assert.equal((await as('DELETE FROM audit_outbox WHERE seq = $1', [seq])).rowCount, 1);
    } finally {
      await app.end();
    }
  });
});

// The size of a work queue item's payload and result through RPA Queue's service: the protocol's rule (262,144 bytes as
// compact JSON, as JSON.stringify writes it) is the rule, whatever the database's text form of the value is (migration
// 0013). The work queues run only in RPA Queue (role.mjs), so these run with its role and its RPA_QUEUE_ settings.
const compact = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** RPA Queue's service on a fresh database with the queue `invoices` (feeding the browser) and a client key for it: post(path, body). */
async function withQueue(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    await makeQueues(pool, ['invoices']);
    const key = (await createClientKey(pool, { name: 'n8n', queues: ['invoices'], by: ADMIN_KEY_ACTOR })).secret;
    const control = createControl({ config: queueConfig(), pool, log: memoryLog().log });
    await control.listen(LOOPBACK);
    const post = async (path, body) => {
      const res = await fetch(`${control.address('service')}${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
    };
    try {
      await fn({ pool, post });
    } finally {
      await control.close(0);
    }
  });
}

test('a payload and a result up to 262,144 bytes as compact JSON are accepted, however long the database writes them; one byte more is too_large', { skip: dbSkip, timeout: 120_000 }, async () => {
  await withQueue(async ({ pool, post }) => {
    const limit = QUEUE_LIMITS.maxPayloadBytes;
    assert.equal(limit, 262144);
    // 100,000 zeros (200,007 bytes compact, about 300,000 as the database writes it, with a space after each comma).
    const zeros = { x: Array(100000).fill(0) };
    assert.equal(compact(zeros), 200007);
    // A string up to the limit exactly (the database writes it one byte longer).
    const exact = { x: 'a'.repeat(limit - 8) };
    assert.equal(compact(exact), limit);
    // The numbers the database writes longest: 12,282,950 bytes as text.
    const tiny = { '': Array(37448).fill(5e-324) };
    assert.ok(compact(tiny) <= limit);
    const added = await post('/v1/queues/invoices/items', { items: [{ payload: zeros }, { payload: exact }, { payload: tiny }] });
    assert.equal(added.status, 200, added.text.slice(0, 300));
    assert.equal(parseQueueAddAnswer(added.text).added.length, 3);
    const stored = (await pool.query('SELECT octet_length(payload::text) AS n FROM items ORDER BY id')).rows.map((r) => r.n);
    assert.ok(stored[0] > limit && stored[1] > limit && stored[2] > limit, `longer as stored: ${stored}`);

    // One byte over the compact limit: refused before anything is stored, at the field.
    const over = await post('/v1/queues/invoices/items', { items: [{ payload: { x: 'a'.repeat(limit - 7) } }] });
    assert.equal(over.status, 413, over.text);
    assert.equal(over.json.error, 'too_large');
    assert.equal(over.json.message, 'The request is not valid: the field items.0.payload is too large.');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM items')).rows[0].n, 3, 'nothing of the refused add is stored');

    // Claimed back as they were sent, and completed with a result up to the limit.
    const claim = await post('/v1/queues/invoices/next', { max: 3, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 10 });
    assert.equal(claim.status, 200, claim.text.slice(0, 300));
    const items = parseQueueClaimAnswer(claim.text).items;
    assert.deepEqual(items.map((i) => i.payload), [zeros, exact, tiny]);
    const results = [tiny, exact];
    for (const [i, result] of results.entries()) {
      const done = await post(`/v1/items/${items[i].id}/complete`, { lockToken: items[i].lockToken, outcome: 'done', result });
      assert.equal(done.status, 200, done.text.slice(0, 300));
    }
    const overResult = await post(`/v1/items/${items[2].id}/complete`, { lockToken: items[2].lockToken, outcome: 'done', result: { x: 'a'.repeat(limit - 7) } });
    assert.equal(overResult.status, 413, overResult.text);
    assert.equal(overResult.json.error, 'too_large');
    assert.equal(overResult.json.message, 'The request is not valid: the field result is too large.');
    assert.deepEqual((await pool.query('SELECT result FROM items ORDER BY id')).rows.map((r) => r.result), [tiny, exact, null]);
  });
});

test('a payload or a result PostgreSQL cannot store (a NUL, a lone surrogate) is 400 invalid_message, never a 500, and nothing is written', { skip: dbSkip, timeout: 120_000 }, async () => {
  await withQueue(async ({ pool, post }) => {
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM items')).rows[0].n;
    // JSON.stringify writes both as escapes ("\u0000", "\ud800"): the body is valid UTF-8, and JSON.parse reads them back.
    const nul = { x: 'a\u0000b' };
    const surrogate = { x: '\ud800' };
    const nulName = { 'a\u0000': 1 };
    for (const [payload, message] of [
      [nul, 'The request is not valid: the field items.0.payload is missing or not valid.'],
      [nulName, 'The request is not valid: the field items.0.payload is missing or not valid.'],
      [surrogate, 'The request is not valid: the body is not a JSON object.'],
    ]) {
      const added = await post('/v1/queues/invoices/items', { items: [{ payload }] });
      assert.equal(added.status, 400, added.text);
      assert.equal(added.json.error, 'invalid_message');
      assert.equal(added.json.message, message);
    }
    assert.equal(await count(), 0, 'nothing of the refused adds is stored');

    const added = await post('/v1/queues/invoices/items', { items: [{ payload: { n: 1 } }] });
    assert.equal(added.status, 200, added.text);
    const claim = await post('/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 10 });
    assert.equal(claim.status, 200, claim.text);
    const [item] = parseQueueClaimAnswer(claim.text).items;
    for (const [result, message] of [
      [nul, 'The request is not valid: the field result is missing or not valid.'],
      [surrogate, 'The request is not valid: the body is not a JSON object.'],
    ]) {
      const done = await post(`/v1/items/${item.id}/complete`, { lockToken: item.lockToken, outcome: 'done', result });
      assert.equal(done.status, 400, done.text);
      assert.equal(done.json.error, 'invalid_message');
      assert.equal(done.json.message, message);
    }
    const failed = await post(`/v1/items/${item.id}/complete`, { lockToken: item.lockToken, outcome: 'business', error: 'a\u0000b' });
    assert.equal(failed.status, 400, failed.text);
    assert.equal(failed.json.message, 'The request is not valid: the field error is missing or not valid.');
    const { rows: [row] } = await pool.query('SELECT status, result FROM items WHERE id = $1', [item.id]);
    assert.equal(row.status, 'in_progress', 'the item is still claimed');
    assert.equal(row.result, null, 'with no result');
  });
});
