// The queue sweeper's rounds (src/queues.mjs sweep(), RPA Queue's), without a database: a stand-in for the leader's writes answers
// each job's statement with the batch size the test plans, and a clock the test moves stands in for the monotonic
// clock. queues.test.js has the sweeper against a real database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueues, SWEEP } from '../src/queues.mjs';
import { memoryLog } from './service-helpers.js';

/** Which of the three jobs a statement is. */
const jobOf = (text) => {
  const t = text.trim();
  if (t.startsWith('UPDATE items SET status = \'review\'')) return 'review';
  if (t.startsWith('UPDATE items SET status = \'new\'')) return 'ready';
  if (t.startsWith('DELETE FROM items')) return 'deleted';
  return null;
};

/**
 * The leader's writes, standing in: plan[job] is the list of batch sizes the job's statements return, one after
 * another (0 once the list is used up). before(job, n) runs before each batch (the n-th statement of all); fail names a
 * job whose statements throw. calls: the job of each statement, in order.
 */
function standIn(plan, { before = () => {}, fail } = {}) {
  const calls = [];
  const take = (job) => {
    calls.push(job);
    before(job, calls.length);
    if (job === fail) throw Object.assign(new Error('the database is away'), { code: '57P01' });
    return plan[job]?.shift() ?? 0;
  };
  const client = {
    async query(text) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [] };
      if (text.includes('INSERT INTO audit_outbox')) return { rows: [{ source_seq: '1' }] };
      if (jobOf(text) === 'review') {
        return { rows: Array.from({ length: take('review') }, (_, i) => ({ id: i + 1, queue: 'invoices', reference: null, attempts: 1, target: 'browser' })) };
      }
      throw new Error(`a statement the stand-in does not know: ${text.slice(0, 60)}`);
    },
    release() {},
  };
  return {
    calls,
    connect: async () => client,
    async query(text) {
      const job = jobOf(text);
      if (job === 'ready') {
        const n = take('ready');
        return { rows: Array.from({ length: n }, () => ({ queue: 'invoices', target: 'browser' })), rowCount: n };
      }
      if (job === 'deleted') return { rows: [], rowCount: take('deleted') };
      throw new Error(`a statement the stand-in does not know: ${text.slice(0, 60)}`);
    },
  };
}

/** The queues with small sweep limits (batch 2, 3 batches, 2.5 s a job unless given), the stand-in and a clock. */
function sweeper(plan, { limits = {}, leading = () => true, before, fail } = {}) {
  const clock = { t: 0 };
  const writes = standIn(plan, { before: (job, n) => before?.(job, n, clock), fail });
  const mem = memoryLog();
  const queues = createQueues({
    pool: writes, writes, log: mem.log, lookupClientKey: async () => undefined, audit: { emit() {} }, leading, sweepMs: 0,
    sweepLimits: { ...SWEEP, batch: 2, batchesPerRound: 3, msPerJob: 2_500, ...limits }, clock: () => clock.t,
  });
  return { queues, writes, mem };
}

test('the sweeper\'s limits: batches of 500, up to 20 a job a round or 2 s, every 5 s', () => {
  assert.deepEqual(SWEEP, { intervalMs: 5_000, batch: 500, batchesPerRound: 20, msPerJob: 2_000 });
});

test('a full batch is followed by another in the same round; a short batch ends that job\'s turn', async () => {
  const { queues, writes, mem } = sweeper({ review: [2, 1], ready: [2, 0], deleted: [1] });
  assert.deepEqual(await queues.sweep(), { review: 3, ready: 2, deleted: 1 });
  assert.deepEqual(writes.calls, ['review', 'review', 'ready', 'ready', 'deleted']);
  // One line for the round's items in review, none per batch.
  assert.deepEqual(mem.entries().map((e) => [e.level, e.msg, e.count]), [['warn', 'queue items went to review: their lock ran out', 3]]);
});

