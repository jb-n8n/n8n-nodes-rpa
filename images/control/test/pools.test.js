// The line of waiting workers and the choice of a free machine (src/pools.mjs), on the registry (src/registry.mjs)
// alone: no sockets and no waiting. The open given to createPools reserves the machine as the worker leg's does; a
// channel's end is played as the worker leg plays it (the reservation goes, the end is noted, and the machine waits for
// its next heartbeat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPools } from '../src/pools.mjs';
import { createRegistry } from '../src/registry.mjs';
import { memoryLog } from './service-helpers.js';

/**
 * A registry with machines attached by name, and the pools on it. opened: [waiter name, machine name] in the order of
 * the opens. Every machine id is `m-<name>`.
 */
function setup() {
  const registry = createRegistry({ store: { async recordSeen() {} }, log: memoryLog().log, flushMs: 3_600_000 });
  const opened = [];
  const pools = createPools({
    registry,
    open: (waiter, entry) => {
      entry.channel = `channel-${opened.length}`;
      opened.push([waiter.name, entry.name]);
    },
  });
  const id = (name) => `m-${name}`;
  const leg = () => ({ send() {}, end() {}, probe: async () => false });
  /** Attached as the machine leg attaches a machine; offline until its first heartbeat. */
  const attach = (name, pool) => registry.attach({ machineId: id(name), name, pool, leg: leg() }, registry.dropCount(id(name)));
  const beat = (name, hb = {}) => registry.heartbeat(id(name), { version: '0.3.0', busy: false, ...hb });
  /** A worker in the line: target { pool } or { machine } (a machine's name). */
  const waiter = (name, target) => {
    const w = { ...pools.target(target.machine !== undefined ? { machineId: id(target.machine) } : { pool: target.pool }), name, left: false };
    w.gone = () => w.left;
    return w;
  };
  /** The machine's reservation ends at `at` (a channel that ended, or an open that came to nothing). */
  const release = (name, at, { untilHeartbeat = true } = {}) => {
    const entry = registry.get(id(name));
    entry.channel = undefined;
    entry.channelEndedAt = at;
    if (untilHeartbeat) entry.skip = true;
  };
  const close = () => {
    pools.close();
    return registry.close();
  };
  return { registry, pools, opened, id, attach, beat, waiter, release, close };
}

test('a machine\'s pool name is folded once, when it attaches; the pool\'s machines are its live legs in connection order', async () => {
  const { registry, attach, close } = setup();
  const names = (pool) => [...registry.poolEntries(pool)].map((e) => e.name);
  const a = attach('a', 'Finance');
  attach('b', 'FINANCE');
  attach('c', 'hr');
  assert.equal(a.poolKey, 'finance');
  assert.deepEqual(names('finance'), ['a', 'b']);
  assert.deepEqual(names('hr'), ['c']);
  assert.deepEqual(names('nowhere'), []);
  // A new leg of the same machine replaces the old one in its pool.
  const a2 = attach('a', 'Finance');
  assert.deepEqual([...registry.poolEntries('finance')], [registry.get('m-b'), a2]);
  // The old leg's detach changes nothing; the live leg's removes it.
  registry.detach('m-a', a.leg);
  assert.deepEqual(names('finance'), ['b', 'a']);
  registry.detach('m-a', a2.leg);
  assert.deepEqual(names('finance'), ['b']);
  await registry.dropMachine('m-b', 'machine_revoked');
  assert.deepEqual(names('finance'), []);
  await close();
});

test('first come, first served for each pool, with several pools and a machine by id interleaved in one line', async () => {
  const { pools, opened, attach, beat, waiter, release, close } = setup();
  attach('fin-1', 'Finance');
  attach('hr-1', 'hr');
  beat('fin-1', { busy: true });
  beat('hr-1', { busy: true });
  const line = [
    waiter('f1', { pool: 'finance' }),
    waiter('h1', { pool: 'HR' }),
    waiter('m1', { machine: 'fin-1' }),
    waiter('f2', { pool: 'FINANCE' }),
    waiter('h2', { pool: 'hr' }),
    waiter('f3', { pool: 'finance' }),
  ];
  for (const w of line) pools.enqueue(w);
  assert.deepEqual(opened, []);
  assert.equal(pools.waiting, 6);
  let at = 0;
  const serve = (machine) => {
    beat(machine);
    release(machine, ++at);
  };
  for (const machine of ['fin-1', 'hr-1', 'fin-1', 'hr-1', 'fin-1', 'fin-1']) serve(machine);
  assert.deepEqual(opened, [['f1', 'fin-1'], ['h1', 'hr-1'], ['m1', 'fin-1'], ['h2', 'hr-1'], ['f2', 'fin-1'], ['f3', 'fin-1']]);
  assert.equal(pools.waiting, 0);
  await close();
});

