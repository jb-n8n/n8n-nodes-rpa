import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import { ConfigError, type CredentialData } from '../nodes/Playwright/config.js';
import type { BreakerRecord, GuardStore } from '../nodes/Playwright/guard-store.js';
import { pingRedis, REDIS_KEY_PREFIX, REDIS_NO_REPLICA, redisGuardStore } from '../nodes/Playwright/redis-store.js';

// A real Sentinel set in Docker (fixtures/redis-sentinel/compose.yml): one master, one replica, three sentinels.
// 1. A planned failover (SENTINEL FAILOVER) under a store opened before it: the old master, alive and without a replica,
//    must not take a write that the failover then wipes, and a second store must not get a lock the first one holds.
// 2. The master killed: the breaker, the lock and the sign-in count survive, a run during the failover fails closed, the
//    promoted replica refuses writes while it has no replica, and takes them again once the killed server is back.
// Runs when REDIS_SENTINEL_TEST_PROJECT is set (a compose project name, or 1 for a fresh name per run): ci.yml's
// `packages` job sets it on the step "The packages' tests"; without it the suite skips. It needs Docker and the host
// ports 57220 to 57224 on 127.0.0.1. It first takes down whatever an interrupted run left under that project.
const SETTING = process.env.REDIS_SENTINEL_TEST_PROJECT;
const PROJECT = SETTING === '1' ? `rpa-redis-sentinel-${process.pid}` : SETTING;
const COMPOSE = fileURLToPath(new URL('./fixtures/redis-sentinel/compose.yml', import.meta.url));
const PORTS = [57220, 57221, 57222, 57223, 57224];
const SENTINEL_PORTS = [57222, 57223, 57224];
const FIRST = { service: 'master', address: '127.0.0.1:57220' };
const SECOND = { service: 'replica', address: '127.0.0.1:57221' };
const REDIS_PASSWORD = 'redis-password-for-tests';
const SENTINEL_PASSWORD = 'sentinel-password-for-tests';
const CREDS: CredentialData = {
  connectionType: 'sentinel', sentinels: '127.0.0.1:57222, 127.0.0.1:57223, 127.0.0.1:57224', masterName: 'mymaster',
  password: REDIS_PASSWORD, sentinelPassword: SENTINEL_PASSWORD,
};
const RECORD: BreakerRecord = { code: 'login_failed', at: '2026-12-02T10:00:00.000Z', resetKey: '', message: 'login_failed: the site rejected the sign-in' };
const SIGN_INS = ['2026-12-02T09:00:00.000Z', '2026-12-02T09:30:00.000Z'];
const HOUR_MS = 3_600_000;

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-p', PROJECT ?? '', '-f', COMPOSE, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 300_000 });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `probe` until it returns a value (not undefined) or throws no more, for up to `ms`. */
async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms} ms (${last instanceof Error ? last.message : String(last)})`);
    await pause(250);
  }
}

/** Fails naming the port when something on 127.0.0.1 already listens on it. */
async function portFree(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`127.0.0.1:${port} is in use (${error.code ?? error.message}): the Sentinel fixture needs ports ${PORTS[0]} to ${PORTS.at(-1)}`)));
    server.listen(port, '127.0.0.1', () => resolve());
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** One command on one server or sentinel, on a fresh connection. */
async function ask(address: string, password: string, args: string[]): Promise<unknown> {
  const [host, port] = address.split(':');
  const client = createClient({ socket: { host, port: Number(port), connectTimeout: 2000, reconnectStrategy: false }, password });
  client.on('error', () => {});
  await client.connect();
  try {
    return await client.sendCommand(args);
  } finally {
    client.destroy();
  }
}
const sentinelNames = async (port: number) => {
  const reply = await ask(`127.0.0.1:${port}`, SENTINEL_PASSWORD, ['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', 'mymaster']);
  return Array.isArray(reply) ? reply.join(':') : undefined;
};
/** SENTINEL MASTER's fields (a map in RESP3, a flat list in RESP2) as an object. */
const sentinelView = async (port: number): Promise<Record<string, unknown>> => {
  const reply = await ask(`127.0.0.1:${port}`, SENTINEL_PASSWORD, ['SENTINEL', 'MASTER', 'mymaster']);
  if (!Array.isArray(reply)) return reply as Record<string, unknown>;
  return Object.fromEntries(reply.flatMap((v: unknown, i) => (i % 2 ? [] : [[String(v), reply[i + 1]]])));
};
const role = async (address: string) => (await ask(address, REDIS_PASSWORD, ['ROLE'])) as unknown[];
/** Until `address` is the master every sentinel names, with one replica in sync and seen by every sentinel. */
async function settled(address: string): Promise<void> {
  await until(`${address} master with a replica`, async () => {
    const r = await role(address);
    return r[0] === 'master' && Array.isArray(r[2]) && r[2].length === 1 ? true : undefined;
  });
  for (const port of SENTINEL_PORTS) {
    await until(`sentinel ${port} settled on ${address}`, async () => {
      const view = await sentinelView(port);
      return `${String(view.ip)}:${String(view.port)}` === address && view['num-slaves'] === '1' && view['num-other-sentinels'] === '2' && view.flags === 'master'
        ? true : undefined;
    });
  }
}

describe.skipIf(!PROJECT)('RPA Redis through Redis Sentinel: failovers (Docker; ci.yml packages job, REDIS_SENTINEL_TEST_PROJECT)', () => {
  const open: GuardStore[] = [];
  const store = async (what = 'a store') => {
    const s = await until(what, () => redisGuardStore(CREDS));
    open.push(s);
    return s;
  };
  beforeAll(async () => {
    compose('down', '--volumes', '--timeout', '1'); // what an interrupted run left behind (a promoted set) would fail this one
    for (const port of PORTS) await portFree(port);
    compose('up', '-d', '--wait');
    await settled(FIRST.address);
  }, 300_000);
  afterAll(async () => {
    await Promise.all(open.map((s) => s.close().catch(() => undefined)));
    if (PROJECT) compose('down', '--volumes', '--timeout', '1');
  }, 120_000);

  it('a planned failover: the old master takes no write the failover wipes, and no lock is held twice', async () => {
    expect(await pingRedis(CREDS)).toContain(`The sentinels name ${FIRST.address} as the master, with 1 replica connected.`);
    const before = await store();
    await before.setBreaker('pf:before', RECORD);
    const held = await before.acquireLock('pf:lock', 10 * 60_000);
    expect(held).not.toBeNull();

    await ask('127.0.0.1:57222', SENTINEL_PASSWORD, ['SENTINEL', 'FAILOVER', 'mymaster']);
    // Through the whole failover, the store opened before it keeps writing. Whatever it reports as written must be there
    // afterwards; whatever was lost must have been reported as a failure.
    const reported: string[] = [];
    const locked: string[] = [];
    const deadline = Date.now() + 60_000;
    for (let i = 0; Date.now() < deadline; i++) {
      await before.setBreaker(`pf:${i}`, RECORD).then(() => reported.push(`pf:${i}`), () => undefined);
      await before.acquireLock(`pf:twice:${i}`, 10 * 60_000).then((l) => l && locked.push(`pf:twice:${i}`), () => undefined);
      const [old, names] = await Promise.all([role(FIRST.address).catch(() => []), Promise.all(SENTINEL_PORTS.map((p) => sentinelNames(p).catch(() => '')))]);
      if (old[0] === 'slave' && names.every((n) => n === SECOND.address)) break;
      await pause(100);
    }
    await expect(before.setBreaker('pf:after', RECORD)).rejects.toThrow(); // the old master is a replica now

    await settled(SECOND.address);
    const after = await store('a store on the new master');
    expect(await after.getBreaker('pf:before')).toEqual(RECORD);
    for (const key of reported) expect(await after.getBreaker(key), key).toEqual(RECORD);
    expect(await after.acquireLock('pf:lock', 60_000)).toBeNull(); // still the first store's
    for (const k of locked) expect(await after.acquireLock(k, 60_000), k).toBeNull(); // no lock the first store got is free
    await after.releaseLock('pf:lock', held!);
  }, 180_000);

  it('the master killed: breaker, lock and sign-in count survive; runs fail closed during the failover and while no replica is connected', async () => {
    const master = SECOND;
    const other = FIRST;
    const before = await store();
    const key = 'site-login:sentinel';
    await before.setBreaker(key, RECORD);
    const lock = await before.acquireLock(key, 10 * 60_000);
    expect(lock).not.toBeNull();
    await before.setSignIns(key, SIGN_INS, HOUR_MS);
    for (const kind of ['breaker', 'lock', 'signins']) {
      expect(await ask(other.address, REDIS_PASSWORD, ['EXISTS', `${REDIS_KEY_PREFIX}${kind}:${key}`]), kind).toBe(1);
    }

    compose('kill', master.service);

    // During: the sentinels still name the dead master (down-after-milliseconds is 3 s). A run that starts now fails
    // before any login, and the store of the run already under way fails its next command.
    expect(await sentinelNames(57222)).toBe(master.address);
    const during = await redisGuardStore(CREDS, { connectTimeoutMs: 1000 }).catch((e: unknown) => e);
    expect(during).toBeInstanceOf(ConfigError);
    expect((during as Error).message).toMatch(/, so no login was tried\.$/);
    await expect(before.getBreaker(key)).rejects.toThrow();

    // After: the promoted replica holds all three. With no replica of its own it takes no write.
    for (const port of SENTINEL_PORTS) await until(`sentinel ${port} names ${other.address}`, async () => ((await sentinelNames(port)) === other.address ? true : undefined));
    const after = await store('a store on the promoted replica');
    expect(await after.getBreaker(key)).toEqual(RECORD);
    expect(await after.acquireLock(key, 60_000)).toBeNull(); // the run under way still holds the account
    expect(await after.getSignIns(key)).toEqual(SIGN_INS);
    await expect(after.setBreaker(`${key}:2`, RECORD)).rejects.toThrow(REDIS_NO_REPLICA);
    await expect(after.acquireLock(`${key}:2`, 60_000)).rejects.toThrow(REDIS_NO_REPLICA);

    // The killed server comes back as a replica: writes count again.
    compose('start', master.service);
    await settled(other.address);
    const again = await store('a store with the replica back');
    await again.releaseLock(key, lock!);
    const next = await again.acquireLock(key, 60_000);
    expect(next).not.toBeNull();
    await again.setBreaker(`${key}:3`, RECORD);
    expect(await again.getBreaker(`${key}:3`)).toEqual(RECORD);
    await again.releaseLock(key, next!);
    expect(await pingRedis(CREDS)).toContain(`The sentinels name ${other.address} as the master, with 1 replica connected.`);
  }, 240_000);
});
