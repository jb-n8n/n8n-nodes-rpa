import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { ConfigError, type CredentialData } from './config.js';
import { readRecord, readRepairStop } from './breaker-record.js';
import type { BreakerRecord, GuardStore, Lock, RepairStop } from './guard-store.js';

export const REDIS_KEY_PREFIX = 'playwrightGuard:';
/** The credential test's message: no run is involved. */
export const REDIS_TEST_UNREACHABLE = (reason: string) => `The Redis server could not be reached (${reason}).`;
export const REDIS_UNREACHABLE = (reason: string) => `The Redis server could not be reached (${reason}), so no login was tried.`;
export const REDIS_TEST_REFUSED = (reason: string) => `The Redis server refused the credential (${reason}).`;
export const REDIS_REFUSED = (reason: string) => `The Redis server refused the credential (${reason}), so no login was tried.`;
export const REDIS_NO_ANSWER = (ms: number) => `The Redis server did not answer within ${ms} ms.`;
const SENTINEL_LIST_HINT = 'List the sentinels as host:port, separated by commas, for example sentinel-1:26379, sentinel-2:26379, sentinel-3:26379.';
export const REDIS_SENTINELS_EMPTY = `Sentinels is empty. ${SENTINEL_LIST_HINT}`;
export const REDIS_SENTINEL_INVALID = (entry: string) => `Sentinels: "${entry}" is not a host:port. ${SENTINEL_LIST_HINT}`;
export const REDIS_MASTER_NAME_EMPTY = 'Master Name is empty. Enter the name the sentinels monitor the master under (the name in their sentinel monitor line), for example mymaster.';
export const REDIS_SENTINEL_NO_MASTER = (name: string, reasons: string) => `No Redis Sentinel named a master for "${name}" (${reasons}), so no login was tried.`;
export const REDIS_TEST_SENTINEL_NO_MASTER = (name: string, reasons: string) =>
  `No Redis Sentinel named a master for "${name}" (${reasons}). Check Sentinels, Master Name and the sentinel password.`;
export const REDIS_NOT_MASTER = (address: string, name: string) =>
  `The sentinels name ${address} as the master "${name}", but it is a replica: a failover is under way, so no login was tried.`;
export const REDIS_TEST_NOT_MASTER = (address: string, name: string) =>
  `The sentinels name ${address} as the master "${name}", but it is a replica: a failover is under way. Test again in a minute.`;
/** A write the master took but no replica confirmed: a failover could lose it, so the store does not count it as made. */
export const REDIS_NOT_COPIED = (ms: number) => `No Redis replica confirmed the write within ${ms} ms, so it might not survive a failover.`;
export const REDIS_TEST_OK = 'Connection successful';
export const REDIS_TEST_SENTINEL_OK = (address: string, replicas: number) => (replicas > 0
  ? `${REDIS_TEST_OK}. The sentinels name ${address} as the master, with ${replicas} ${replicas === 1 ? 'replica' : 'replicas'}.`
  : `${REDIS_TEST_OK}. The sentinels name ${address} as the master, with no replica: a failover would have no copy of the login breaker to promote.`);

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
/** Every command after connect: a connection that went silent during a long run must not hang the release or the trip. */
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
/** Sentinel: how long a write waits for a replica to confirm it (WAIT), below the command timeout. */
const DEFAULT_REPLICA_WAIT_MS = 2000;
export const SENTINEL_DEFAULT_PORT = 26379;
/** Redis replies that mean the server was reached but refused the user, the password or a command for that user. */
const AUTH_REPLY = /^(WRONGPASS|NOAUTH|NOPERM)\b/;
const COMPARE_AND_DELETE = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0";