test('a heartbeat looks at its own machine only: one look when busy, one look to serve the first waiter when free', async () => {
  const { pools, opened, attach, beat, waiter, close } = setup();
  const M = 1000;
  for (let i = 0; i < M; i++) {
    attach(`win-${i}`, 'big');
    beat(`win-${i}`, { busy: true });
  }
  for (let i = 0; i < 100; i++) {
    const before = pools.looks;
    pools.enqueue(waiter(`w${i}`, { pool: 'big' }));
    assert.ok(pools.looks - before <= M, 'a new waiter looks over the pool\'s machines once at most');
  }
  for (let i = 0; i < M; i++) {
    const before = pools.looks;
    beat(`win-${i}`, { busy: true });
    assert.ok(pools.looks - before <= 1, `the heartbeat of a busy machine looks at no other machine (win-${i})`);
  }
  assert.deepEqual(opened, []);
  const before = pools.looks;
  beat('win-500');
  assert.ok(pools.looks - before <= 1, 'a heartbeat that frees a machine looks at that machine only');
  assert.deepEqual(opened, [['w0', 'win-500']]);
  // A heartbeat of a machine already reserved costs one look too.
  const again = pools.looks;
  beat('win-500');
  assert.ok(pools.looks - again <= 1);
  assert.equal(opened.length, 1);
  await close();
});

test('every event that can free a machine for a waiter wakes the right waiter', async () => {
  const { registry, pools, opened, id, attach, beat, waiter, release, close } = setup();

  // A machine's first heartbeat: it comes online.
  attach('a', 'p');
  const first = waiter('first', { pool: 'p' });
  pools.enqueue(first);
  assert.deepEqual(opened, []);
  beat('a');
  assert.deepEqual(opened.at(-1), ['first', 'a']);

  // A heartbeat that says not busy after one that said busy.
  attach('b', 'q');
  beat('b', { busy: true });
  pools.enqueue(waiter('busy-then-free', { pool: 'q' }));
  beat('b', { busy: true });
  assert.equal(opened.length, 1);
  beat('b');
  assert.deepEqual(opened.at(-1), ['busy-then-free', 'b']);

  // A heartbeat that no longer names a channel.
  attach('c', 'r');
  beat('c', { channel: 'f'.repeat(32) });
  pools.enqueue(waiter('after-channel', { pool: 'r' }));
  assert.equal(opened.length, 2);
  beat('c');
  assert.deepEqual(opened.at(-1), ['after-channel', 'c']);

  // A skip cleared: the machine's channel ended, and its next heartbeat offers it again.
  release('a', 1);
  pools.enqueue(waiter('after-skip', { pool: 'p' }));
  assert.equal(opened.length, 3, 'a skipped machine is not offered');
  beat('a');
  assert.deepEqual(opened.at(-1), ['after-skip', 'a']);

  // A waiter that arrives while a machine of its target is free gets it at once.
  release('b', 2);
  beat('b');
  const arrives = waiter('arrives', { pool: 'Q' });
  pools.enqueue(arrives);
  assert.deepEqual(opened.at(-1), ['arrives', 'b']);
  assert.equal(opened.length, 5);

  // A waiter put back at the head of the line (its open came to nothing, the machine was not skipped) is served
  // before the waiters behind it, as the worker leg puts it back: the reservation ends, then requeueFirst.
  const later = waiter('later', { pool: 'q' });
  pools.enqueue(later);
  assert.equal(opened.length, 5, 'b is reserved');
  release('b', 3, { untilHeartbeat: false });
  pools.requeueFirst(arrives);
  assert.equal(opened.length, 6);
  assert.deepEqual(opened.at(-1), ['arrives', 'b'], 'the head of the line first');
  release('b', 4);
  beat('b');
  assert.deepEqual(opened.at(-1), ['later', 'b']);

  // A reservation that ends without a skip while its waiter has gone (it is not put back): the machine is offered at
  // once to the next waiter.
  pools.enqueue(waiter('behind', { pool: 'q' }));
  assert.equal(opened.length, 7, 'b is reserved');
  later.left = true;
  release('b', 5, { untilHeartbeat: false });
  pools.offer(registry.get(id('b')));
  assert.deepEqual(opened.at(-1), ['behind', 'b']);

  // A waiter whose connection closed is removed before any open; the one behind it is served.
  release('c', 6);
  const closed = waiter('closed', { pool: 'r' });
  pools.enqueue(closed);
  pools.enqueue(waiter('next', { pool: 'r' }));
  closed.left = true;
  beat('c');
  assert.deepEqual(opened.at(-1), ['next', 'c']);
  assert.ok(!opened.some(([w]) => w === 'closed'), 'a gone waiter is never sent an open');

  // A machine wanted by id and by its pool: the waiter that came first gets it, whichever its target.
  attach('d', 's');
  beat('d', { busy: true });
  pools.enqueue(waiter('pool-first', { pool: 's' }));
  pools.enqueue(waiter('id-second', { machine: 'd' }));
  beat('d');
  assert.deepEqual(opened.at(-1), ['pool-first', 'd']);
  release('d', 7);
  beat('d');
  assert.deepEqual(opened.at(-1), ['id-second', 'd']);
  assert.equal(pools.waiting, 0);
  await close();
});

