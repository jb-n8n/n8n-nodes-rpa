// List Machines: the operation reads RPA Control's machine list with the client key of the RPA Control credential and
// outputs one item per machine; the service decides which pools a key sees. A stand-in RPA Control over http on
// 127.0.0.1 that answers by the key it is given.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, type ICredentialDataDecryptedObject } from 'n8n-workflow';
import { Playwright, DISPATCH } from '../nodes/Playwright/Playwright.node.js';
import { OPERATION_OPTIONS } from '../nodes/Playwright/description/index.js';
import {
  CONTROL_MACHINE_FIELDS, getWhileNotLeader, listRpaControlMachines, loadControlProtocol, NOT_LEADER_AT_ONCE_MAX_MS, NOT_LEADER_AT_ONCE_TRIES, NOT_LEADER_QUICK_TRIES,
  RPA_CONTROL_LEADER_WAIT_MS, rpaControlConfig,
  rpaControlReplicasChanging, type Answer,
} from '../nodes/Playwright/control.js';
import { executeListMachines } from '../nodes/Playwright/operations/listMachines.js';
import { harness } from './harness.js';

const newKey = () => `rpa_ck_${randomBytes(32).toString('base64url')}`;

interface Machine { name: string; pool: string; status: string; version: string | null; online: boolean; busy: boolean; lastSeen: string | null; policyHash?: string }
const machine = (name: string, pool: string, over: Partial<Machine> = {}): Machine => ({
  name, pool, status: 'active', version: '0.3.0', online: true, busy: false, lastSeen: '2026-12-02T09:30:00.000Z', ...over,
});
const POLICY_HASH = 'd'.repeat(64);

interface Seen { method: string; path: string; authorization?: string; upgrade?: string }
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await stop?.();
  stop = undefined;
});

/** RPA Control's machine list: a key sees the machines of its pools (`keys`), any other key is refused. */
async function fakeControl(keys: Record<string, Machine[]>, override?: (n: number) => Reply | undefined) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ method: req.method ?? '', path: req.url ?? '', authorization: req.headers.authorization, upgrade: req.headers.upgrade });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
    const forced = override?.(seen.length);
    if (forced) return send(forced.status, forced.body, forced.headers);
    if (req.url !== '/v1/machines') return send(404, { error: 'not_found', message: 'There is nothing at this path on this listener.' });
    const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const list = keys[key];
    if (!list) return send(401, { error: 'unauthorized', message: 'The client key is not valid.' }, { 'www-authenticate': 'Bearer' });
    return send(200, { machines: list });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  stop = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { port, seen, url: `http://127.0.0.1:${port}`, credential: (key: string) => ({ url: `http://127.0.0.1:${port}`, clientKey: `${key}@127.0.0.1:${port}` }) };
}

const run = (credential: ICredentialDataDecryptedObject | undefined, over: { continueOnFail?: boolean } = {}) =>
  executeListMachines(harness({ params: { operation: 'listMachines' }, ...(credential ? { credentials: { rpaControlApi: credential } } : {}), continueOnFail: over.continueOnFail ?? false }));

