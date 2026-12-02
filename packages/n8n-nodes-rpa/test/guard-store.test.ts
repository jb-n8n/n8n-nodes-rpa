import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import type { IDataObject } from 'n8n-workflow';
import { ConfigError, type CredentialData } from '../nodes/Playwright/config.js';
import { isQueueMode, memoryGuardStore, openGuardStore, QUEUE_NEEDS_REDIS, resetMemoryGuardStoreForTests } from '../nodes/Playwright/guard-store.js';
import { BREAKER_KEY, tripBreaker } from '../nodes/Playwright/guard.js';
import {
  connectFailureMessage, guardStoreOnClient, parseSentinels, pingRedis, REDIS_KEY_PREFIX, REDIS_NOT_COPIED, redisGuardStore,
  type GuardClient, type RedisClientFactory,
} from '../nodes/Playwright/redis-store.js';
import { guardStoreContract } from './guard-store.contract.js';
import { harness } from './harness.js';

/** Parses REDIS_URL into the RPA Redis credential shape. */
export function getRedisUrlCredentials(url: string | undefined = process.env.REDIS_URL): CredentialData {
  const u = new URL(url ?? 'redis://localhost:6379/0');
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    database: Number(u.pathname.slice(1) || 0),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    ssl: u.protocol === 'rediss:',
  };
}