test('the line is safe to re-enter from open: a waiter added while a machine is given out is served once that open is done', async () => {
  const registry = createRegistry({ store: { async recordSeen() {} }, log: memoryLog().log, flushMs: 3_600_000 });
  const opened = [];
  const leg = { send() {}, end() {}, probe: async () => false };
  const late = { pool: 'p', name: 'late', gone: () => false };
  const pools = createPools({
    registry,
    open: (waiter, entry) => {
      entry.channel = 'x';
      opened.push([waiter.name, entry.name]);
      if (waiter.name === 'early') pools.enqueue(late);
    },
  });
  registry.attach({ machineId: 'm-a', name: 'a', pool: 'p', leg }, 0);
  registry.attach({ machineId: 'm-b', name: 'b', pool: 'p', leg }, 0);
  registry.heartbeat('m-a', { busy: false });
  registry.heartbeat('m-b', { busy: false });
  pools.enqueue({ pool: 'p', name: 'early', gone: () => false });
  assert.deepEqual(opened, [['early', 'a'], ['late', 'b']]);
  assert.equal(pools.waiting, 0);
  pools.close();
  await registry.close();
});

test('among free machines, the one whose last channel ended longest ago is chosen: three free machines are used in turn', async () => {
  const { opened, pools, attach, beat, waiter, release, close } = setup();
  for (const name of ['a', 'b', 'c']) {
    attach(name, 'p');
    beat(name);
  }
  for (let i = 0; i < 7; i++) {
    pools.enqueue(waiter(`w${i}`, { pool: 'p' }));
    const [, machine] = opened.at(-1);
    release(machine, i + 1);
    beat(machine);
  }
  assert.deepEqual(opened.map(([, m]) => m), ['a', 'b', 'c', 'a', 'b', 'c', 'a'], 'never-used first, by connection order, then the longest ago');
  await close();
});

test('a machine whose runs end at once gets at most its share of the runs while other machines are free', async () => {
  const { opened, pools, attach, beat, waiter, release, close } = setup();
  // The failing machine connected first: by connection order alone it would draw every run.
  for (const name of ['failing', 'ok-1', 'ok-2']) {
    attach(name, 'p');
    beat(name);
  }
  let at = 0;
  for (let i = 0; i < 30; i++) {
    pools.enqueue(waiter(`w${i}`, { pool: 'p' }));
    const [, machine] = opened.at(-1);
    // Every machine is free again before the next run: the failing one ends its run at once, the others later.
    release(machine, ++at);
    beat(machine);
  }
  const share = opened.filter(([, m]) => m === 'failing').length;
  assert.ok(share <= 10, `the failing machine drew ${share} of 30 runs`);
  await close();
});