test('the count bound ends a job\'s turn: the rest waits for the next round, and that is not an error', async () => {
  const full = () => Array.from({ length: 10 }, () => 2);
  const { queues, writes, mem } = sweeper({ review: [], ready: [], deleted: full() });
  assert.deepEqual(await queues.sweep(), { review: 0, ready: 0, deleted: 6 });
  assert.deepEqual(writes.calls, ['review', 'ready', 'deleted', 'deleted', 'deleted']);
  assert.deepEqual(mem.lines, [], 'nothing logged for a round that reached its bound');
  assert.deepEqual(await queues.sweep(), { review: 0, ready: 0, deleted: 6 }, 'the next round goes on');
});

test('the time bound ends a job\'s turn before the count bound does', async () => {
  // Each batch of ready takes 1 s on the clock: after the third, 3 s have passed, past the 2.5 s a job may take.
  const { queues, writes } = sweeper({ ready: Array.from({ length: 10 }, () => 2) }, {
    limits: { batchesPerRound: 20 },
    before: (job, _n, clock) => {
      if (job === 'ready') clock.t += 1_000;
    },
  });
  assert.deepEqual(await queues.sweep(), { review: 0, ready: 6, deleted: 0 });
  assert.deepEqual(writes.calls, ['review', 'ready', 'ready', 'ready', 'deleted']);
});

test('each job has its own time: one that used its time does not take the next one\'s', async () => {
  const { queues, writes } = sweeper({ review: [2, 2, 2], deleted: [2, 2] }, {
    limits: { batchesPerRound: 20 },
    before: (job, _n, clock) => {
      if (job === 'review') clock.t += 1_500;
    },
  });
  assert.deepEqual(await queues.sweep(), { review: 4, ready: 0, deleted: 4 });
  assert.deepEqual(writes.calls, ['review', 'review', 'ready', 'deleted', 'deleted', 'deleted']);
});

test('a job that fails is logged, and the other two still run', async () => {
  const { queues, writes, mem } = sweeper({ review: [1], ready: [2, 2], deleted: [1] }, { fail: 'ready' });
  assert.deepEqual(await queues.sweep(), { review: 1, ready: 0, deleted: 1 });
  assert.deepEqual(writes.calls, ['review', 'ready', 'deleted']);
  const errors = mem.entries().filter((e) => e.level === 'error');
  assert.deepEqual(errors.map((e) => [e.msg, e.job]), [['the queue sweeper failed', 'ready']]);
  assert.doesNotMatch(mem.text(), /invoices/, 'no queue name or item in the log');
});

test('a replica that stops leading in the middle of a round stops sweeping at once', async () => {
  let leads = true;
  const { queues, writes } = sweeper({ review: [2, 2, 2], ready: [2], deleted: [2] }, {
    leading: () => leads,
    before: (_job, n) => {
      if (n === 2) leads = false;
    },
  });
  assert.deepEqual(await queues.sweep(), { review: 4, ready: 0, deleted: 0 });
  assert.deepEqual(writes.calls, ['review', 'review'], 'the batch under way ends; no other batch or job starts');
});

test('a replica that does not lead does not sweep', async () => {
  const { queues, writes } = sweeper({ review: [2], ready: [2], deleted: [2] }, { leading: () => false });
  assert.deepEqual(await queues.sweep(), { review: 0, ready: 0, deleted: 0 });
  assert.deepEqual(writes.calls, []);
});

test('a write refused because the replica no longer leads is not logged as a failure', async () => {
  let leads = true;
  const writes = standIn({ review: [2] }, {
    before: () => {
      leads = false;
      throw Object.assign(new Error('this replica no longer leads'), { code: 'not_leader' });
    },
  });
  const mem = memoryLog();
  const queues = createQueues({ pool: writes, writes, log: mem.log, lookupClientKey: async () => undefined, audit: { emit() {} }, leading: () => leads, sweepMs: 0 });
  assert.deepEqual(await queues.sweep(), { review: 0, ready: 0, deleted: 0 });
  assert.deepEqual(writes.calls, ['review']);
  assert.deepEqual(mem.lines, []);
});