describe('queue mode detection (no Redis credential)', () => {
  const none = { executionsMode: undefined, argv: ['node', 'n8n', 'start'], executionsModeFile: undefined };
  const unreadable = (): string => { throw new Error('ENOENT'); };
  it('EXECUTIONS_MODE=queue is queue mode; nothing set is not', () => {
    expect(isQueueMode({ ...none, executionsMode: 'queue' })).toBe(true);
    expect(isQueueMode({ ...none, executionsMode: 'regular' })).toBe(false);
    expect(isQueueMode(none)).toBe(false);
  });
  it('the n8n worker command is queue mode even without EXECUTIONS_MODE (n8n forces it there)', () => {
    expect(isQueueMode({ ...none, argv: ['/usr/local/bin/node', '/usr/local/bin/n8n', 'worker'] })).toBe(true);
    expect(isQueueMode({ ...none, argv: ['/usr/local/bin/node', '/usr/local/bin/n8n', 'webhook'] })).toBe(false);
  });
  it('EXECUTIONS_MODE_FILE is read: queue is queue mode, another value is not, an unreadable file is (fail closed)', () => {
    const read = (content: string) => (path: string) => { expect(path).toBe('/run/secrets/mode'); return content; };
    expect(isQueueMode({ ...none, executionsModeFile: '/run/secrets/mode', readFile: read('queue\n') })).toBe(true);
    expect(isQueueMode({ ...none, executionsModeFile: '/run/secrets/mode', readFile: read('regular') })).toBe(false);
    expect(isQueueMode({ ...none, executionsModeFile: '/run/secrets/mode', readFile: unreadable })).toBe(true);
  });
  it('a worker without EXECUTIONS_MODE and without Redis is the queue configuration error, not the memory store', async () => {
    const ctx = harness({ params: {} });
    const err = await openGuardStore(ctx, 0, { ...none, argv: ['node', 'n8n', 'worker'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe(QUEUE_NEEDS_REDIS);
    expect(await openGuardStore(ctx, 0, none)).toBe(memoryGuardStore());
  });
});

guardStoreContract('memory', async () => memoryGuardStore(), async () => resetMemoryGuardStoreForTests());

/** The commands the Redis store sends, on a map: its serialisation and compare-and-delete run without a Redis server. */
function mapRedis(): { client: () => GuardClient; reset: () => void } {
  const data = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const entry = data.get(key);
    if (entry && entry.expiresAt <= Date.now()) data.delete(key);
    return data.get(key);
  };
  return {
    reset: () => data.clear(),
    client: () => ({
      get: async (key) => live(key)?.value ?? null,
      set: async (key, value, options) => {
        if (options?.condition === 'NX' && live(key)) return null;
        data.set(key, { value, expiresAt: options ? Date.now() + options.expiration.value : Infinity });
        return 'OK';
      },
      eval: async (_script, { keys: [key], arguments: [value] }) => (live(key)?.value === value ? Number(data.delete(key)) : 0),
      del: async (key) => Number(data.delete(key)),
      quit: async () => undefined,
      destroy: () => {},
    }),
  };
}
const onMap = mapRedis();
guardStoreContract('redis commands on a map', async () => guardStoreOnClient(onMap.client()), async () => onMap.reset());

describe('Redis connect failures', () => {
  const reply = (message: string) => Object.assign(new Error(message), { name: 'ErrorReply' });
  it.each([
    'WRONGPASS invalid username-password pair or user is disabled.',
    'NOAUTH Authentication required.',
    "NOPERM User rpa has no permissions to run the 'select' command",
  ])('an auth error (%s) says the server refused the credential, not that it could not be reached', (message) => {
    expect(connectFailureMessage(reply(message), 'run')).toBe(`The Redis server refused the credential (${message}), so no login was tried.`);
    expect(connectFailureMessage(reply(message), 'test')).toBe(`The Redis server refused the credential (${message}).`);
  });
  it('any other failure says the server could not be reached', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
    expect(connectFailureMessage(refused, 'run')).toBe('The Redis server could not be reached (connect ECONNREFUSED 127.0.0.1:1), so no login was tried.');
    expect(connectFailureMessage(refused, 'test')).toBe('The Redis server could not be reached (connect ECONNREFUSED 127.0.0.1:1).');
  });
});

describe('Redis command timeout (a black-holed connection)', () => {
  const never = () => new Promise<never>(() => {});
  it('every store command rejects after the timeout instead of hanging, and close() gives up and destroys the client', async () => {
    let destroyed = 0;
    const client: GuardClient = { get: never, set: never, eval: never, del: never, quit: never, destroy: () => { destroyed++; } };
    const store = guardStoreOnClient(client, { commandTimeoutMs: 20 });
    const rec = { code: 'login_failed' as const, at: 'now', resetKey: '', message: 'm' };
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['getBreaker', () => store.getBreaker('k')],
      ['setBreaker', () => store.setBreaker('k', rec)],
      ['deleteBreaker', () => store.deleteBreaker('k', rec)],
      ['acquireLock', () => store.acquireLock('k', 1000)],
      ['releaseLock', () => store.releaseLock('k', { token: 't', expiresAt: 0 })],
      ['getRepairStop', () => store.getRepairStop('k')],
      ['setRepairStop', () => store.setRepairStop('k', { at: 'now', resetKey: '', version: 1, code: 'incomplete', llmCalls: 1, tokens: 10 })],
      ['deleteRepairStop', () => store.deleteRepairStop('k')],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toThrow('The Redis server did not answer within 20 ms.');
    }
    await store.close();
    expect(destroyed).toBe(1);
    expect(store.shared).toBe(true);
  });
});

/**
 * Fake Redis servers and sentinels by address, for the connect path: each createClient call is recorded with its options
 * and gets the server at its socket's host:port. Masters keep data on one map (mapRedis), so two stores see each other.
 */
type FakeServer =
  | { kind: 'sentinel'; masters: Record<string, [string, string]>; refuse?: string }
  | { kind: 'redis'; role: 'master' | 'slave'; replicas: number; acks: number; refuse?: string };
