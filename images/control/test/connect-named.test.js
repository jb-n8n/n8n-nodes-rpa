// The worker leg's target lookup against the real machines table (Postgres: the control-db jobs of CI; skipped, with a
// message, without RPA_CONTROL_TEST_DATABASE_URL): a client key reaches a machine named directly only inside its pools
// (names compared without ASCII case), a machine or pool outside them answers exactly as one that does not exist, and a
// revoked machine in its own pool is refused as revoked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeRunMetadata } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, testConfig } from './service-helpers.js';

const RUN = encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) });

/** A connect with `key` and a query: the refusal { status, error, body }, or 'accepted' (the socket is closed again). */
async function connectWith(service, key, query) {
  try {
    const { conn } = await openWebSocket(`${service}/v1/connect?${query}`, { headers: { Authorization: `Bearer ${key}`, 'X-RPA-Run': RUN } });
    conn.destroy();
    return 'accepted';
  } catch (e) {
    if (!(e instanceof UpgradeRefusedError)) throw e;
    return { status: e.status, error: JSON.parse(e.body).error, body: e.body };
  }
}

test('database: a key reaches a machine named directly only inside its pools; outside them it is forbidden, as for a machine that does not exist', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const addMachine = (name, poolName, status) =>
      pool.query('INSERT INTO machines (name, pool, public_key, status) VALUES ($1, $2, $3, $4)', [name, poolName, `key-of-${name}`, status]);
    await addMachine('a-1', 'Alpha', 'active');
    await addMachine('c-1', 'Alpha', 'revoked');
    await addMachine('b-1', 'Beta', 'revoked');
    const { secret, hash } = issueSecret('clientKey');
    await pool.query("INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, 'alpha-only', '{alpha}', 'test')", [hash]);
    const control = createControl({ config: testConfig(), pool, log: memoryLog().log });
    await control.listen(LOOPBACK);
    try {
      const service = control.address('service');
      const forbidden = [];
      for (const query of ['machine=b-1&waitMs=0', 'machine=B-1&waitMs=0', 'machine=nobody&waitMs=0', 'pool=Beta&waitMs=0', 'pool=nobody&waitMs=0']) {
        const r = await connectWith(service, secret, query);
        assert.deepEqual([r.status, r.error], [403, 'forbidden'], query);
        forbidden.push(r.body);
      }
      assert.equal(new Set(forbidden).size, 1, 'one body for all of them: nothing tells a machine of another pool from none');
      const own = await connectWith(service, secret, 'machine=C-1&waitMs=0');
      assert.deepEqual([own.status, own.error], [410, 'machine_revoked'], 'a revoked machine in its own pool, in another letter case');
      for (const query of ['machine=A-1&waitMs=0', 'machine=a-1&waitMs=0']) {
        const r = await connectWith(service, secret, query);
        assert.deepEqual([r.status, r.error], [409, 'no_free_machine'], `${query}: found, in scope, and offline`);
      }
    } finally {
      await control.close(0);
    }
  });
});