const text = (data: CredentialData, key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');

/** What the store passes to createClient: node-redis's options, as far as the store uses them. */
export type RedisConnectOptions = {
  socket: { host: string; port: number; connectTimeout: number; reconnectStrategy: false; tls?: true; rejectUnauthorized?: false };
  username?: string;
  password?: string;
  database?: number;
};
export type RedisNode = { host: string; port: number };

/** One server's socket: no reconnects (a store lives for one run and fails fast), TLS as the credential says. */
function socketOptions(data: CredentialData, node: RedisNode, connectTimeoutMs: number): RedisConnectOptions['socket'] {
  const socket = { host: node.host, port: node.port, connectTimeout: connectTimeoutMs, reconnectStrategy: false as const };
  if (data.ssl !== true) return socket;
  return { ...socket, tls: true as const, ...(data.disableTlsVerification === true ? { rejectUnauthorized: false as const } : {}) };
}

/** A Redis server (the one server, or the master the sentinels name) with the credential's user, password and database. */
function serverOptions(data: CredentialData, node: RedisNode, connectTimeoutMs: number): RedisConnectOptions {
  const database = Number(data.database);
  return {
    socket: socketOptions(data, node, connectTimeoutMs),
    username: text(data, 'user') || undefined,
    password: text(data, 'password') || undefined,
    database: Number.isInteger(database) && database > 0 ? database : undefined,
  };
}

/** A sentinel: its own user and password (none when empty, never the Redis ones), no database. */
function sentinelOptions(data: CredentialData, node: RedisNode, connectTimeoutMs: number): RedisConnectOptions {
  const username = text(data, 'sentinelUser');
  const password = text(data, 'sentinelPassword');
  return { socket: socketOptions(data, node, connectTimeoutMs), ...(username ? { username } : {}), ...(password ? { password } : {}) };
}

/** The one server of a credential saved without a Connection Type (every credential before Sentinel) or with Single Server. */
function singleServer(data: CredentialData): RedisNode {
  const port = Number(data.port);
  return { host: text(data, 'host') || 'localhost', port: Number.isFinite(port) && port > 0 ? port : 6379 };
}

const SENTINEL_ENTRY = /^(?:\[([0-9A-Fa-f:.]+)\]|([^\s:[\]/]+))(?::(\d{1,5}))?$/;

/** Sentinels as host:port (port 26379 when left out, IPv6 in brackets), separated by commas, spaces or new lines. */
export function parseSentinels(list: string): RedisNode[] {
  const entries = list.split(/[\s,]+/).filter(Boolean);
  if (!entries.length) throw new ConfigError(REDIS_SENTINELS_EMPTY);
  return entries.map((entry) => {
    const m = SENTINEL_ENTRY.exec(entry);
    const port = m?.[3] === undefined ? SENTINEL_DEFAULT_PORT : Number(m[3]);
    if (!m || port < 1 || port > 65535) throw new ConfigError(REDIS_SENTINEL_INVALID(entry));
    return { host: m[1] ?? m[2], port };
  });
}

const address = (node: RedisNode) => (node.host.includes(':') ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`);

/** Node's dual-stack connect fails with an AggregateError whose message is empty: fall back to the code, then the first inner error. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const inner = (error as { errors?: unknown }).errors;
    const first = Array.isArray(inner) ? (inner[0] as { message?: unknown; code?: unknown } | undefined) : undefined;
    if (error.message) return error.message;
    if (typeof code === 'string' && code) return code;
    if (typeof first?.message === 'string' && first.message) return first.message;
    if (typeof first?.code === 'string' && first.code) return first.code;
  }
  return String(error);
}

/** The message for a failed connect: a refused credential, or a server that could not be reached; `test` is the credential test's. */
export function connectFailureMessage(error: unknown, kind: 'run' | 'test'): string {
  const reason = reasonOf(error);
  if (AUTH_REPLY.test(reason)) return (kind === 'run' ? REDIS_REFUSED : REDIS_TEST_REFUSED)(reason);
  return (kind === 'run' ? REDIS_UNREACHABLE : REDIS_TEST_UNREACHABLE)(reason);
}

/** Rejects with REDIS_NO_ANSWER when `p` has not settled within `ms`. */
function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(REDIS_NO_ANSWER(ms))), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The serialisation setBreaker writes and deleteBreaker compares: keys in a fixed order, `login` only when present. */
const serialise = (r: BreakerRecord): string => JSON.stringify({
  code: r.code, at: r.at, resetKey: r.resetKey, message: r.message, ...(r.login ? { login: { salt: r.login.salt, hash: r.login.hash } } : {}),
});

/** Stored JSON → value, or undefined when it is missing or not JSON. */
function parsed(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

const parseBreaker = (raw: string | null): BreakerRecord | undefined => readRecord(parsed(raw));

/** The serialisation of a failed-repair record: keys in a fixed order. */
const serialiseStop = (r: RepairStop): string =>
  JSON.stringify({ at: r.at, resetKey: r.resetKey, version: r.version, code: r.code, llmCalls: r.llmCalls, tokens: r.tokens });

/** The commands the store sends: a connected node-redis client, or a fake in tests. */
export interface GuardClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { condition?: 'NX'; expiration: { type: 'PX'; value: number } }): Promise<string | null>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  quit(): Promise<unknown>;
  destroy(): void;
  /** ROLE and WAIT, for a store whose writes a replica confirms (Sentinel). */
  sendCommand?(args: string[]): Promise<unknown>;
}

/** A client before connect(), as createClient returns it. */
export interface RedisConnection extends GuardClient {
  connect(): Promise<unknown>;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  ping(): Promise<unknown>;
  sendCommand(args: string[]): Promise<unknown>;
}
/** node-redis's createClient, or a fake in tests. */
export type RedisClientFactory = (options: RedisConnectOptions) => RedisConnection;
const nodeRedis: RedisClientFactory = (options) => createClient(options);

export type RedisStoreOptions = {
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** Sentinel: how long a write waits for a replica to confirm it (default 2 s). */
  replicaWaitMs?: number;
  createClient?: RedisClientFactory;
};

/** The replicas a master has connected (ROLE), or null when the server is not a master. */
function connectedReplicas(role: unknown): number | null {
  if (!Array.isArray(role) || role[0] !== 'master') return null;
  return Array.isArray(role[2]) ? role[2].length : 0;
}

/**
 * Sentinel: a write that adds or replaces a record counts once a replica has it, so a failover (which promotes a
 * replica) cannot lose it. A master with no replica connected has no copy a failover could promote: the write counts as
 * on a single server. A server that stopped being the master, or no confirmation within `waitMs`, rejects.
 */
async function confirmCopied(client: GuardClient, ms: number, waitMs: number): Promise<void> {
  const send = client.sendCommand?.bind(client);
  if (!send) throw new Error(REDIS_NOT_COPIED(waitMs));
  const replicas = connectedReplicas(await bounded(send(['ROLE']), ms));
  if (replicas === 0) return;
  const confirmed = replicas === null ? 0 : Number(await bounded(send(['WAIT', '1', String(waitMs)]), Math.max(ms, waitMs + 1000)));
  if (!(confirmed >= 1)) throw new Error(REDIS_NOT_COPIED(waitMs));
}

/**
 * The store on a connected client. Every command rejects after `commandTimeoutMs`; close() then destroys the client.
 * With `replicaWaitMs` (Sentinel), every write that adds or replaces a record waits for a replica (confirmCopied);
 * deletes do not: a delete that a failover loses leaves the guard stricter (an open breaker, a lock until it expires).
 */
export function guardStoreOnClient(client: GuardClient, opts: { commandTimeoutMs?: number; replicaWaitMs?: number } = {}): GuardStore {
  const ms = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const breakerKey = (key: string) => `${REDIS_KEY_PREFIX}breaker:${key}`;
  const lockKey = (key: string) => `${REDIS_KEY_PREFIX}lock:${key}`;
  const stopKey = (key: string) => `${REDIS_KEY_PREFIX}repair:${key}`;
  const signInsKey = (key: string) => `${REDIS_KEY_PREFIX}signins:${key}`;
  const compareAndDelete = (key: string, value: string) => bounded(client.eval(COMPARE_AND_DELETE, { keys: [key], arguments: [value] }), ms);
  const waitMs = opts.replicaWaitMs;
  const copied = async () => {
    if (waitMs !== undefined) await confirmCopied(client, ms, waitMs);
  };
  return {
    shared: true,
    async getBreaker(key) {
      return parseBreaker(await bounded(client.get(breakerKey(key)), ms));
    },
    async setBreaker(key, record) {
      await bounded(client.set(breakerKey(key), serialise(record)), ms);
      await copied();
    },
    async deleteBreaker(key, expected) {
      await compareAndDelete(breakerKey(key), serialise(expected));
    },
    async getRepairStop(key) {
      return readRepairStop(parsed(await bounded(client.get(stopKey(key)), ms)));
    },
    async setRepairStop(key, record) {
      await bounded(client.set(stopKey(key), serialiseStop(record)), ms);
      await copied();
    },
    async deleteRepairStop(key) {
      await bounded(client.del(stopKey(key)), ms);
    },
    async getSignIns(key) {
      const value = parsed(await bounded(client.get(signInsKey(key)), ms));
      return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [];
    },
    async setSignIns(key, times, ttlMs) {
      if (!times.length) {
        await bounded(client.del(signInsKey(key)), ms);
        return;
      }
      await bounded(client.set(signInsKey(key), JSON.stringify(times), { expiration: { type: 'PX', value: Math.max(1, Math.ceil(ttlMs)) } }), ms);
      await copied();
    },
    async acquireLock(key, ttlMs) {
      const token = randomUUID();
      const set = await bounded(client.set(lockKey(key), token, { condition: 'NX', expiration: { type: 'PX', value: Math.max(1, Math.ceil(ttlMs)) } }), ms);
      if (set !== 'OK') return null;
      // A lock no replica holds could be taken again after a failover: give it back and refuse the run (its TTL frees it
      // if the give-back fails too).
      const failure = await copied().then(() => undefined, (error: unknown) => ({ error }));
      if (failure) {
        await compareAndDelete(lockKey(key), token).catch(() => undefined);
        throw failure.error;
      }
      return { token, expiresAt: Date.now() + ttlMs } satisfies Lock;
    },
    async releaseLock(key, lock) {
      await compareAndDelete(lockKey(key), lock.token);
    },
    async close() {
      try {
        await bounded(client.quit(), ms);
      } catch {
        client.destroy();
      }
    },
  };
}

type Kind = 'run' | 'test';
type Connected = { client: RedisConnection; master?: { address: string; replicas: number } };

/** createClient and connect(); the client is destroyed when connect fails. Never throws. */
async function open(factory: RedisClientFactory, options: RedisConnectOptions): Promise<{ client: RedisConnection } | { error: unknown }> {
  const client = factory(options);
  client.on('error', () => {}); // surfaced through the failing command or connect(), never as an unhandled event
  const failure = await client.connect().then(() => undefined, (error: unknown) => ({ error }));
  if (failure) {
    client.destroy();
    return failure;
  }
  return { client };
}

/** Asks one sentinel for the master's address; null with the reason when it cannot say. Never throws. */
async function askSentinel(factory: RedisClientFactory, options: RedisConnectOptions, name: string, ms: number): Promise<{ master: RedisNode } | { reason: string }> {
  const opened = await open(factory, options);
  if ('error' in opened) return { reason: reasonOf(opened.error) };
  const reply = await bounded(opened.client.sendCommand(['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', name]), ms).then((r) => ({ r }), (error: unknown) => ({ error }));
  opened.client.destroy();
  if ('error' in reply) return { reason: reasonOf(reply.error) };
  const [host, port] = Array.isArray(reply.r) ? reply.r.map(String) : [];
  if (!host || !(Number(port) > 0)) return { reason: 'no master by that name' };
  return { master: { host, port: Number(port) } };
}

/**
 * Redis Sentinel, as the Sentinel client guidelines describe it: ask the sentinels in order for the master's address,
 * connect to it and check with ROLE that it is the master (a sentinel that has not seen a failover yet names the old one).
 * One connection to the master for the store's life, no reconnects: a run whose master goes away mid-run fails closed,
 * and the next run asks the sentinels again. Reads go to the master too: a replica may not have the latest breaker.
 */
async function connectThroughSentinels(data: CredentialData, factory: RedisClientFactory, connectMs: number, ms: number, kind: Kind): Promise<Connected> {
  const sentinels = parseSentinels(text(data, 'sentinels'));
  const name = text(data, 'masterName').trim();
  if (!name) throw new ConfigError(REDIS_MASTER_NAME_EMPTY);
  const reasons: string[] = [];
  let master: RedisNode | undefined;
  for (const sentinel of sentinels) {
    const answer = await askSentinel(factory, sentinelOptions(data, sentinel, connectMs), name, ms);
    if ('master' in answer) {
      master = answer.master;
      break;
    }
    reasons.push(`${address(sentinel)}: ${answer.reason}`);
  }
  if (!master) throw new ConfigError((kind === 'run' ? REDIS_SENTINEL_NO_MASTER : REDIS_TEST_SENTINEL_NO_MASTER)(name, reasons.join('; ')));
  const opened = await open(factory, serverOptions(data, master, connectMs));
  if ('error' in opened) throw new ConfigError(connectFailureMessage(opened.error, kind));
  const role = await bounded(opened.client.sendCommand(['ROLE']), ms).then((r) => ({ r }), (error: unknown) => ({ error }));
  const replicas = 'error' in role ? null : connectedReplicas(role.r);
  if (replicas === null) {
    opened.client.destroy();
    if ('error' in role) throw new ConfigError(connectFailureMessage(role.error, kind));
    throw new ConfigError((kind === 'run' ? REDIS_NOT_MASTER : REDIS_TEST_NOT_MASTER)(address(master), name));
  }
  return { client: opened.client, master: { address: address(master), replicas } };
}

async function connect(data: CredentialData, opts: RedisStoreOptions, kind: Kind): Promise<Connected> {
  const factory = opts.createClient ?? nodeRedis;
  const connectMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  if (data.connectionType === 'sentinel') return await connectThroughSentinels(data, factory, connectMs, opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, kind);
  // The throw stays out of a catch block (as in config.ts), where the lint rule would ask for a NodeApiError.
  const opened = await open(factory, serverOptions(data, singleServer(data), connectMs));
  if ('error' in opened) throw new ConfigError(connectFailureMessage(opened.error, kind));
  return opened;
}

/**
 * Connects with an RPA Redis credential (one server, or the master the sentinels name); throws ConfigError when it cannot
 * be reached or refuses the credential. Through Sentinel, writes wait for a replica (guardStoreOnClient).
 */
export async function redisGuardStore(credentials: CredentialData, opts: RedisStoreOptions = {}): Promise<GuardStore> {
  const { client, master } = await connect(credentials, opts, 'run');
  return guardStoreOnClient(client, {
    commandTimeoutMs: opts.commandTimeoutMs,
    ...(master ? { replicaWaitMs: opts.replicaWaitMs ?? DEFAULT_REPLICA_WAIT_MS } : {}),
  });
}

/**
 * Connects and PINGs, for the credential test. Rejects with a ConfigError when unreachable or refused. Through Sentinel
 * it answers which master the sentinels name and how many replicas it has.
 */
export async function pingRedis(credentials: CredentialData, opts: Pick<RedisStoreOptions, 'createClient'> = {}): Promise<string | void> {
  const { client, master } = await connect(credentials, opts, 'test');
  try {
    await bounded(client.ping(), DEFAULT_COMMAND_TIMEOUT_MS);
  } finally {
    try {
      await bounded(client.quit(), DEFAULT_COMMAND_TIMEOUT_MS);
    } catch {
      client.destroy();
    }
  }
  return master ? REDIS_TEST_SENTINEL_OK(master.address, master.replicas) : undefined;
}
