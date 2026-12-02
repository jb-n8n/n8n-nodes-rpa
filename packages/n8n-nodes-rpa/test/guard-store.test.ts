import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import type { IDataObject } from 'n8n-workflow';
import { ConfigError, type CredentialData } from '../nodes/Playwright/config.js';
import { isQueueMode, memoryGuardStore, openGuardStore, QUEUE_NEEDS_REDIS, resetMemoryGuardStoreForTests } from '../nodes/Playwright/guard-store.js';
import { BREAKER_KEY, tripBreaker } from '../nodes/Playwright/guard.js';
import {
  connectFailureMessage, guardStoreOnClient, masterAddress, parseSentinels, pingRedis, REDIS_KEY_PREFIX, REDIS_NO_REPLICA, REDIS_NOT_COPIED,
  REDIS_TEST_WARN_NO_REPLICA, REDIS_TEST_WARN_NO_REPLICA_ALLOWED, REDIS_TEST_WARN_NOT_ENFORCED, redisGuardStore, safeText,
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
 * `roles` is what ROLE answers, one entry per call (the last one repeats); `hang` never answers the connect or commands.
 */
type FakeServer =
  | { kind: 'sentinel'; masters: Record<string, unknown>; refuse?: string; hang?: 'connect' | 'command' }
  | { kind: 'redis'; roles: Array<'master' | 'slave'>; replicas: number; acks: number; info?: string; refuse?: string; hang?: 'connect' | 'command' };
function fakeRedis(servers: Record<string, FakeServer>) {
  const data = mapRedis();
  const opened: Array<{ address: string; options: Parameters<RedisClientFactory>[0] }> = [];
  const commands: Array<{ address: string; args: string[] }> = [];
  let destroyed = 0;
  const never = () => new Promise<never>(() => {});
  const createClient: RedisClientFactory = (options) => {
    const address = `${options.socket.host}:${options.socket.port}`;
    opened.push({ address, options });
    const server = servers[address];
    const onMap = data.client();
    let roleCalls = 0;
    const send = async (args: string[]): Promise<unknown> => {
      commands.push({ address, args });
      if (server?.hang === 'command') return never();
      if (server?.kind === 'sentinel' && args[0] === 'SENTINEL' && args[1] === 'GET-MASTER-ADDR-BY-NAME') return server.masters[args[2]] ?? null;
      if (server?.kind === 'redis' && args[0] === 'ROLE') {
        const role = server.roles[Math.min(roleCalls++, server.roles.length - 1)];
        return role === 'master'
          ? ['master', 100, Array.from({ length: server.replicas }, (_, i) => ['10.0.0.9', String(6380 + i), '100'])]
          : ['slave', '10.0.0.1', 6379, 'connected', 100];
      }
      if (server?.kind === 'redis' && args[0] === 'WAIT') return server.acks;
      if (server?.kind === 'redis' && args[0] === 'INFO' && server.info !== undefined) return server.info;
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
        if (server.hang === 'connect') return never();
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
const ENFORCED = '# Replication\r\nrole:master\r\nconnected_slaves:1\r\nmin_slaves_good_slaves:1\r\n';
const M1: FakeServer = { kind: 'redis', roles: ['master'], replicas: 1, acks: 1, info: ENFORCED };
const NO_REPLICA: FakeServer = { kind: 'redis', roles: ['master'], replicas: 0, acks: 0, info: '# Replication\r\nrole:master\r\nconnected_slaves:0\r\n' };
const TO = (host: string, port = '6379'): FakeServer => ({ kind: 'sentinel', masters: { mymaster: [host, port] } });
/** Three sentinels that agree on 10.0.0.1:6379. */
const AGREED = { 's1:26379': TO('10.0.0.1'), 's2:26379': TO('10.0.0.1'), 's3:26379': TO('10.0.0.1') };
const REC = { code: 'login_failed' as const, at: 'now', resetKey: '', message: 'm' };
const STOP = { at: 'now', resetKey: '', version: 1, code: 'incomplete', llmCalls: 1, tokens: 10 };

describe('RPA Redis: one server (every credential saved before Sentinel)', () => {
  it('a credential without Connection Type connects to its one server with the options it always had, and sends no Sentinel, ROLE or WAIT', async () => {
    const fake = fakeRedis({ 'redis.internal:6380': M1 });
    const store = await redisGuardStore(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: fake.createClient });
    await store.setBreaker('k', REC);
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
  it.each([['Sentinel'], ['sentinel '], [1], [{}], [['sentinel']], ['']])('an unknown Connection Type (%j) is a configuration error, never a local Redis', async (connectionType) => {
    const fake = fakeRedis({ 'localhost:6379': M1 });
    const err = await redisGuardStore({ ...SINGLE_SERVER_BEFORE_SENTINEL, connectionType } as CredentialData, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/^Connection Type .+ is neither Single Server nor Redis Sentinel\./);
    expect(fake.opened).toEqual([]);
  });
  it('a server that accepts the connection and never answers is given up after the connect timeout, and its client destroyed', async () => {
    const fake = fakeRedis({ 'redis.internal:6380': { ...M1, hang: 'connect' } });
    const started = Date.now();
    const err = await redisGuardStore(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: fake.createClient, connectTimeoutMs: 50 }).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((err as Error).message).toBe('The Redis server could not be reached (no answer within 50 ms), so no login was tried.');
    expect(fake.destroyed()).toBe(1);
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
    [Array.from({ length: 17 }, (_, i) => `s${i}`).join(','), /^Sentinels lists 17 sentinels; at most 16 are allowed\.$/],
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

  it('asks every sentinel at once and connects to the master they name, checked with ROLE', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
    await (await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient })).close();
    expect(fake.opened.map((o) => o.address)).toEqual(['s1:26379', 's2:26379', 's3:26379', '10.0.0.1:6379']);
    for (const s of ['s1:26379', 's2:26379', 's3:26379']) {
      expect(fake.commands.filter((c) => c.address === s).map((c) => c.args)).toEqual([['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', 'mymaster']]);
    }
    expect(fake.commands.filter((c) => c.address === '10.0.0.1:6379').map((c) => c.args)).toEqual([['ROLE']]);
  });
  describe('the master needs more than half of the listed sentinels', () => {
    const connected = async (servers: Record<string, FakeServer>, sentinels = SENTINEL_CREDS.sentinels) => {
      const fake = fakeRedis({ ...servers, '10.0.0.1:6379': M1, '10.0.0.2:6379': M1 });
      const r = await redisGuardStore({ ...SENTINEL_CREDS, sentinels }, { createClient: fake.createClient }).then(
        async (s) => { await s.close(); return fake.opened.at(-1)?.address; },
        (e: unknown) => e as Error,
      );
      return { r, fake };
    };
    it('2 of 3 agree (the third cannot be reached): their master', async () => {
      expect((await connected({ 's2:26379': TO('10.0.0.1'), 's3:26379': TO('10.0.0.1') })).r).toBe('10.0.0.1:6379');
    });
    it('2 agree and 1 names another (a stale sentinel, listed first): the two win', async () => {
      expect((await connected({ 's1:26379': TO('10.0.0.2'), 's2:26379': TO('10.0.0.1'), 's3:26379': TO('10.0.0.1') })).r).toBe('10.0.0.1:6379');
    });
    it('host names are compared without case', async () => {
      expect((await connected({ 's1:26379': TO('Redis-1.internal'), 's2:26379': TO('redis-1.INTERNAL'), 's3:26379': TO('10.0.0.1') })).fake.opened.at(-1)?.address)
        .toBe('Redis-1.internal:6379');
    });
    it('1 of 3 answers: refused, naming what each said, and no server is connected', async () => {
      const { r, fake } = await connected({ 's1:26379': TO('10.0.0.1'), 's2:26379': { kind: 'sentinel', masters: {} } });
      expect(r).toBeInstanceOf(ConfigError);
      expect((r as Error).message).toBe(
        'No majority of the 3 listed Redis Sentinels named the same master for "mymaster": 1 named one '
        + '(s1:26379: 10.0.0.1:6379; s2:26379: no master by that name; s3:26379: connect ECONNREFUSED s3:26379), so no login was tried.',
      );
      expect(fake.opened.map((o) => o.address)).not.toContain('10.0.0.1:6379');
    });
    it('three different answers: refused', async () => {
      const { r } = await connected({ 's1:26379': TO('10.0.0.1'), 's2:26379': TO('10.0.0.2'), 's3:26379': TO('10.0.0.3') });
      expect((r as Error).message).toMatch(/^No majority of the 3 listed Redis Sentinels named the same master for "mymaster": 3 named one \(/);
    });
    it('a list of one is its own majority', async () => {
      expect((await connected({ 's1:26379': TO('10.0.0.1') }, 's1')).r).toBe('10.0.0.1:6379');
    });
    it('a sentinel listed twice counts once: 1 of 2 is no majority', async () => {
      const { r } = await connected({ 's1:26379': TO('10.0.0.1') }, 's1:26379, S1, s2');
      expect((r as Error).message).toMatch(/^No majority of the 2 listed Redis Sentinels/);
    });
    it('2 of 4 is no majority', async () => {
      const { r } = await connected({ 's1:26379': TO('10.0.0.1'), 's2:26379': TO('10.0.0.1'), 's3:26379': TO('10.0.0.2') }, 's1, s2, s3, s4');
      expect((r as Error).message).toMatch(/^No majority of the 4 listed Redis Sentinels named the same master for "mymaster": 3 named one/);
    });
    it('a sentinel that accepts the connection and never answers, and one that never answers the command, count as no answer within one limit', async () => {
      const fake = fakeRedis({ 's1:26379': { ...TO('10.0.0.1'), hang: 'connect' }, 's2:26379': { ...TO('10.0.0.1'), hang: 'command' }, 's3:26379': TO('10.0.0.1'), '10.0.0.1:6379': M1 });
      const started = Date.now();
      const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, connectTimeoutMs: 100, commandTimeoutMs: 100 }).catch((e: unknown) => e);
      expect(Date.now() - started).toBeLessThan(1000); // all at once: not 3 x (connect + command)
      expect((err as Error).message).toBe(
        'No majority of the 3 listed Redis Sentinels named the same master for "mymaster": 1 named one '
        + '(s1:26379: no answer within 100 ms; s2:26379: The Redis server did not answer within 100 ms.; s3:26379: 10.0.0.1:6379), so no login was tried.',
      );
      expect(fake.destroyed()).toBe(3);
    });
  });

  describe('what a sentinel\'s answer may do', () => {
    it.each([
      [['10.0.0.1', '0x50']], [['10.0.0.1', '1e3']], [['10.0.0.1', '99999']], [['10.0.0.1', '1.5']], [['10.0.0.1', '0']],
      [['10.0.0.1\r\nx', '6379']], [['redis host', '6379']], [['http://10.0.0.1', '6379']], [['x'.repeat(254), '6379']],
      [[['10.0.0.1', 'x'], '6379']], [['10.0.0.1']], [['-rf', '6379']], [['::1x', '6379']], ['10.0.0.1:6379'],
    ])('an answer %j is no host and port: refused naming the sentinel, never connected', async (answer) => {
      const bad = { kind: 'sentinel' as const, masters: { mymaster: answer } };
      const fake = fakeRedis({ 's1:26379': bad, 's2:26379': bad, 's3:26379': bad });
      const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
      expect((err as Error).message).toContain('s1:26379: answered with something that is not a host and port');
      expect(fake.opened.map((o) => o.address)).toEqual(['s1:26379', 's2:26379', 's3:26379']);
    });
    it('accepts host names, IPv4 and IPv6 answers', () => {
      expect(masterAddress(['redis-1.internal', '6379'])).toEqual({ host: 'redis-1.internal', port: 6379 });
      expect(masterAddress(['rpa_redis-1', '1'])).toEqual({ host: 'rpa_redis-1', port: 1 });
      expect(masterAddress(['10.0.0.1', '65535'])).toEqual({ host: '10.0.0.1', port: 65535 });
      expect(masterAddress(['fd00::5', '6379'])).toEqual({ host: 'fd00::5', port: 6379 });
    });
    it('with Allowed Master Hosts set, a master outside the list is refused before any connection (no password goes to it)', async () => {
      const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
      const err = await redisGuardStore({ ...SENTINEL_CREDS, allowedMasterHosts: '10.0.0.5, Redis-2.internal' }, { createClient: fake.createClient }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toBe('The sentinels name 10.0.0.1:6379 as the master "mymaster", which is not in Allowed Master Hosts, so no password was sent to it and no login was tried.');
      expect(fake.opened.map((o) => o.address)).not.toContain('10.0.0.1:6379');
      const ok = fakeRedis({ 's1:26379': TO('redis-2.internal'), 's2:26379': TO('REDIS-2.internal'), 's3:26379': TO('10.0.0.1'), 'redis-2.internal:6379': M1 });
      await (await redisGuardStore({ ...SENTINEL_CREDS, allowedMasterHosts: '10.0.0.5, Redis-2.internal' }, { createClient: ok.createClient })).close();
      const v6 = fakeRedis({ 's1:26379': TO('fd00::5'), 's2:26379': TO('fd00::5'), 's3:26379': TO('fd00::5'), 'fd00::5:6379': M1 });
      await (await redisGuardStore({ ...SENTINEL_CREDS, allowedMasterHosts: '[fd00::5]' }, { createClient: v6.createClient })).close();
    });
    it('a sentinel\'s error text is cut to 200 characters without control characters', async () => {
      const long = `ERR ${'x'.repeat(300)}`;
      const fake = fakeRedis({ 's1:26379': { kind: 'sentinel', masters: {}, refuse: `ERR line one\r\nline two\u0007${long}` } });
      const err = await redisGuardStore({ ...SENTINEL_CREDS, sentinels: 's1' }, { createClient: fake.createClient }).catch((e: unknown) => e);
      const said = /\(s1:26379: (.*)\), so no login/.exec((err as Error).message)?.[1] ?? '';
      expect(said.startsWith('ERR line oneline two')).toBe(true);
      expect(said).toHaveLength(201);
      expect(said.endsWith('…')).toBe(true);
      expect(safeText('a\u0000b\u009fc')).toBe('abc');
    });
  });

  it('sentinels get the sentinel user and password and no database; the master gets the Redis user, password and database; TLS on both', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
    await (await redisGuardStore({ ...SENTINEL_CREDS, ssl: true }, { createClient: fake.createClient })).close();
    const sockets = (host: string, port: number) => ({ host, port, connectTimeout: 5000, reconnectStrategy: false, tls: true });
    expect(fake.opened.map((o) => o.options)).toEqual([
      ...['s1', 's2', 's3'].map((s) => ({ socket: sockets(s, 26379), username: 'watcher', password: 'sentinel-password-for-tests' })),
      { socket: sockets('10.0.0.1', 6379), username: 'rpa', password: 'redis-password-for-tests', database: 3 },
    ]);
  });
  it('each TLS verification switch covers its own servers: Disable TLS Verification the Redis servers, its sentinel twin the sentinels', async () => {
    const tls = async (switches: CredentialData) => {
      const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
      await (await redisGuardStore({ ...SENTINEL_CREDS, ssl: true, ...switches }, { createClient: fake.createClient })).close();
      return [fake.opened[0].options.socket.rejectUnauthorized, fake.opened[3].options.socket.rejectUnauthorized];
    };
    expect(await tls({})).toEqual([undefined, undefined]);
    expect(await tls({ disableTlsVerification: true })).toEqual([undefined, false]);
    expect(await tls({ disableSentinelTlsVerification: true })).toEqual([false, undefined]);
    expect(await tls({ disableTlsVerification: true, disableSentinelTlsVerification: true })).toEqual([false, false]);
  });
  it('sentinels without a user or password get none (not the Redis ones)', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
    await (await redisGuardStore({ ...SENTINEL_CREDS, sentinelUser: '', sentinelPassword: '' }, { createClient: fake.createClient })).close();
    expect(fake.opened[0].options).toEqual({ socket: { host: 's1', port: 26379, connectTimeout: 5000, reconnectStrategy: false } });
  });
  it('a named master that answers ROLE as a replica (a failover under way) is refused, so no login is tried', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': { ...M1, roles: ['slave'] } });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe('The sentinels name 10.0.0.1:6379 as the master "mymaster", but it is a replica: a failover is under way, so no login was tried.');
    expect(fake.destroyed()).toBe(4);
  });
  it('a named master that cannot be reached is named in the run\'s error and the credential test', async () => {
    const fake = fakeRedis(AGREED);
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('The Redis master the sentinels name, 10.0.0.1:6379, could not be reached (connect ECONNREFUSED 10.0.0.1:6379), so no login was tried.');
    const test = await pingRedis(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect((test as Error).message).toMatch(/^The Redis master the sentinels name, 10\.0\.0\.1:6379, could not be reached \(.+\)\. The sentinels must announce an address n8n can reach/);
  });
  it('a named master that accepts the connection and never answers is given up after the connect timeout', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': { ...M1, hang: 'connect' } });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, connectTimeoutMs: 50 }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('The Redis master the sentinels name, 10.0.0.1:6379, could not be reached (no answer within 50 ms), so no login was tried.');
    expect(fake.destroyed()).toBe(4);
  });
  it('a master that refuses the Redis credential says so', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': { ...M1, refuse: 'WRONGPASS invalid username-password pair or user is disabled.' } });
    const err = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('The Redis server refused the credential (WRONGPASS invalid username-password pair or user is disabled.), so no login was tried.');
  });

  it('every write that adds or replaces a record waits until a replica has it (WAIT 1); deletes and reads do not', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, replicaWaitMs: 750 });
    const mark = () => fake.commands.length;
    const sent = (from: number) => fake.commands.slice(from).map((c) => c.args.slice(0, 1).concat(c.args[0] === 'WAIT' ? c.args.slice(1) : []).join(' '));
    let at = mark();
    await store.setBreaker('k', REC);
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    const lock = await store.acquireLock('k', 10_000);
    expect(lock).not.toBeNull();
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    await store.setSignIns('k', ['2026-12-02T10:00:00.000Z'], 10_000);
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    await store.setRepairStop('k', STOP);
    expect(sent(at)).toEqual(['SET', 'ROLE', 'WAIT 1 750']);
    at = mark();
    expect(await store.acquireLock('k', 10_000)).toBeNull(); // a lock another run holds: nothing written, nothing to wait for
    await store.getBreaker('k');
    await store.getSignIns('k');
    await store.setSignIns('k', [], 10_000);
    await store.deleteBreaker('k', REC);
    await store.releaseLock('k', lock!);
    await store.deleteRepairStop('k');
    expect(sent(at)).toEqual(['SET', 'GET', 'GET', 'DEL', 'EVAL', 'EVAL', 'DEL']);
    await store.close();
  });

  /** Every write that must be confirmed, on a store whose master answers ROLE with `roles` after the connect's ROLE. */
  const refusedWrites = async (server: FakeServer, message: string, creds: CredentialData = SENTINEL_CREDS) => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': server });
    const store = await redisGuardStore(creds, { createClient: fake.createClient, replicaWaitMs: 750 });
    await expect(store.setBreaker('b', REC)).rejects.toThrow(message);
    await expect(store.setSignIns('s', ['2026-12-02T10:00:00.000Z'], 10_000)).rejects.toThrow(message);
    await expect(store.setRepairStop('r', STOP)).rejects.toThrow(message);
    await expect(store.acquireLock('l', 10_000)).rejects.toThrow(message);
    expect(fake.commands.at(-1)?.args).toEqual(['EVAL', `${REDIS_KEY_PREFIX}lock:l`]); // given back: no run holds it
    expect(fake.commands.filter((c) => c.args[0] === 'WAIT')).toEqual([]);
    expect(await store.getBreaker('l')).toBeUndefined();
    await store.close();
  };
  it('a master with no replica connected (an old master after a failover) confirms nothing: every write rejects and the lock is given back', async () => {
    await refusedWrites(NO_REPLICA, REDIS_NO_REPLICA);
  });
  it('a server that answers ROLE as a replica after a good connect (demoted during the run) confirms nothing', async () => {
    await refusedWrites({ ...M1, roles: ['master', 'slave'] }, REDIS_NOT_COPIED(750));
  });
  it('Allow Writes Without a Replica: with no replica connected a write counts as on a single server (no WAIT); a demoted server still refuses', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': NO_REPLICA });
    const store = await redisGuardStore({ ...SENTINEL_CREDS, allowWritesWithoutReplica: true }, { createClient: fake.createClient });
    await store.setBreaker('k', REC);
    expect(await store.acquireLock('k', 10_000)).not.toBeNull();
    expect(fake.commands.filter((c) => c.args[0] === 'WAIT')).toEqual([]);
    await store.close();
    await refusedWrites({ ...M1, roles: ['master', 'slave'] }, REDIS_NOT_COPIED(750), { ...SENTINEL_CREDS, allowWritesWithoutReplica: true });
  });
  it('the switch is Sentinel only and needs exactly true', async () => {
    for (const allow of ['true', 1, undefined]) {
      await refusedWrites(NO_REPLICA, REDIS_NO_REPLICA, { ...SENTINEL_CREDS, allowWritesWithoutReplica: allow } as CredentialData);
    }
  });
  it('a write no replica confirms in time fails closed: the lock is given back and refused, the trip falls back to the workflow\'s static data', async () => {
    const fake = fakeRedis({ ...AGREED, '10.0.0.1:6379': { ...M1, acks: 0 } });
    const store = await redisGuardStore(SENTINEL_CREDS, { createClient: fake.createClient, replicaWaitMs: 750 });
    await expect(store.acquireLock('k', 10_000)).rejects.toThrow(REDIS_NOT_COPIED(750));
    expect(fake.commands.at(-1)?.args).toEqual(['EVAL', `${REDIS_KEY_PREFIX}lock:k`]);
    const staticData: IDataObject = {};
    const record = await tripBreaker(store, staticData, 'k', { code: 'login_failed', resetKey: '', message: 'm' });
    expect(staticData[BREAKER_KEY]).toEqual({ k: record });
    await store.close();
  });

  describe('the credential test', () => {
    const ping = (server: FakeServer, creds: CredentialData = SENTINEL_CREDS) => pingRedis(creds, { createClient: fakeRedis({ ...AGREED, '10.0.0.1:6379': server }).createClient });
    it('names the master and its replicas, with no warning when a replica is connected and min-replicas-to-write is enforced', async () => {
      expect(await ping(M1)).toBe('Connection successful. The sentinels name 10.0.0.1:6379 as the master, with 1 replica connected.');
    });
    it('warns, without failing, when no replica is connected and when min-replicas-to-write is not enforced', async () => {
      expect(await ping(NO_REPLICA)).toBe(
        'Connection successful. The sentinels name 10.0.0.1:6379 as the master, with 0 replicas connected. '
        + `${REDIS_TEST_WARN_NO_REPLICA} ${REDIS_TEST_WARN_NOT_ENFORCED}`,
      );
      expect(await ping(NO_REPLICA, { ...SENTINEL_CREDS, allowWritesWithoutReplica: true })).toContain(REDIS_TEST_WARN_NO_REPLICA_ALLOWED);
      expect(await ping({ ...M1, info: '# Replication\r\nrole:master\r\nconnected_slaves:1\r\n' })).toBe(
        `Connection successful. The sentinels name 10.0.0.1:6379 as the master, with 1 replica connected. ${REDIS_TEST_WARN_NOT_ENFORCED}`,
      );
    });
    it('warns when INFO cannot be read (an ACL without +info)', async () => {
      const { info: _none, ...noInfo } = M1 as Extract<FakeServer, { kind: 'redis' }>;
      expect(await ping(noInfo)).toBe(
        "Connection successful. The sentinels name 10.0.0.1:6379 as the master, with 1 replica connected. Warning: INFO replication could not be read (ERR unknown command 'INFO'), so whether the master enforces min-replicas-to-write is unknown.",
      );
    });
    it('a single server answers with the plain message', async () => {
      expect(await pingRedis(SINGLE_SERVER_BEFORE_SENTINEL, { createClient: fakeRedis({ 'redis.internal:6380': M1 }).createClient })).toBeUndefined();
    });
    it('no majority: the test wording says what to check', async () => {
      const err = await pingRedis(SENTINEL_CREDS, { createClient: fakeRedis({}).createClient }).catch((e: unknown) => e);
      expect((err as Error).message).toMatch(/^No majority of the 3 listed Redis Sentinels named the same master for "mymaster": 0 named one \(.+\)\. Check Sentinels \(list every sentinel\), Master Name and the sentinel password\.$/);
    });
  });

  const sentinelFake = fakeRedis({ ...AGREED, '10.0.0.1:6379': M1 });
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