function fakeRedis(servers: Record<string, FakeServer>) {
  const data = mapRedis();
  const opened: Array<{ address: string; options: Parameters<RedisClientFactory>[0] }> = [];
  const commands: Array<{ address: string; args: string[] }> = [];
  let destroyed = 0;
  const createClient: RedisClientFactory = (options) => {
    const address = `${options.socket.host}:${options.socket.port}`;
    opened.push({ address, options });
    const server = servers[address];
    const onMap = data.client();
    const send = async (args: string[]): Promise<unknown> => {
      commands.push({ address, args });
      if (server?.kind === 'sentinel' && args[0] === 'SENTINEL' && args[1] === 'GET-MASTER-ADDR-BY-NAME') return server.masters[args[2]] ?? null;
      if (server?.kind === 'redis' && args[0] === 'ROLE') {
        return server.role === 'master'
          ? ['master', 100, Array.from({ length: server.replicas }, (_, i) => ['10.0.0.9', String(6380 + i), '100'])]
          : ['slave', '10.0.0.1', 6379, 'connected', 100];
      }
      if (server?.kind === 'redis' && args[0] === 'WAIT') return server.acks;
      throw new Error(`ERR unknown command '${args[0]}'`);
    };
    return {
      ...onMap,
      get: async (key) => { commands.push({ address, args: ['GET', key] }); return onMap.get(key); },
      set: async (key, value, o) => { commands.push({ address, args: ['SET', key] }); return onMap.set(key, value, o); },
      del: async (key) => { commands.push({ address, args: ['DEL', key] }); return onMap.del(key); },
      eval: async (script, o) => { commands.push({ address, args: ['EVAL', o.keys[0]] }); return onMap.eval(script, o); },
      on: () => undefined,
      connect: async () => {
        if (!server) throw Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });
        if (server.refuse) throw Object.assign(new Error(server.refuse), { name: 'ErrorReply' });
      },
      ping: async () => 'PONG',
      sendCommand: send,
      destroy: () => { destroyed++; },
    };
  };
  return { createClient, opened, commands, destroyed: () => destroyed, reset: data.reset };
}

/** A credential saved before Sentinel support: no Connection Type. */
const SINGLE_SERVER_BEFORE_SENTINEL: CredentialData = {
  host: 'redis.internal', port: 6380, database: 2, user: 'rpa', password: 'redis-password-for-tests', ssl: true, disableTlsVerification: true,
};
const SENTINEL_CREDS: CredentialData = {
  connectionType: 'sentinel', sentinels: 's1:26379, s2:26379, s3', masterName: 'mymaster', database: 3,
  user: 'rpa', password: 'redis-password-for-tests', sentinelUser: 'watcher', sentinelPassword: 'sentinel-password-for-tests', ssl: false,
};
const M1: FakeServer = { kind: 'redis', role: 'master', replicas: 1, acks: 1 };
const SENTINEL_TO_M1: FakeServer = { kind: 'sentinel', masters: { mymaster: ['10.0.0.1', '6379'] } };

describe('RPA Redis: one server (every credential saved before Sentinel)', () => {
  it('a credential without Connection Type connects to its one server with the options it always had, and sends no Sentinel, ROLE or WAIT', async () => {
    const fake = fakeRedis({ 'redis.internal:6380': M1 });
    const store = await redisGuardStore(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: fake.createClient });
    await store.setBreaker('k', { code: 'login_failed', at: 'now', resetKey: '', message: 'm' });
    expect(await store.acquireLock('k', 10_000)).not.toBeNull();
    await store.setSignIns('k', ['2026-12-02T10:00:00.000Z'], 10_000);
    await store.close();
    expect(fake.opened).toEqual([{
      address: 'redis.internal:6380',
      options: {
        socket: { host: 'redis.internal', port: 6380, connectTimeout: 5000, reconnectStrategy: false, tls: true, rejectUnauthorized: false },
        username: 'rpa', password: 'redis-password-for-tests', database: 2,
      },
    }]);
    expect(fake.commands.map((c) => c.args[0])).toEqual(['SET', 'SET', 'SET']);
  });
  it('Connection Type Single Server is the same as none', async () => {
    const fake = fakeRedis({ 'redis.internal:6380': M1 });
    await (await redisGuardStore({ ...SINGLE_SERVER_BEFORE_SENTINEL, connectionType: 'server' }, { createClient: fake.createClient })).close();
    const before = fakeRedis({ 'redis.internal:6380': M1 });
    await (await redisGuardStore(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: before.createClient })).close();
    expect(fake.opened).toEqual(before.opened);
  });
  it('the Sentinel fields are ignored on a single server', async () => {
    const fake = fakeRedis({ 'redis.internal:6380': M1 });
    const { connectionType: _sentinel, ...sentinelFields } = SENTINEL_CREDS;
    await (await redisGuardStore({ ...sentinelFields, ...SINGLE_SERVER_BEFORE_SENTINEL }, { createClient: fake.createClient })).close();
    expect(fake.opened.map((o) => o.address)).toEqual(['redis.internal:6380']);
  });
});