test('a waiter for one machine by id gets that machine, whatever the others\' last channel', async () => {
  const { opened, pools, attach, beat, waiter, release, close } = setup();
  for (const name of ['a', 'b', 'c']) {
    attach(name, 'p');
    beat(name);
  }
  // c's last channel ended last: a pool waiter would get a or b.
  release('a', 1);
  release('b', 2);
  release('c', 3);
  for (const name of ['a', 'b', 'c']) beat(name);
  assert.equal(pools.hasFree(pools.target({ machineId: 'm-c' })), true);
  pools.enqueue(waiter('by-id', { machine: 'c' }));
  assert.deepEqual(opened, [['by-id', 'c']]);
  assert.equal(pools.hasFree(pools.target({ machineId: 'm-c' })), false, 'reserved');
  pools.enqueue(waiter('by-pool', { pool: 'p' }));
  assert.deepEqual(opened.at(-1), ['by-pool', 'a']);
  await close();
});

test('capacity: each pool\'s online and free machines and its waiters, from the same structures, in one pass; a waiter for one machine counts under its pool', async () => {
  let clock = 0;
  const registry = createRegistry({ store: { async recordSeen() {} }, log: memoryLog().log, flushMs: 3_600_000, now: () => clock, offlineAfterMs: 1000 });
  const opened = [];
  const pools = createPools({ registry, open: (waiter, entry) => {
    entry.channel = `channel-${opened.length}`;
    opened.push([waiter.name, entry.name]);
  } });
  const leg = () => ({ send() {}, end() {}, probe: async () => false });
  const attach = (name, pool) => registry.attach({ machineId: `m-${name}`, name, pool, leg: leg() }, registry.dropCount(`m-${name}`));
  const beat = (name, busy = false) => registry.heartbeat(`m-${name}`, { version: '0.4.0', busy });
  const waiter = (name, target, since) => {
    const w = { ...pools.target(target), name, since, left: false };
    w.gone = () => w.left;
    pools.enqueue(w);
    return w;
  };
  attach('fin-1', 'Finance');
  attach('fin-2', 'FINANCE');
  attach('fin-3', 'finance');
  attach('hr-1', 'hr');
  attach('ops-1', 'ops');
  beat('fin-3');
  clock = 1500;
  // fin-3's last heartbeat is 1500 ms old: offline. ops-1 never sent one.
  beat('fin-1');
  beat('fin-2', true);
  beat('hr-1', true);
  waiter('hr-by-pool', { pool: 'HR' }, 100);
  waiter('hr-by-machine', { machineId: 'm-hr-1', pool: 'HR' }, 1200);
  // A target without its pool still counts under the pool of its live machine.
  waiter('hr-by-machine-2', { machineId: 'm-hr-1' }, 1300);
  // A waiter that has gone (its connection closed, not yet out of the line) is not counted, nor its wait.
  const gone = waiter('hr-gone', { pool: 'hr' }, 50);
  gone.left = true;
  // A machine that is not connected: its waiter counts under the pool its target names.
  waiter('claims-by-machine', { machineId: 'm-claims-1', pool: 'Claims' }, 1000);
  assert.deepEqual(opened, [], 'nothing was free for any of them');
  const looks = pools.looks;
  const rows = pools.capacity(clock).sort((a, b) => (a.poolKey < b.poolKey ? -1 : 1));
  assert.equal(pools.looks, looks, 'reading the capacity counts no look');
  assert.deepEqual(rows, [
    { poolKey: 'claims', name: undefined, online: 0, free: 0, runsWaiting: 1, runsWaitingForMachine: 1, longestWaitMs: 500 },
    { poolKey: 'finance', name: 'Finance', online: 2, free: 1, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null },
    { poolKey: 'hr', name: 'hr', online: 1, free: 0, runsWaiting: 3, runsWaitingForMachine: 2, longestWaitMs: 1400 },
    { poolKey: 'ops', name: 'ops', online: 0, free: 0, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null },
  ]);
  // hr-1 is free: it goes to the first waiter of its id or its pool (hr-by-pool came first), which leaves the line.
  beat('hr-1');
  assert.deepEqual(opened, [['hr-by-pool', 'hr-1']]);
  const hr = pools.capacity(clock + 100).find((r) => r.poolKey === 'hr');
  assert.deepEqual(hr, { poolKey: 'hr', name: 'hr', online: 1, free: 0, runsWaiting: 2, runsWaitingForMachine: 2, longestWaitMs: 400 }, 'reserved: not free; the wait that ended is not counted');
  // Every machine offline: none free, whatever its last heartbeat said.
  clock = 10_000;
  for (const r of pools.capacity(clock)) assert.deepEqual([r.poolKey, r.online, r.free], [r.poolKey, 0, 0]);
  pools.close();
  await registry.close();
});
