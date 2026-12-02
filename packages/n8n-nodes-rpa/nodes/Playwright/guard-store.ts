import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INode } from 'n8n-workflow';
import { ConfigError, CREDENTIALS, SHARE_ACROSS_WORKERS } from './config.js';
import type { NodeContext } from './context.js';
import { redisGuardStore } from './redis-store.js';

/** auth_blocked: a run typed a one-time code the site refused (errors.ts codeRefused); only a new reset key opens it. */
export type BreakerCode = 'login_failed' | 'account_locked' | 'auth_blocked';
/** A slow, salted hash of the username and password a site rejected (see loginFingerprints in guard.ts), both base64. */
export type LoginFingerprint = { salt: string; hash: string };
/** `login` only on a login_failed record made since the fingerprint was added: a corrected login then gets one try. */
export type BreakerRecord = { code: BreakerCode; at: string; resetKey: string; message: string; login?: LoginFingerprint };
export type Lock = { token: string; expiresAt: number };
/**
 * A repair that failed (repair-stop.ts): when, with which AI Repair Reset Key, the steps version, the failure's code and
 * what the chat model used. Nothing from the site or the model's words.
 */
export type RepairStop = { at: string; resetKey: string; version: number | null; code: string; llmCalls: number; tokens: number };

/** Field-by-field equality of two breaker records. */
export function sameRecord(a: BreakerRecord | undefined, b: BreakerRecord | undefined): boolean {
  return a !== undefined && b !== undefined && a.code === b.code && a.at === b.at && a.resetKey === b.resetKey && a.message === b.message
    && a.login?.salt === b.login?.salt && a.login?.hash === b.login?.hash;
}

/** Where the login breaker and the run lock live. */
export interface GuardStore {
  /**
   * True when every n8n process sees the same store (Redis). Then the breaker is not written to workflow static data
   * except as a fallback when the store write fails: a queue-mode worker saves static data whole, from a copy that
   * starts empty, so writing it would overwrite other nodes' static data.
   */
  readonly shared: boolean;
  getBreaker(key: string): Promise<BreakerRecord | undefined>;
  setBreaker(key: string, record: BreakerRecord): Promise<void>;
  /** Deletes only if the stored record still equals `expected` (field by field). */
  deleteBreaker(key: string, expected: BreakerRecord): Promise<void>;
  getRepairStop(key: string): Promise<RepairStop | undefined>;
  setRepairStop(key: string, record: RepairStop): Promise<void>;
  deleteRepairStop(key: string): Promise<void>;
  /** The times (ISO) of an account's sign-ins in the last hour, for Options → Sign-Ins Per Hour; [] when none. */
  getSignIns(key: string): Promise<string[]>;
  /** Replaces them, kept for `ttlMs` (an hour). Called only under the account's run lock (sign-in-budget.ts). */
  setSignIns(key: string, times: string[], ttlMs: number): Promise<void>;
  /** Null when another holder has an unexpired lock. */
  acquireLock(key: string, ttlMs: number): Promise<Lock | null>;
  /** Releases only if `lock.token` still holds it. */
  releaseLock(key: string, lock: Lock): Promise<void>;
  close(): Promise<void>;
}

// Process-wide state. Static data is a per-execution copy that n8n saves only when a non-manual execution
// ends, so it cannot serialize overlapping executions (locks) and is not saved for manual runs (breakers).
const breakers = new Map<string, BreakerRecord>();
const locks = new Map<string, Lock>();
const repairStops = new Map<string, RepairStop>();
const signIns = new Map<string, { times: string[]; expiresAt: number }>();

const memoryStore: GuardStore = {
  shared: false,
  async getBreaker(key) {
    return breakers.get(key);
  },
  async setBreaker(key, record) {
    breakers.set(key, record);
  },
  async deleteBreaker(key, expected) {
    if (sameRecord(breakers.get(key), expected)) breakers.delete(key);
  },
  async getRepairStop(key) {
    return repairStops.get(key);
  },
  async setRepairStop(key, record) {
    repairStops.set(key, record);
  },
  async deleteRepairStop(key) {
    repairStops.delete(key);
  },
  async getSignIns(key) {
    const entry = signIns.get(key);
    if (entry && entry.expiresAt <= performance.now()) signIns.delete(key);
    return [...(signIns.get(key)?.times ?? [])];
  },
  async setSignIns(key, times, ttlMs) {
    if (times.length) signIns.set(key, { times: [...times], expiresAt: performance.now() + ttlMs });
    else signIns.delete(key);
  },
  async acquireLock(key, ttlMs) {
    const now = performance.now();
    const held = locks.get(key);
    if (held && held.expiresAt > now) return null;
    const lock: Lock = { token: randomUUID(), expiresAt: now + ttlMs };
    locks.set(key, lock);
    return lock;
  },
  async releaseLock(key, lock) {
    if (locks.get(key)?.token === lock.token) locks.delete(key);
  },
  async close() {},
};