describe('RPA Redis: Sentinel', () => {
  it('parses the sentinel list: host:port, a default port of 26379, IPv6 in brackets, commas, spaces or new lines between', () => {
    expect(parseSentinels('s1:26379, s2:26380\n10.0.0.3 [fd00::4]:26381 [fd00::5] s6')).toEqual([
      { host: 's1', port: 26379 }, { host: 's2', port: 26380 }, { host: '10.0.0.3', port: 26379 },
      { host: 'fd00::4', port: 26381 }, { host: 'fd00::5', port: 26379 }, { host: 's6', port: 26379 },
    ]);
  });
  it.each([
    ['', /^Sentinels is empty\./],
    [' , ', /^Sentinels is empty\./],
    ['s1:0', /^Sentinels: "s1:0" is not a host:port\./],
    ['s1:65536', /^Sentinels: "s1:65536" is not a host:port\./],
    ['fd00::4:26379', /^Sentinels: "fd00::4:26379" is not a host:port\./],
    ['s1:port', /^Sentinels: "s1:port" is not a host:port\./],
    ['redis://s1:26379', /^Sentinels: "redis:\/\/s1:26379" is not a host:port\./],
  ])('a sentinel list %j is a configuration error naming the entry', async (sentinels, message) => {
    const fake = fakeRedis({});
    const err = await redisGuardStore({ ...SENTINEL_CREDS, sentinels }, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(message);
    expect(fake.opened).toEqual([]);
  });
  it('an empty Master Name is a configuration error', async () => {
    const err = await redisGuardStore({ ...SENTINEL_CREDS, masterName: ' ' }, { createClient: fakeRedis({}).createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/^Master Name is empty\./);
  });
  it('asks the sentinels in order, skips one that cannot be reached, and connects to the master it names, checked with ROLE', async () => {
    const fake = fakeRedis({ 's2:26379': SENTINEL_TO_M1, 's3:26379': { kind: 'sentinel', masters: { mymaster: ['10.0.0.2', '6379'] } }, '10.0.0.1:6379': M1 });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient });
    await store.close();
    expect(fake.opened.map((o) => o.address)).toEqual(['s1:26379', 's2:26379', '10.0.0.1:6379']);
    expect(fake.commands.filter((c) => c.address !== '10.0.0.1:6379').map((c) => c.args)).toEqual([['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', 'mymaster']]);
    expect(fake.commands.filter((c) => c.address === '10.0.0.1:6379').map((c) => c.args)).toEqual([['ROLE']]);
  });
  it('sentinels get the sentinel user and password and no database; the master gets the Redis user, password and database; TLS on both', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': M1 });
    await (await redisGuardStore({ ...SENTINEL_CREDS, ssl: true, disableTlsVerification: true }, { createClient: fake.createClient })).close();
    const tls = { tls: true, rejectUnauthorized: false };
    expect(fake.opened.map((o) => o.options)).toEqual([
      { socket: { host: 's1', port: 26379, connectTimeout: 5000, reconnectStrategy: false, ...tls }, username: 'watcher', password: 'sentinel-password-for-tests' },
      { socket: { host: '10.0.0.1', port: 6379, connectTimeout: 5000, reconnectStrategy: false, ...tls }, username: 'rpa', password: 'redis-password-for-tests', database: 3 },
    ]);
  });
  it('sentinels without a user or password get none (not the Redis ones)', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': M1 });
    await (await redisGuardStore({ ...SENTINEL_CREDS, sentinelUser: '', sentinelPassword: '' }, { createClient: fake.createClient })).close();
    expect(fake.opened[0].options).toEqual({ socket: { host: 's1', port: 26379, connectTimeout: 5000, reconnectStrategy: false } });
  });
  it('no sentinel names the master: a configuration error with every sentinel\'s reason, and no login', async () => {
    const fake = fakeRedis({
      's1:26379': { kind: 'sentinel', masters: { other: ['10.0.0.1', '6379'] } },
      's2:26379': { kind: 'sentinel', masters: {}, refuse: 'WRONGPASS invalid username-password pair or user is disabled.' },
    });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe(
      'No Redis Sentinel named a master for "mymaster" (s1:26379: no master by that name; s2:26379: WRONGPASS invalid username-password pair or user is disabled.; '
      + 's3:26379: connect ECONNREFUSED s3:26379), so no login was tried.',
    );
    expect(fake.destroyed()).toBe(fake.opened.length);
    const test = await pingRedis(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect((test as Error).message).toMatch(/^No Redis Sentinel named a master for "mymaster" \(.+\)\. Check Sentinels, Master Name and the sentinel password\.$/);
  });
  it('a named master that answers ROLE as a replica (a failover under way) is refused, so no login is tried', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': { kind: 'redis', role: 'slave', replicas: 0, acks: 0 } });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe('The sentinels name 10.0.0.1:6379 as the master "mymaster", but it is a replica: a failover is under way, so no login was tried.');
    expect(fake.destroyed()).toBe(2);
  });
  it('a master that refuses the Redis credential says so', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': { ...M1, refuse: 'WRONGPASS invalid username-password pair or user is disabled.' } });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('The Redis server refused the credential (WRONGPASS invalid username-password pair or user is disabled.), so no login was tried.');
  });

  it('every write that adds or replaces a record waits until a replica has it (WAIT 1); deletes and reads do not', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': M1 });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, replicaWaitMs: 750 });
    const rec = { code: 'login_failed' as const, at: 'now', resetKey: '', message: 'm' };
    const mark = () => fake.commands.length;
    const sent = (from: number) => fake.commands.slice(from).map((c) => c.args.slice(0, 1).concat(c.args[0] === 'WAIT' ? c.args.slice(1) : []).join(' '));
    let at = mark();
    await store.setBreaker('k', rec);
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    const lock = await store.acquireLock('k', 10_000);
    expect(lock).not.toBeNull();
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    await store.setSignIns('k', ['2026-12-02T10:00:00.000Z'], 10_000);
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    await store.setRepairStop('k', { at: 'now', resetKey: '', version: 1, code: 'incomplete', llmCalls: 1, tokens: 10 });
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    expect(await store.acquireLock('k', 10_000)).toBeNull(); // a lock another run holds: nothing written, nothing to wait for
    await store.getBreaker('k');
    await store.getSignIns('k');
    await store.setSignIns('k', [], 10_000);
    await store.deleteBreaker('k', rec);
    await store.releaseLock('k', lock!);
    await store.deleteRepairStop('k');
    expect(sent(at)).toEqual(['SET', 'GET', 'GET', 'DEL', 'EVAL', 'EVAL', 'DEL']);
    await store.close();
  });
  it('with no replica connected a write goes through as on a single server (there is no copy a failover could promote)', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': { kind: 'redis', role: 'master', replicas: 0, acks: 0 } });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient });
    await store.setBreaker('k', { code: 'login_failed', at: 'now', resetKey: '', message: 'm' });
    expect(await store.acquireLock('k', 10_000)).not.toBeNull();
    expect(fake.commands.filter((c) => c.args[0] === 'WAIT')).toEqual([]);
    await store.close();
  });
  it('a write no replica confirms fails closed: the lock is given back and refused, the trip falls back to the workflow\'s static data', async () => {
    const fake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': { kind: 'redis', role: 'master', replicas: 1, acks: 0 } });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, replicaWaitMs: 750 });
    await expect(store.acquireLock('k', 10_000)).rejects.toThrow(REDIS_NOT_COPIED(750));
    expect(fake.commands.at(-1)?.args).toEqual(['EVAL', `${REDIS_KEY_PREFIX}lock:k`]); // given back: no run holds it
    await expect(store.setSignIns('k', ['2026-12-02T10:00:00.000Z'], 10_000)).rejects.toThrow(REDIS_NOT_COPIED(750));
    const staticData: IDataObject = {};
    const record = await tripBreaker(store, staticData, 'k', { code: 'login_failed', resetKey: '', message: 'm' });
    expect(staticData[BREAKER_KEY]).toEqual({ k: record });
    await store.close();
  });
  it('the credential test names the master and how many replicas hold a copy', async () => {
    const one = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': M1 });
    expect(await pingRedis(SENTINEL_CREDS, { createClient: one.createClient })).toBe('Connection successful. The sentinels name 10.0.0.1:6379 as the master, with 1 replica.');
    const none = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': { kind: 'redis', role: 'master', replicas: 0, acks: 0 } });
    expect(await pingRedis(SENTINEL_CREDS, { createClient: none.createClient })).toBe(
      'Connection successful. The sentinels name 10.0.0.1:6379 as the master, with no replica: a failover would have no copy of the login breaker to promote.',
    );
    expect(await pingRedis(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: fakeRedis({ 'redis.internal:6380': M1 }).createClient })).toBeUndefined();
  });

  const sentinelFake = fakeRedis({ 's1:26379': SENTINEL_TO_M1, '10.0.0.1:6379': M1 });
  guardStoreContract('redis through Sentinel (fake servers)', () => redisGuardStore(SENTINEL_CREDS, { createClient: sentinelFake.createClient }), async () => sentinelFake.reset());
});

