import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import { ConfigError, type CredentialData } from '../nodes/Playwright/config.js';
import type { BreakerRecord, GuardStore } from '../nodes/Playwright/guard-store.js';
import { pingRedis, REDIS_KEY_PREFIX, redisGuardStore } from '../nodes/Playwright/redis-store.js';

// A real Sentinel set in Docker (fixtures/redis-sentinel/compose.yml): one master, one replica, three sentinels. The test
// kills the master and checks that the login breaker, the run lock and the sign-in count survive the failover, that a
// run during the failover fails closed, and that the store works on the promoted replica. Runs when
// REDIS_SENTINEL_TEST_PROJECT names the compose project to use (it needs Docker and the host ports 57220 to 57224).
const PROJECT = process.env.REDIS_SENTINEL_TEST_PROJECT;
const COMPOSE = fileURLToPath(new URL('./fixtures/redis-sentinel/compose.yml', import.meta.url));
const MASTER = '127.0.0.1:57220';
const REPLICA = '127.0.0.1:57221';
const REDIS_PASSWORD = 'redis-password-for-tests';
const SENTINEL_PASSWORD = 'sentinel-password-for-tests';
const CREDS: CredentialData = {
  connectionType: 'sentinel', sentinels: '127.0.0.1:57222, 127.0.0.1:57223, 127.0.0.1:57224', masterName: 'mymaster',
  password: REDIS_PASSWORD, sentinelPassword: SENTINEL_PASSWORD,
};
const KEY = 'site-login:sentinel';
const RECORD: BreakerRecord = { code: 'login_failed', at: '2026-12-02T10:00:00.000Z', resetKey: '', message: 'login_failed: the site rejected the sign-in' };
const SIGN_INS = ['2026-12-02T09:00:00.000Z', '2026-12-02T09:30:00.000Z'];
const HOUR_MS = 3_600_000;

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-p', PROJECT ?? '', '-f', COMPOSE, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 300_000 });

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
    await new Promise((r) => setTimeout(r, 250));
  }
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

describe.skipIf(!PROJECT)('RPA Redis through Redis Sentinel: a failover (Docker)', () => {
  const open: GuardStore[] = [];
  beforeAll(async () => {
    compose('up', '-d', '--wait');
    // Ready: the replica is in sync and every sentinel sees it and the two other sentinels.
    await until('the replica in sync', async () => {
      const role = (await ask(MASTER, REDIS_PASSWORD, ['ROLE'])) as unknown[];
      return Array.isArray(role[2]) && role[2].length === 1 ? true : undefined;
    });
    for (const port of [57222, 57223, 57224]) {
      await until(`sentinel ${port} ready`, async () => {
        const view = await sentinelView(port);
        return view['num-slaves'] === '1' && view['num-other-sentinels'] === '2' ? true : undefined;
      });
    }
  }, 300_000);
  afterAll(async () => {
    await Promise.all(open.map((s) => s.close().catch(() => undefined)));
    if (PROJECT) compose('down', '--volumes', '--timeout', '1');
  }, 120_000);

  it('keeps the breaker, the lock and the sign-in count through a failover, fails closed during it, and works on the promoted replica', async () => {
    expect(await pingRedis(CREDS)).toBe(`Connection successful. The sentinels name ${MASTER} as the master, with 1 replica.`);

    // Before: a run trips the breaker, holds the account's lock and has taken two sign-ins. Each write returned only once
    // the replica had it, so the replica holds all three before the master goes away.
    const before = await redisGuardStore(CREDS);
    open.push(before);
    await before.setBreaker(KEY, RECORD);
    const lock = await before.acquireLock(KEY, 10 * 60_000);
    expect(lock).not.toBeNull();
    await before.setSignIns(KEY, SIGN_INS, HOUR_MS);
    for (const kind of ['breaker', 'lock', 'signins']) {
      expect(await ask(REPLICA, REDIS_PASSWORD, ['EXISTS', `${REDIS_KEY_PREFIX}${kind}:${KEY}`]), kind).toBe(1);
    }

    compose('kill', 'master');

    // During: the sentinels still name the dead master (down-after-milliseconds is 3 s). A run that starts now fails on
    // a configuration error before any login, and the store of the run already under way fails its next command.
    expect(await sentinelNames(57222)).toBe(MASTER);
    const during = await redisGuardStore(CREDS, { connectTimeoutMs: 1000 }).catch((e: unknown) => e);
    expect(during).toBeInstanceOf(ConfigError);
    expect((during as Error).message).toMatch(/, so no login was tried\.$/);
    await expect(before.getBreaker(KEY)).rejects.toThrow();

    // After: the sentinels promote the replica, and a new run finds it through them.
    for (const port of [57222, 57223, 57224]) await until(`sentinel ${port} names the replica`, async () => ((await sentinelNames(port)) === REPLICA ? true : undefined));
    const after = await until('a store on the promoted replica', () => redisGuardStore(CREDS));
    open.push(after);
    expect(await after.getBreaker(KEY)).toEqual(RECORD);
    expect(await after.acquireLock(KEY, 60_000)).toBeNull(); // the run under way still holds the account
    expect(await after.getSignIns(KEY)).toEqual(SIGN_INS);

    // It keeps working: the holder's release frees the lock, and new records are written. With the old master gone the new
    // one has no replica, so writes count as on a single server (the credential test says so).
    await after.releaseLock(KEY, lock!);
    const next = await after.acquireLock(KEY, 60_000);
    expect(next).not.toBeNull();
    const other = { ...RECORD, resetKey: 'after-failover' };
    await after.setBreaker(`${KEY}:2`, other);
    expect(await after.getBreaker(`${KEY}:2`)).toEqual(other);
    await after.releaseLock(KEY, next!);
    expect(await pingRedis(CREDS)).toBe(
      `Connection successful. The sentinels name ${REPLICA} as the master, with no replica: a failover would have no copy of the login breaker to promote.`,
    );
  }, 180_000);
});