describe('List Machines', () => {
  it('is an operation of the node, listMachines, and runs through the node\'s dispatch', () => {
    expect(OPERATION_OPTIONS.find((o) => o.value === 'listMachines')).toMatchObject({ name: 'List Machines' });
    expect(Object.keys(DISPATCH)).toContain('listMachines');
    const slot = new Playwright().description.credentials?.find((c) => c.name === 'rpaControlApi');
    // The work queue operations and List Review Items take RPA Queue instead.
    expect(slot?.displayOptions?.show).toEqual({ operation: ['runSteps', 'listMachines'] });
    // The only credential a List Machines node shows: no browser credential is asked for or kept.
    const d = new Playwright().description;
    const shown = (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter({ operation: 'listMachines' }, c, null, d)).map((c) => c.name);
    expect(shown).toEqual(['rpaControlApi']);
  });

  it('outputs one item per machine: name, pool, status, online, busy, version, last seen and policy hash (null when the service has none)', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: [machine('win-01', 'finance', { busy: true, policyHash: POLICY_HASH }), machine('win-02', 'finance', { status: 'revoked', online: false, version: null, lastSeen: null })] });
    const [data] = await run(control.credential(key));
    expect(data.map((i) => i.json)).toEqual([
      { name: 'win-01', pool: 'finance', status: 'active', online: true, busy: true, version: '0.3.0', lastSeen: '2026-12-02T09:30:00.000Z', policyHash: POLICY_HASH },
      { name: 'win-02', pool: 'finance', status: 'revoked', online: false, busy: false, version: null, lastSeen: null, policyHash: null },
    ]);
    expect(data.every((i) => i.pairedItem !== undefined)).toBe(true);
    expect(Object.keys(data[0].json)).toEqual([...CONTROL_MACHINE_FIELDS]);
  });

  it('asks RPA Control once, with the client key and nothing else: a plain GET of the machine list', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: [machine('win-01', 'finance')] });
    await run(control.credential(key));
    expect(control.seen).toEqual([{ method: 'GET', path: '/v1/machines', authorization: `Bearer ${key}`, upgrade: undefined }]);
  });

  it('shows only what the service answers for the key: two keys, two lists, and the output never holds a key', async () => {
    const finance = newKey();
    const hr = newKey();
    const control = await fakeControl({ [finance]: [machine('win-01', 'finance')], [hr]: [machine('win-09', 'hr')] });
    const a = (await run(control.credential(finance)))[0].map((i) => i.json.name);
    const b = (await run(control.credential(hr)))[0].map((i) => i.json.name);
    expect([a, b]).toEqual([['win-01'], ['win-09']]);
    expect(JSON.stringify([a, b])).not.toContain('rpa_ck_');
  });

  it('a key with no machine gives no item', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: [] });
    expect(await run(control.credential(key))).toEqual([[]]);
  });

  it('a refused key gives the credential test\'s own message, and not the key', async () => {
    const control = await fakeControl({});
    const key = newKey();
    const at = control.url;
    const message = `RPA Control at ${at} refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another RPA Control.`;
    await expect(run(control.credential(key))).rejects.toThrow(message);
    const [items] = await run(control.credential(key), { continueOnFail: true });
    expect(items).toHaveLength(1);
    expect(items[0].json).toMatchObject({ error: message, details: { configError: true } });
    expect(JSON.stringify(items)).not.toContain(key);
  });

  it('needs the RPA Control credential, and refuses a credential the node would refuse for any operation', async () => {
    await expect(run(undefined)).rejects.toThrow('This operation reads RPA Control: attach an RPA Control credential.');
    await expect(run({ url: 'https://rpa.example.com', clientKey: 'rpa_ak_' + 'A'.repeat(43) + '@rpa.example.com' })).rejects.toThrow(/admin key, which never goes into n8n/);
  });

  it('a service that is not RPA Control, or has no machine list, is named, with no status or text shown', async () => {
    const key = newKey();
    const html = await fakeControl({}, () => ({ status: 200, body: '<html>login</html>' }));
    await expect(run(html.credential(key))).rejects.toThrow(`The service at ${html.url} did not answer as RPA Control`);
    await stop?.();
    const old = await fakeControl({ [key]: [] }, () => ({ status: 404, body: { error: 'not_found', message: 'There is nothing at this path on this listener.' } }));
    await expect(run(old.credential(key))).rejects.toThrow(`RPA Control at ${old.url} has no machine list`);
  });

  it('retries a replica that does not lead (503 not_leader) and then lists', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: [machine('win-01', 'finance')] }, (n) => (n === 1 ? { status: 503, body: { error: 'not_leader', message: 'x' }, headers: { 'retry-after': '0' } } : undefined));
    const [data] = await run(control.credential(key));
    expect(data.map((i) => i.json.name)).toEqual(['win-01']);
  });

  describe('while the replicas change over (503 not_leader)', () => {
    // A clock of the test: sleeping moves it, so nothing waits.
    const clock = () => {
      let at = 0;
      const waits: number[] = [];
      return { waits, now: () => at, random: () => 0.5, sleep: async (ms: number) => void (waits.push(ms), (at += ms)) };
    };
    const notLeader: Reply = { status: 503, body: { error: 'not_leader', message: 'x' }, headers: { 'retry-after': '1' } };
    const list = async (control: Awaited<ReturnType<typeof fakeControl>>, key: string, time: ReturnType<typeof clock>) => {
      const protocol = await loadControlProtocol();
      return listRpaControlMachines(rpaControlConfig(control.credential(key), protocol), protocol, time);
    };

    it('asks again after a few milliseconds, and lists when a replica leads', async () => {
      const key = newKey();
      const control = await fakeControl({ [key]: [machine('win-01', 'finance')] }, (n) => (n <= 2 ? notLeader : undefined));
      const time = clock();
      const r = await list(control, key, time);
      expect(r).toMatchObject({ ok: true, machines: [{ name: 'win-01' }] });
      // random 0.5: 10 ms each of the first three tries.
      expect(time.waits).toEqual([10, 10]);
      expect(control.seen).toHaveLength(3);
    });

    it('gives up after about 15 s with one sentence', async () => {
      const key = newKey();
      const control = await fakeControl({ [key]: [] }, () => notLeader);
      const time = clock();
      const r = await list(control, key, time);
      expect(r).toEqual({ ok: false, message: rpaControlReplicasChanging(control.url) });
      expect(time.waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(15_000);
      expect(r.ok === false && r.message).toContain('its replicas are changing over');
    });

    it('does not ask again for a 503 without the code, or for a 4xx', async () => {
      const key = newKey();
      const proxy = await fakeControl({ [key]: [] }, () => ({ status: 503, body: 'Service Unavailable', headers: { 'retry-after': '1' } }));
      const time = clock();
      expect((await list(proxy, key, time)).ok).toBe(false);
      expect([proxy.seen.length, time.waits]).toEqual([1, []]);
      await stop?.();
      const refused = await fakeControl({}, undefined);
      expect((await list(refused, key, time)).ok).toBe(false);
      expect([refused.seen.length, time.waits]).toEqual([1, []]);
    });
  });

  // getWhileNotLeader itself (every call of the node to RPA Control or RPA Queue but the trigger's claim goes through
  // it), with answers of the test's own and its clock: no server, nothing waits.
  describe('the wait for a leader (getWhileNotLeader)', () => {
    const clock = (random: () => number = () => 0.5) => {
      let at = 0;
      const waits: number[] = [];
      return { waits, now: () => at, random, sleep: async (ms: number) => void (waits.push(ms), (at += ms)) };
    };
    const answer = (status: number, error?: string, retryAfter?: string): Answer =>
      ({ status, body: error ? JSON.stringify({ error, message: 'x' }) : 'Service Unavailable', keyExchange: '', ...(retryAfter !== undefined ? { retryAfter } : {}) });
    const ok = answer(200, undefined);
    /** `once` that answers not_leader (with `retryAfter`) while `standby(n)` says so for the n-th try (from 1), else 200. */
    const replicas = (standby: (n: number) => boolean, retryAfter?: string) => {
      let n = 0;
      const once = async () => (standby(++n) ? answer(503, 'not_leader', retryAfter) : ok);
      return { once, tries: () => n };
    };

    it(`asks the first ${NOT_LEADER_AT_ONCE_TRIES} not_leader of a row again after 0 to ${NOT_LEADER_AT_ONCE_MAX_MS} ms, the rest of the first ${NOT_LEADER_QUICK_TRIES} after 250 ms and its random part, without waiting for Retry-After; from the next one by the leader backoff, Retry-After its floor`, async () => {
      const protocol = await loadControlProtocol();
      // Retry-After: 3. Tries 1 to 3: 10 ms at random 0.5. The quick tries from the 4th: 250 ms + 0.5 × 125 = 312 ms. The leader backoff from the 13th: 0.5 × min(5 s, 0.5 s × 2^k), at least 3 s.
      const quick = [10, 10, 10, 312, 312, 312, 312, 312, 312, 312, 312, 312];
      const r1 = replicas((n) => n <= 14, '3');
      const t1 = clock();
      expect(await getWhileNotLeader(r1.once, protocol, t1)).toMatchObject({ answer: { status: 200 }, leaderless: false });
      expect(t1.waits).toEqual([...quick, 3000, 3000]);
      expect(r1.tries()).toBe(15);
      // Without Retry-After: the leader backoff's own waits (250, 500, 1000, 2000 ms at random 0.5).
      const r2 = replicas((n) => n <= 16);
      const t2 = clock();
      expect((await getWhileNotLeader(r2.once, protocol, t2)).leaderless).toBe(false);
      expect(t2.waits).toEqual([...quick, 250, 500, 1000, 2000]);
      // The random part of tries 1 to 3: 0 ms at random 0, 20 ms at random 0.999. Try 4 as before: 250 ms at random 0, just under 375 ms at random 0.999.
      const low = clock(() => 0);
      await getWhileNotLeader(replicas((n) => n <= 4, '1').once, protocol, low);
      const high = clock(() => 0.999);
      await getWhileNotLeader(replicas((n) => n <= 4, '1').once, protocol, high);
      expect([low.waits, high.waits]).toEqual([[0, 0, 0, 250], [20, 20, 20, 374]]);
    });

    it(`starts no try ${RPA_CONTROL_LEADER_WAIT_MS / 1000} s or more after the first, and then returns the last answer as leaderless`, async () => {
      const protocol = await loadControlProtocol();
      const always = replicas(() => true, '1');
      const time = clock();
      const r = await getWhileNotLeader(always.once, protocol, time);
      expect(r).toMatchObject({ answer: { status: 503 }, code: 'not_leader', leaderless: true });
      expect(time.waits).toEqual([10, 10, 10, 312, 312, 312, 312, 312, 312, 312, 312, 312, 1000, 1000, 1000, 2000, 2500, 2500]);
      expect(time.waits.reduce((a, b) => a + b, 0)).toBeLessThan(RPA_CONTROL_LEADER_WAIT_MS);
      expect(always.tries()).toBe(time.waits.length + 1);
      // A Retry-After the wait cannot hold ends the row at the 13th.
      const far = replicas(() => true, '30');
      const t = clock();
      expect((await getWhileNotLeader(far.once, protocol, t)).leaderless).toBe(true);
      expect([t.waits, far.tries()]).toEqual([[10, 10, 10, 312, 312, 312, 312, 312, 312, 312, 312, 312], 13]);
    });

    it('a standby that answers half of the tries: every call reaches the leader, quickly, and a long row is rare', async () => {
      const protocol = await loadControlProtocol();
      // A fixed sequence of coin flips (a linear congruential generator): which replica each new connection reaches.
      let seed = 12345;
      const flip = () => (seed = (seed * 48271) % 2147483647) / 2147483647 < 0.5;
      const spent: number[] = [];
      for (let call = 0; call < 500; call++) {
        const time = clock(() => (seed % 1000) / 1000);
        const r = await getWhileNotLeader(replicas(() => flip(), '1').once, protocol, time);
        expect(r.leaderless).toBe(false);
        // Tries 1 to 3 wait 0 to 20 ms, tries 4 to 12 wait 250 to 375 ms; only the 13th of a row and later wait 1 s (Retry-After) or more.
        time.waits.forEach((w, i) => {
          const fits = i < NOT_LEADER_AT_ONCE_TRIES ? w >= 0 && w <= NOT_LEADER_AT_ONCE_MAX_MS : i < NOT_LEADER_QUICK_TRIES ? w >= 250 && w < 375 : w >= 1000;
          expect(fits).toBe(true);
        });
        spent.push(time.waits.reduce((a, b) => a + b, 0));
      }
      // About half of the calls wait not at all, and a call reaches the leader backoff only after 12 not_leader in a
      // row (about one in 8,000); the quick tries of a row wait 3.5 s at most (three of 20 ms, nine of under 375 ms).
      expect(spent.filter((ms) => ms === 0).length).toBeGreaterThan(200);
      expect(spent.filter((ms) => ms > 3500).length).toBeLessThanOrEqual(1);
    });

    it('does not ask again for a 503 with another code or none, a 4xx, or a 200', async () => {
      const protocol = await loadControlProtocol();
      for (const final of [answer(503, 'internal_error', '1'), answer(503, undefined, '1'), answer(429, 'rate_limited', '1'), answer(401, 'unauthorized'), answer(403, 'forbidden'), ok]) {
        let tries = 0;
        const time = clock();
        const r = await getWhileNotLeader(async () => {
          tries++;
          return final;
        }, protocol, time);
        expect([r.answer.status, r.leaderless, tries, time.waits]).toEqual([final.status, false, 1, []]);
      }
      // Another answer ends a row: the not_leader after it starts a new one, with quick tries again.
      const seq = [answer(503, 'not_leader', '1'), answer(503, 'not_leader', '1'), answer(429, 'rate_limited', '1')];
      let i = 0;
      const time = clock();
      expect((await getWhileNotLeader(async () => seq[i++], protocol, time)).answer.status).toBe(429);
      expect(time.waits).toEqual([10, 10]);
    });

    it('a signal ends a wait at once (the real clock)', async () => {
      const protocol = await loadControlProtocol();
      const stop = new AbortController();
      let tries = 0;
      // Retry-After: 10 at the 13th: a wait of 10 s, ended by the signal; the next try then fails as a stopped request does.
      // random 0: the first three quick tries wait 0 ms, the other nine 250 ms (2.25 s in all).
      const once = async () => {
        tries++;
        if (stop.signal.aborted) throw Object.assign(new Error('stopped'), { code: 'ABORTED' });
        if (tries === NOT_LEADER_QUICK_TRIES + 1) setTimeout(() => stop.abort(), 20);
        return answer(503, 'not_leader', tries <= NOT_LEADER_QUICK_TRIES ? '0' : '10');
      };
      const started = Date.now();
      await expect(getWhileNotLeader(once, protocol, { random: () => 0 }, stop.signal)).rejects.toMatchObject({ code: 'ABORTED' });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(tries).toBe(NOT_LEADER_QUICK_TRIES + 2);
    });
  });

  it('the instance policy decides first: an address services.control does not list is refused before anything connects', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: [machine('win-01', 'finance')] });
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services: { control: [{ url: 'https://control.example.com' }] } }));
    await expect(run(control.credential(key))).rejects.toThrow();
    expect(control.seen).toEqual([]);
  });
});