describe.skipIf(!process.env.REDIS_URL)('Redis GuardStore', () => {
  const creds = getRedisUrlCredentials();
  // FLUSHDB below: refuse to touch anything but the dedicated test database.
  if (process.env.REDIS_URL && creds.database !== 15) {
    throw new Error(`REDIS_URL must name database 15 (the tests run FLUSHDB); got database ${String(creds.database)}`);
  }
  let raw: ReturnType<typeof createClient>;
  beforeAll(async () => {
    raw = createClient({ url: process.env.REDIS_URL });
    await raw.connect();
  });
  afterAll(async () => {
    await raw?.quit();
  });
  const flush = async () => {
    await raw.flushDb();
  };

  guardStoreContract('redis', () => redisGuardStore(creds), flush);

  describe('redis specifics', () => {
    beforeEach(flush);

    it('keys start with playwrightGuard:', async () => {
      const s = await redisGuardStore(creds);
      await s.setBreaker('k', { code: 'login_failed', at: 'now', resetKey: '', message: 'm' });
      await s.acquireLock('k', 10_000);
      await s.close();
      const keys: string[] = [];
      for await (const batch of raw.scanIterator()) keys.push(...(Array.isArray(batch) ? batch : [batch]));
      expect(keys.length).toBeGreaterThanOrEqual(2);
      expect(keys.every((k) => k.startsWith(REDIS_KEY_PREFIX))).toBe(true);
    });

    it('an invalid stored breaker reads as undefined', async () => {
      await raw.set(`${REDIS_KEY_PREFIX}breaker:k`, '{"code":"nope"}');
      await raw.set(`${REDIS_KEY_PREFIX}breaker:j`, 'not json');
      const s = await redisGuardStore(creds);
      expect(await s.getBreaker('k')).toBeUndefined();
      expect(await s.getBreaker('j')).toBeUndefined();
      await s.close();
    });

    it('an unreachable localhost names a real reason, not an empty AggregateError', async () => {
      const err = await redisGuardStore({ host: 'localhost', port: 1 }, { connectTimeoutMs: 500 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toMatch(/ECONNREFUSED/);
    });

    it('a wrong password is a ConfigError saying the server refused the credential', async () => {
      const err = await redisGuardStore({ ...creds, user: 'no-such-rpa-user', password: 'wrong' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toMatch(/^The Redis server refused the credential \(WRONGPASS .+\), so no login was tried\.$/);
    });

    it('an unreachable server is a ConfigError naming the reason', async () => {
      const err = await redisGuardStore({ host: '127.0.0.1', port: 1 }, { connectTimeoutMs: 500 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toMatch(/^The Redis server could not be reached \(.+\), so no login was tried\.$/);
    });
  });
});