/** The one process-wide in-memory store; close() is a no-op. */
export function memoryGuardStore(): GuardStore {
  return memoryStore;
}

export function resetMemoryGuardStoreForTests(): void {
  breakers.clear();
  locks.clear();
  repairStops.clear();
  signIns.clear();
}

export const QUEUE_NEEDS_REDIS =
  'n8n runs in queue mode, so Run Steps and Import Steps with an RPA Site Login need an RPA Redis credential: without it the login breaker and run lock would not be shared between workers. Attach an RPA Redis credential (the Redis that n8n\'s queue uses works).';
/** The same for a version 2 node, whose RPA Redis slot shows only with the switch on. */
export const QUEUE_NEEDS_REDIS_V2 =
  'n8n runs in queue mode, so Run Steps and Import Steps with an RPA Site Login need an RPA Redis credential: without it the login breaker and run lock would not be shared between workers. Turn on Share Login Breaker Across Workers (RPA Redis) and attach an RPA Redis credential (the Redis that n8n\'s queue uses works).';
export const queueNeedsRedis = (node: Pick<INode, 'typeVersion'>): string => ((node.typeVersion ?? 1) >= 2 ? QUEUE_NEEDS_REDIS_V2 : QUEUE_NEEDS_REDIS);

/**
 * Whether the node runs with its RPA Redis credential. Version 1: when one is attached, as always. Version 2: only with
 * Share Login Breaker Across Workers on and Runs On not A Windows desktop app, where its slot shows; otherwise it runs
 * as a version 1 node without the credential (n8n would refuse to read one whose slot is hidden).
 */
export function redisAttached(node: Pick<INode, 'typeVersion' | 'parameters' | 'credentials'>): boolean {
  if (!node.credentials?.[CREDENTIALS.redis]) return false;
  if ((node.typeVersion ?? 1) < 2) return true;
  return node.parameters?.[SHARE_ACROSS_WORKERS] === true && node.parameters?.runsOn !== 'desktop';
}

/** Test seams for where the guard store comes from: the Redis factory and how n8n's execution mode is read. */
export type GuardStoreDeps = {
  redis?: typeof redisGuardStore;
  /** Default: process.env.EXECUTIONS_MODE. */
  executionsMode?: string | undefined;
  /** Default: process.argv (n8n's `worker` command forces queue mode in its own config). */
  argv?: readonly string[];
  /** Default: process.env.EXECUTIONS_MODE_FILE (n8n reads the mode from this file when it is set). */
  executionsModeFile?: string | undefined;
  readFile?: (path: string) => string;
};

/**
 * True when this n8n process runs in queue mode: EXECUTIONS_MODE=queue, the `worker` command, or an
 * EXECUTIONS_MODE_FILE that says queue. A mode file that cannot be read counts as queue mode (fail closed).
 */
export function isQueueMode(deps: GuardStoreDeps = {}): boolean {
  const mode = 'executionsMode' in deps ? deps.executionsMode : process.env.EXECUTIONS_MODE;
  if (mode?.trim() === 'queue') return true;
  const argv = 'argv' in deps ? deps.argv : process.argv;
  if (argv?.[2] === 'worker') return true;
  const file = 'executionsModeFile' in deps ? deps.executionsModeFile : process.env.EXECUTIONS_MODE_FILE;
  if (!file) return false;
  try {
    return (deps.readFile ?? ((path: string) => readFileSync(path, 'utf8')))(file).trim() === 'queue';
  } catch {
    return true;
  }
}

/**
 * The store for one Run Steps item: Redis when an RPA Redis credential is attached, else the in-process store, except
 * in queue mode where that would not be shared between workers (a ConfigError). The caller closes it.
 */
export async function openGuardStore(ctx: NodeContext, itemIndex: number, deps: GuardStoreDeps = {}): Promise<GuardStore> {
  if (redisAttached(ctx.getNode())) {
    return await (deps.redis ?? redisGuardStore)(await ctx.getCredentials(CREDENTIALS.redis, itemIndex));
  }
  if (isQueueMode(deps)) throw new ConfigError(queueNeedsRedis(ctx.getNode()));
  return memoryGuardStore();
}
