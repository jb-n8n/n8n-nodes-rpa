// A database belongs to one service (db.mjs, the settings row service.owner, kept by 0016_service_owner.sql): RPA
// Queue and RPA Control each need a database of their own. These tests need Postgres (the control-db job).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { earlierMessage, loadMigrations, migrate, migrationsDir, MigrationError, OWNER_KEY, verifySchema } from '../src/db.mjs';
import { ROLES } from '../src/role.mjs';
import { dbSkip, inSchema, newPool, schemaName, withSchema } from './helpers.js';

const quiet = { log: () => {} };
const refusal = (owner, role) =>
  `the database belongs to ${owner.product}, and this is ${role.product}: RPA Queue and RPA Control each need a database of their own`;
const refused = (owner, role) => (err) => {
  assert.ok(err instanceof MigrationError, `a MigrationError, got ${err}`);
  assert.equal(err.code, 'owner');
  assert.equal(err.message, refusal(owner, role));
  return true;
};
const OTHER = { queue: ROLES.control, control: ROLES.queue };

async function ownerRow(pool, schema) {
  const { rows } = await inSchema(pool, schema, (c) => c.query("SELECT value #>> '{}' AS owner, updated_by FROM settings WHERE key = $1", [OWNER_KEY]));
  return rows;
}
const applied = async (pool, schema) =>
  (await inSchema(pool, schema, (c) => c.query('SELECT count(*)::int AS n FROM schema_migrations'))).rows[0].n;

/** A database as an earlier release left it: every migration before 0016 applied by a runner that recorded no owner. */
async function earlierRelease(pool, schema) {
  const files = {};
  const dir = await mkdtemp(join(tmpdir(), 'rpa-control-owner-'));
  for (const m of await loadMigrations(migrationsDir)) {
    if (m.version < 16) files[m.name] = await readFile(join(migrationsDir, m.name), 'utf8');
  }
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  await migrate(pool, { ...quiet, schema, dir, role: ROLES.control });
  // This version's runner wrote the row after 0001; an earlier release's runner did not, and nothing kept it before 0016.
  await inSchema(pool, schema, (c) => c.query('DELETE FROM settings WHERE key = $1', [OWNER_KEY]));
  assert.deepEqual(await ownerRow(pool, schema), []);
  return Object.keys(files).length;
}

for (const role of [ROLES.queue, ROLES.control]) {
  test(`an empty database migrated first by ${role.product} is ${role.product}'s; ${OTHER[role.name].product} refuses it after, in either step, and changes nothing`, { skip: dbSkip }, async () => {
    await withSchema(async (pool, schema) => {
      const other = OTHER[role.name];
      await migrate(pool, { ...quiet, schema, role });
      assert.deepEqual(await ownerRow(pool, schema), [{ owner: role.name, updated_by: 'migration' }]);
      const files = (await loadMigrations()).length;
      assert.deepEqual(await migrate(pool, { ...quiet, schema, role }), { applied: [], current: files, ahead: [] }, 'again: nothing to do');
      assert.equal((await verifySchema(pool, { ...quiet, schema, role })).current, files);

      await assert.rejects(migrate(pool, { ...quiet, schema, role: other }), refused(role, other));
      await assert.rejects(verifySchema(pool, { ...quiet, schema, role: other }), refused(role, other));
      assert.deepEqual(await ownerRow(pool, schema), [{ owner: role.name, updated_by: 'migration' }], 'still its owner');
      assert.equal(await applied(pool, schema), files);
    });
  });
}

