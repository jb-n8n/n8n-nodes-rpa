// Constraints and indexes of the shipped schema. Each test runs in its own schema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../src/db.mjs';
import { dbSkip, withSchema, inSchema } from './helpers.js';

const HEX = 'a'.repeat(64);

async function fresh(fn) {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await fn((sql, params) => inSchema(pool, schema, (c) => c.query(sql, params)), pool, schema);
  });
}

async function refuses(q, sql, params, constraint) {
  await assert.rejects(q(sql, params), (e) => {
    assert.ok(e.code === '23514' || e.code === '23505' || e.code === '23503', `unexpected error ${e.code} ${e.message}`);
    if (constraint) assert.equal(e.constraint, constraint);
    return true;
  });
}

const TOKEN = 'INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, $2, $3, now() + interval \'1 day\', $4)';

test('secret columns accept only 64 lowercase hex characters', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const bad = ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${HEX.slice(0, 63)}\n`, 'plain-secret'];
    for (const v of bad) {
      await refuses(q, TOKEN, [v, 'p', 1, 'admin'], 'tokens_hash_sha256');
      await refuses(q, 'INSERT INTO client_keys (hash, name, created_by) VALUES ($1, \'k\', \'admin\')', [v], 'client_keys_hash_sha256');
      await refuses(q, 'INSERT INTO sessions (id_hash, subject, expires_at) VALUES ($1, \'u\', now() + interval \'1 hour\')', [v], 'sessions_id_hash_sha256');
    }
    await q(TOKEN, [HEX, 'p', 1, 'admin']);
    await q('INSERT INTO client_keys (hash, name, created_by) VALUES ($1, \'k\', \'admin\')', ['0123456789abcdef'.repeat(4)]);
    await q('INSERT INTO sessions (id_hash, subject, expires_at) VALUES ($1, \'u\', now() + interval \'1 hour\')', [HEX]);
    await refuses(q, TOKEN, [HEX, 'p', 1, 'admin'], 'tokens_hash_unique');
  });
});

test('tokens: uses_left within 0 to 500, expiry within 7 days', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await q(TOKEN, ['b'.repeat(64), 'p', 0, 'admin']);
    await q(TOKEN, ['c'.repeat(64), 'p', 500, 'admin']);
    await refuses(q, TOKEN, ['d'.repeat(64), 'p', -1, 'admin'], 'tokens_uses_left_range');
    await refuses(q, TOKEN, ['d'.repeat(64), 'p', 501, 'admin'], 'tokens_uses_left_range');
    await refuses(q, 'INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, \'p\', 1, now() + interval \'8 days\', \'a\')', ['d'.repeat(64)], 'tokens_expiry_window');
    await refuses(q, 'INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, \'p\', 1, now() - interval \'1 day\', \'a\')', ['d'.repeat(64)], 'tokens_expiry_window');
    await refuses(q, 'UPDATE tokens SET uses_left = uses_left - 1 WHERE hash = $1', ['b'.repeat(64)], 'tokens_uses_left_range');
  });
});

test('machines: unique name, status values, token reference', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = 'INSERT INTO machines (name, pool, public_key, status) VALUES ($1, \'finance\', \'key\', $2)';
    for (const s of ['pending', 'active', 'revoked', 'released']) await q(ins, [`m-${s}`, s]);
    await refuses(q, ins, ['m-bad', 'enabled'], 'machines_status_valid');
    await refuses(q, ins, ['m-active', 'active'], 'machines_name_unique');
    await refuses(q, ins, ['', 'active'], 'machines_name_valid');
    await refuses(q, 'INSERT INTO machines (name, pool, public_key, status, enrolled_by_token) VALUES (\'x\', \'p\', \'k\', \'active\', gen_random_uuid())', [], 'machines_enrolled_by_token_fkey');
    // Deleting the token that enrolled a machine keeps the machine.
    const t = await q(`${TOKEN} RETURNING id`, [HEX, 'finance', 1, 'admin']);
    await q('INSERT INTO machines (name, pool, public_key, status, enrolled_by_token) VALUES (\'viaT\', \'finance\', \'k\', \'active\', $1)', [t.rows[0].id]);
    await q('DELETE FROM tokens WHERE id = $1', [t.rows[0].id]);
    const m = await q('SELECT enrolled_by_token FROM machines WHERE name = \'viaT\'');
    assert.equal(m.rows[0].enrolled_by_token, null);
    // Two machines may hold one key (a cloned image shows as machine.duplicate), so the key is not unique.
    await q(ins.replace("'key'", "'same'"), ['dup-1', 'active']);
    await q(ins.replace("'key'", "'same'"), ['dup-2', 'active']);
  });
});

test('client keys keep pools and queues as arrays, with no null element', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await q('INSERT INTO client_keys (hash, name, pools, queues, expires_at, created_by) VALUES ($1, \'k\', \'{finance,hr}\', \'{invoices}\', now() + interval \'30 days\', \'admin\')', [HEX]);
    const r = await q('SELECT pools, queues FROM client_keys');
    assert.deepEqual(r.rows[0], { pools: ['finance', 'hr'], queues: ['invoices'] });
    await refuses(q, 'INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, \'k\', ARRAY[NULL]::text[], \'a\')', ['b'.repeat(64)], 'client_keys_pools_no_null');
  });
});

test('leader is a single row that starts at epoch 0 and cannot be duplicated', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await refuses(q, 'INSERT INTO leader (id, epoch) VALUES (false, 1)', [], 'leader_single_row');
    await refuses(q, 'INSERT INTO leader (id, epoch) VALUES (true, 1)', [], 'leader_pkey');
    await refuses(q, 'UPDATE leader SET epoch = -1', [], 'leader_epoch_nonnegative');
    // The fenced take-over the service runs: only succeeds when the lease is stale, and raises the epoch.
    const take = 'UPDATE leader SET epoch = epoch + 1, holder = $1, renewed_at = now() WHERE holder IS NULL OR renewed_at < now() - interval \'10 seconds\' RETURNING epoch';
    assert.equal((await q(take, ['a'])).rows[0].epoch, '1');
    assert.equal((await q(take, ['b'])).rowCount, 0);
  });
});

test('audit outbox: sequence numbers, per-source uniqueness, event is an object', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    const ins = 'INSERT INTO audit_outbox (source, source_seq, event) VALUES ($1, $2, $3) RETURNING seq';
    const a = await q(ins, ['node-1', 1, '{"type":"bot.run"}']);
    const b = await q(ins, ['node-1', 2, '{"type":"bot.run"}']);
    assert.ok(BigInt(b.rows[0].seq) > BigInt(a.rows[0].seq));
    await q(ins, ['node-2', 1, '{"type":"bot.run"}']);
    await refuses(q, ins, ['node-1', 1, '{"type":"bot.run"}'], 'audit_outbox_source_seq_unique');
    await refuses(q, ins, ['node-3', 1, '[1]'], 'audit_outbox_event_object');
    await refuses(q, 'UPDATE audit_outbox SET attempts = -1', [], 'audit_outbox_attempts_nonnegative');
  });
});

test('queues and items: statuses, defaults, lock rule, unique reference', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await q("INSERT INTO queues (name) VALUES ('invoices')");
    const d = await q('SELECT max_attempts, visibility_s, retention_days FROM queues');
    assert.deepEqual(d.rows[0], { max_attempts: 3, visibility_s: 600, retention_days: 30 });
    await refuses(q, "INSERT INTO queues (name, max_attempts) VALUES ('x', 0)", [], 'queues_max_attempts_positive');
    await refuses(q, "INSERT INTO queues (name, visibility_s) VALUES ('x', 0)", [], 'queues_visibility_positive');

    const ins = 'INSERT INTO items (queue, reference, status) VALUES ($1, $2, $3)';
    for (const s of ['new', 'done', 'failed', 'review', 'abandoned']) await q(ins, ['invoices', `r-${s}`, s]);
    await refuses(q, ins, ['invoices', 'r-x', 'queued'], 'items_status_valid');
    await refuses(q, ins, ['invoices', 'r-new', 'new'], 'items_queue_reference_key');
    await refuses(q, ins, ['nope', 'r-n', 'new'], 'items_queue_fkey');
    await refuses(q, ins, ['invoices', 'r-ip', 'in_progress'], 'items_claimed_has_lock');
    await q("INSERT INTO items (queue, reference, status, lock_token, locked_until) VALUES ('invoices', 'r-ip', 'in_progress', gen_random_uuid(), now() + interval '10 minutes')");
    await refuses(q, 'UPDATE items SET attempts = -1', [], 'items_attempts_nonnegative');
    // References are unique per queue, and many items may have none.
    await q("INSERT INTO queues (name) VALUES ('other')");
    await q(ins, ['other', 'r-new', 'new']);
    await q("INSERT INTO items (queue) VALUES ('invoices'), ('invoices')");
    // A queue with items cannot be deleted by accident.
    await refuses(q, "DELETE FROM queues WHERE name = 'invoices'", [], 'items_queue_fkey');
  });
});

test('the claim query takes the highest priority, oldest first, skips locked rows and deferred items', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await c.query("INSERT INTO queues (name) VALUES ('q')");
      await c.query("INSERT INTO items (queue, reference, priority) VALUES ('q', 'low-old', 0), ('q', 'high-old', 5), ('q', 'high-new', 5), ('q', 'low-new', 0)");
      await c.query("INSERT INTO items (queue, reference, priority, defer_until) VALUES ('q', 'future', 99, now() + interval '1 hour')");
    });
    const claim = "SELECT reference FROM items WHERE queue = 'q' AND status = 'new' AND defer_until <= now() ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED";
    const a = await pool.connect();
    const b = await pool.connect();
    const c3 = await pool.connect();
    try {
      for (const c of [a, b, c3]) {
        await c.query('BEGIN');
        await c.query(`SET LOCAL search_path TO "${schema}"`);
      }
      const got = [];
      for (const c of [a, b, c3]) got.push((await c.query(claim)).rows[0].reference);
      assert.deepEqual(got, ['high-old', 'high-new', 'low-old'], 'three concurrent claimers get three different items');
    } finally {
      for (const c of [a, b, c3]) {
        await c.query('ROLLBACK').catch(() => {});
        c.release();
      }
    }
  });
});

test('the claim index serves the claim query', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await c.query("INSERT INTO queues (name) VALUES ('q'), ('r')");
      await c.query("INSERT INTO items (queue, priority) SELECT CASE WHEN g % 2 = 0 THEN 'q' ELSE 'r' END, g % 10 FROM generate_series(1, 5000) g");
      await c.query('ANALYZE items');
      const plan = await c.query("EXPLAIN SELECT id FROM items WHERE queue = 'q' AND status = 'new' AND defer_until <= now() ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED");
      const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      assert.match(text, /items_claim_idx/);
      assert.doesNotMatch(text, /\bSort\b/, 'no sort step: the index order is the claim order');
    });
  });
});

test('sessions and settings', { skip: dbSkip }, async () => {
  await fresh(async (q) => {
    await refuses(q, 'INSERT INTO sessions (id_hash, subject, created_at, expires_at) VALUES ($1, \'u\', now(), now() - interval \'1 s\')', [HEX], 'sessions_expiry_after_creation');
    await q("INSERT INTO settings (key, value) VALUES ('retention', '{\"days\": 30}')");
    await assert.rejects(q("INSERT INTO settings (key, value) VALUES ('retention', '1')"), { code: '23505' });
  });
});