test('a database of an earlier release (migrations applied, no owner row) is refused by both services, in either step, before anything, and nothing is written', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const before = await earlierRelease(pool, schema);
    for (const role of [ROLES.queue, ROLES.control]) {
      const earlier = (err) => {
        assert.ok(err instanceof MigrationError, `a MigrationError, got ${err}`);
        assert.equal(err.code, 'earlier');
        assert.equal(err.message, `the database is from an earlier release that this one does not upgrade: start ${role.product} on an empty database`);
        assert.equal(err.message, earlierMessage(role));
        return true;
      };
      // Refused before the schema is compared (it is behind this build) and before any migration runs.
      await assert.rejects(verifySchema(pool, { ...quiet, schema, role }), earlier);
      await assert.rejects(migrate(pool, { ...quiet, schema, role }), earlier);
      assert.equal(await applied(pool, schema), before, `${role.product}: nothing applied`);
      assert.deepEqual(await ownerRow(pool, schema), [], `${role.product}: and no owner written`);
    }
  });
});

test('an empty database still works for both services after the refusal of an earlier one: the first migration records the owner, the start check passes', { skip: dbSkip }, async () => {
  for (const role of [ROLES.queue, ROLES.control]) {
    await withSchema(async (pool, schema) => {
      // Nothing applied yet: no settings table, no refusal; verifySchema says behind, as before.
      await assert.rejects(verifySchema(pool, { ...quiet, schema, role }), { code: 'behind' });
      const files = (await loadMigrations()).length;
      const r = await migrate(pool, { ...quiet, schema, role });
      assert.equal(r.applied.length, files);
      assert.deepEqual(await ownerRow(pool, schema), [{ owner: role.name, updated_by: 'migration' }]);
      assert.deepEqual(await verifySchema(pool, { ...quiet, schema, role }), { current: files, ahead: [] });
    });
  }
});

test('two migrations of an empty database at once, one per service: one owns it, the other is refused, each migration applied once', { skip: dbSkip, timeout: 60_000 }, async () => {
  const schema = schemaName();
  const pools = [newPool(2), newPool(2)];
  try {
    const results = await Promise.allSettled([
      migrate(pools[0], { ...quiet, schema, role: ROLES.queue }),
      migrate(pools[1], { ...quiet, schema, role: ROLES.control }),
    ]);
    const won = results.findIndex((r) => r.status === 'fulfilled');
    assert.ok(won >= 0, 'one of them migrated');
    const winner = won === 0 ? ROLES.queue : ROLES.control;
    const lost = results[1 - won];
    assert.equal(lost.status, 'rejected', 'the other was refused');
    assert.ok(refused(winner, OTHER[winner.name])(lost.reason));
    assert.deepEqual(await ownerRow(pools[0], schema), [{ owner: winner.name, updated_by: 'migration' }]);
    assert.equal(await applied(pools[0], schema), (await loadMigrations()).length);
    assert.equal(results[won].value.applied.length, await applied(pools[0], schema), 'the winner applied every one');
  } finally {
    try {
      await pools[0].query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  }
});

test('the owner row cannot be changed or deleted, nor the settings truncated; the other settings rows still can', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { ...quiet, schema, role: ROLES.queue });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    const kept = (e) => e.code === '23001';
    await assert.rejects(q("UPDATE settings SET value = '\"control\"' WHERE key = $1", [OWNER_KEY]), kept);
    await assert.rejects(q("UPDATE settings SET key = 'moved' WHERE key = $1", [OWNER_KEY]), kept);
    await assert.rejects(q('DELETE FROM settings WHERE key = $1', [OWNER_KEY]), kept);
    await assert.rejects(q('DELETE FROM settings'), kept);
    await assert.rejects(q('TRUNCATE settings'), kept);
    await assert.rejects(q("INSERT INTO settings (key, value) VALUES ($1, '\"control\"')", [OWNER_KEY]), { code: '23505' });
    await q("INSERT INTO settings (key, value) VALUES ('other', '1')");
    await q("UPDATE settings SET value = '2' WHERE key = 'other'");
    await q("DELETE FROM settings WHERE key = 'other'");
    assert.deepEqual(await ownerRow(pool, schema), [{ owner: 'queue', updated_by: 'migration' }]);
  });
});
