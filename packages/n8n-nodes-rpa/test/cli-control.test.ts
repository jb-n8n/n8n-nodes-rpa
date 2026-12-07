// `npx n8n-nodes-rpa control …` (setup/control-admin.mts): an RPA Control admin's commands through the admin API,
// against a stand-in admin API on 127.0.0.1. The admin key comes from a file or standard input, never the command
// line; a token or client key is printed once; nothing is sent before the input is checked.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT, runCli } from '../setup/cli.mjs';

const secret = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;
const ADMIN_KEY = secret('rpa_ak_');
const TOKEN = secret('rpa_et_');
const CLIENT_KEY = secret('rpa_ck_');
const METRICS_TOKEN = secret('rpa_mt_');
const HEALTH_TOKEN = secret('rpa_ht_');
const CLIENT_HASH = randomBytes(32).toString('hex');

const dir = mkdtempSync(join(tmpdir(), 'rpa-control-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const KEY_FILE = join(dir, 'admin-key');
writeFileSync(KEY_FILE, `${ADMIN_KEY}\n`, { mode: 0o600 });

interface Seen { method: string; path: string; authorization?: string; body: unknown }
let server: Server;
let seen: Seen[];
let answer: (r: Seen) => { status: number; body: unknown };
let url: string;

/** The stand-in admin API: it records each request and answers with `answer`. */
const standIn: RequestListener = (req: IncomingMessage, res: ServerResponse) => {
  let text = '';
  req.on('data', (c) => (text += c));
  req.on('end', () => {
    const r: Seen = { method: req.method ?? '', path: req.url ?? '', authorization: req.headers.authorization, body: text ? JSON.parse(text) : undefined };
    seen.push(r);
    const a = answer(r);
    res.writeHead(a.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(a.body));
  });
};

/**
 * A new key and its self-signed certificate naming `host` as a DNS name only, as the certificates of RPA Control's
 * `entrypoint.sh init` do, made with the openssl command line into the test folder. Test material only.
 */
function testCertificate(host: string): { certFile: string; keyFile: string; cert: string; key: string } {
  const at = mkdtempSync(join(dir, 'tls-'));
  const certFile = join(at, 'tls_cert.pem');
  const keyFile = join(at, 'tls_key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256', '-days', '2',
    '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', keyFile, '-out', certFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  return { certFile, keyFile, cert: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8') };
}

beforeEach(async () => {
  seen = [];
  answer = () => ({ status: 500, body: { error: 'internal_error', message: 'not set' } });
  server = createServer(standIn);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Runs the command line in process: its exit code and what it printed on stdout and stderr. */
async function control(...args: string[]) {
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
  const code = await runCli(['control', ...args]);
  vi.restoreAllMocks();
  return { code, out, err };
}
const count = (text: string, part: string) => text.split(part).length - 1;
const auth = () => ['--admin-url', url, '--admin-key-file', KEY_FILE];

describe('npx n8n-nodes-rpa control', () => {
  it('token: makes a token for a pool with the admin key, and shows the token once', async () => {
    answer = () => ({ status: 201, body: { id: 't-1', pool: 'finance', uses: 5, expiresAt: '2026-12-03T10:00:00.000Z', token: TOKEN } });
    const r = await control('token', '--pool', 'finance', '--uses', '5', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/admin/tokens', authorization: `Bearer ${ADMIN_KEY}`, body: { pool: 'finance', uses: 5 } }]);
    expect(count(r.out, TOKEN)).toBe(1);
    expect(r.err).toBe('');
    expect(r.out).not.toContain(ADMIN_KEY);

    const j = await control('token', '--pool', 'finance', '--hours', '48', '--json', ...auth());
    expect(count(j.out, TOKEN)).toBe(1);
    expect(JSON.parse(j.out)).toMatchObject({ ok: true, command: 'control token', data: { token: TOKEN, pool: 'finance' } });
    expect(seen[1].body).toEqual({ pool: 'finance', hours: 48 });
  });

  it('refuses a key or token on the command line, in any place, before anything is sent, and never echoes it', async () => {
    for (const args of [
      ['token', '--pool', 'finance', '--admin-key', ADMIN_KEY, '--admin-url', url],
      ['token', '--pool', 'finance', '--admin-url', url, '--admin-key-file', ADMIN_KEY],
      ['machines', `--admin-url=${url}`, ADMIN_KEY],
      ['key', 'create', '--pools', CLIENT_KEY, ...auth()],
      ['approve', TOKEN, ...auth()],
      ['machines', METRICS_TOKEN, ...auth()],
      ['audit', '--after', HEALTH_TOKEN, ...auth()],
    ]) {
      const r = await control(...args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.out + r.err).toMatch(/on the command line is refused/);
      for (const s of [ADMIN_KEY, CLIENT_KEY, TOKEN, METRICS_TOKEN, HEALTH_TOKEN]) expect(r.out + r.err).not.toContain(s);
    }
    expect(seen).toEqual([]);
  });

  it('key create: prints the client key once, bound to its address as the RPA Control credential takes it', async () => {
    const bound = `${CLIENT_KEY}@rpa.example.com:8443`;
    answer = () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools: ['finance'], queues: ['invoices'], expiresAt: null, clientKey: bound } });
    const r = await control('key', 'create', '--pools', 'finance', '--queues', 'invoices', '--expires', '2027-06-30', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/admin/client-keys', body: { name: 'n8n', pools: ['finance'], queues: ['invoices'], expiresAt: '2027-06-30T00:00:00.000Z' } });
    expect(count(r.out, CLIENT_KEY)).toBe(1);
    expect(r.out).toContain(bound);
    // A key with a pool belongs in the RPA Control credential.
    expect(r.out).toContain('Paste it as the Client Key of the RPA Control credential in n8n, or save it as the key file of npx n8n-nodes-rpa setup --control:');
    expect(r.out).not.toContain('RPA Queue');
  });

  it('key create --audit: an audit key with no pools or queues, printed once for the instance policy; listed as such', async () => {
    const bound = `${CLIENT_KEY}@rpa.example.com`;
    answer = (q) => (q.method === 'GET'
      ? { status: 200, body: { clientKeys: [{ id: 'k-2', name: 'n8n-audit', pools: [], queues: [], audit: true, createdAt: '2026-12-03T00:00:00.000Z', expiresAt: null, revokedAt: null }] } }
      : { status: 201, body: { id: 'k-2', name: 'n8n-audit', pools: [], queues: [], audit: true, expiresAt: null, clientKey: bound } });
    const r = await control('key', 'create', '--audit', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen[0].body).toEqual({ name: 'n8n-audit', pools: [], queues: [], audit: true });
    expect(count(r.out, bound)).toBe(1);
    expect(r.out).toContain('audit.clientKeyFile');
    for (const extra of [['--pools', 'finance'], ['--queues', 'q']]) {
      expect((await control('key', 'create', '--audit', ...extra, ...auth())).code).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(1);
    const listed = await control('key', 'list', ...auth());
    expect(listed.out).toMatch(/^k-2  n8n-audit  audit events only\s+active$/m);
    const j = await control('key', 'list', '--json', ...auth());
    expect(JSON.parse(j.out).data.clientKeys[0]).toMatchObject({ id: 'k-2', audit: true });
  });

  it('key create --read-only: a read-only key for pools and no queue, printed once for the tool that reads them; listed as such', async () => {
    const bound = `${CLIENT_KEY}@rpa.example.com`;
    let readOnlyAnswer = true;
    answer = (q) => (q.method === 'GET'
      ? { status: 200, body: { clientKeys: [{ id: 'k-3', name: 'scaler', pools: ['finance', 'hr'], queues: [], audit: false, readOnly: true, createdAt: '2026-12-03T00:00:00.000Z', expiresAt: null, revokedAt: null }] } }
      : { status: 201, body: { id: 'k-3', name: 'read-only', pools: ['finance', 'hr'], queues: [], audit: false, ...(readOnlyAnswer ? { readOnly: true } : {}), expiresAt: null, clientKey: bound } });
    const r = await control('key', 'create', '--read-only', '--pools', 'finance,hr', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen[0].body).toEqual({ name: 'read-only', pools: ['finance', 'hr'], queues: [], readOnly: true });
    expect(count(r.out, bound)).toBe(1);
    expect(r.out).toContain('Read-only key "read-only" for pools finance, hr: it reads the machines and capacity of those pools (GET /v1/machines, GET /v1/pools) and nothing else.');
    const j = await control('key', 'create', '--read-only', '--pools', 'finance', '--name', 'scaler', '--json', ...auth());
    expect(seen[1].body).toEqual({ name: 'scaler', pools: ['finance'], queues: [], readOnly: true });
    expect(JSON.parse(j.out)).toMatchObject({ ok: true, command: 'control key create', data: { readOnly: true, queues: [], clientKey: bound } });
    for (const extra of [[], ['--queues', 'q'], ['--pools', 'finance', '--queues', 'q'], ['--pools', 'finance', '--audit']]) {
      expect((await control('key', 'create', '--read-only', ...extra, ...auth())).code, extra.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(2);
    // An answer that is not a read-only key (a replica of an older version leads, and made a key for the pools): the key
    // is not shown, also with --json.
    readOnlyAnswer = false;
    for (const extra of [[], ['--json']]) {
      const refused = await control('key', 'create', '--read-only', '--pools', 'finance', ...extra, ...auth());
      expect(refused.code, extra.join(' ')).toBe(EXIT.problems);
      expect(refused.out + refused.err).not.toContain(CLIENT_KEY);
      expect(refused.out + refused.err).toContain('not read-only, so it is not shown');
    }
    const listed = await control('key', 'list', ...auth());
    expect(listed.out).toMatch(/^k-3  scaler  pools finance,hr  read-only\s+active$/m);
    const lj = await control('key', 'list', '--json', ...auth());
    expect(JSON.parse(lj.out).data.clientKeys[0]).toMatchObject({ id: 'k-3', readOnly: true, pools: ['finance', 'hr'] });
  });

  it('queue create: the queue name and what it feeds, on the admin API, and how a client key reaches it; anything else is refused before it is sent', async () => {
    const made = { name: 'invoices', createdAt: '2026-12-03T09:00:00.000Z', feeds: 'browser', limit: 4 };
    answer = () => ({ status: 201, body: made });
    const r = await control('queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '4', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/admin/queues', authorization: `Bearer ${ADMIN_KEY}`, body: { name: 'invoices', feeds: 'browser', limit: 4 } }]);
    expect(r.out).toContain('Work queue invoices is made; it feeds browser, which takes 4 runs at once. A client key reaches it once it names it: npx n8n-nodes-rpa control key create --queues invoices.');
    const j = await control('queue', 'create', 'invoices', '--feeds', 'pool:finance', '--json', ...auth());
    expect(seen[1].body).toEqual({ name: 'invoices', feeds: 'pool:finance' });
    expect(JSON.parse(j.out)).toMatchObject({ ok: true, command: 'control queue create', data: { name: 'invoices', createdAt: '2026-12-03T09:00:00.000Z', feeds: 'browser', limit: 4 } });
    for (const args of [['queue', 'create'], ['queue', 'create', 'in voices', '--feeds', 'browser'], ['queue', 'create', 'x'.repeat(64), '--feeds', 'browser'], ['queue', 'create', 'a', 'b', '--feeds', 'browser'], ['queue', 'list'],
      ['queue', 'create', 'invoices'], ['queue', 'create', 'invoices', '--feeds', 'Browser'], ['queue', 'create', 'invoices', '--feeds', 'pool:'], ['queue', 'create', 'invoices', '--feeds', 'pool:fi nance'],
      ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '0'], ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '10001'], ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '2.5']]) {
      expect((await control(...args, ...auth())).code, args.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(2);
    const said = async (...args: string[]) => JSON.parse((await control(...args, '--json', ...auth())).out).error;
    expect((await said('queue', 'create', 'invoices')).message).toContain('queue create needs --feeds: browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control).');
    expect((await said('queue', 'create', 'invoices', '--feeds', 'windows')).message).toContain('what a queue feeds is browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control).');
    expect((await said('queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '0')).message).toContain('--limit must be a whole number from 1 to 10000: the most runs at once.');
    expect(seen).toHaveLength(2);

    // The service's refusals, in its own sentence (limit_needed with this command's flag).
    answer = () => ({ status: 409, body: { error: 'name_taken', message: 'That name is taken.' } });
    const taken = await control('queue', 'create', 'invoices', '--feeds', 'browser', '--json', ...auth());
    expect(taken.code).toBe(EXIT.problems);
    expect(JSON.parse(taken.out).error).toMatchObject({ code: 'NAME_TAKEN' });
    for (const [status, error, message, code, expected] of [
      [400, 'limit_needed', 'Nothing feeds pool:hr yet, so limit must come with it: the most runs at once, a whole number from 1 to 10000.', 'LIMIT_NEEDED', 'Nothing feeds pool:hr yet, so --limit <n> must come with it: the most runs at once, a whole number from 1 to 10000.'],
      [409, 'limit_differs', 'pool:hr takes 4 runs at once already: a new queue keeps that, and feeds set changes it.', 'LIMIT_DIFFERS', 'pool:hr takes 4 runs at once already: a new queue keeps that, and feeds set changes it.'],
      [409, 'queues_off', 'RPA Control connects Windows machines only, so it has no work queues: those are in RPA Queue.', 'QUEUES_OFF', 'RPA Control refused (queues_off). RPA Control connects Windows machines only, so it has no work queues: those are in RPA Queue.'],
    ] as const) {
      answer = () => ({ status, body: { error, message } });
      const refusedNow = await control('queue', 'create', 'payroll', '--feeds', 'pool:hr', '--json', ...auth());
      expect(refusedNow.code, error).toBe(EXIT.problems);
      expect(JSON.parse(refusedNow.out).error, error).toMatchObject({ code, message: expected, decidedBy: 'person' });
      const plain = await control('queue', 'create', 'payroll', '--feeds', 'pool:hr', ...auth());
      expect(plain.out + plain.err, error).toContain(expected);
    }
  });

  it('queue create says what a queue feeds and the limit as RPA Queue says them (images/control: targets.mjs, admin-cli.mjs, limits.mjs)', () => {
    const image = (path: string) => readFileSync(new URL(`../../../images/control/${path}`, import.meta.url), 'utf8');
    const targets = image('src/targets.mjs');
    expect(targets).toContain('export const FEEDS_FORMS = `browser (the browser service) or pool:<name> (a Windows pool, by its name in ${ROLES.control.product})`;');
    expect(targets).toContain('limitNeeded: (name, field) => `Nothing feeds ${name} yet, so ${field} must come with it: the most runs at once, a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}.`');
    expect(image('src/role.mjs')).toMatch(/control: Object\.freeze\(\{[^}]*product: 'RPA Control'/s);
    expect(image('protocol/limits.mjs')).toContain('maxRunsAtOnce: 10_000');
    const cli = image('src/admin-cli.mjs');
    expect(cli).toContain("feedsOf(flags.feeds, 'queue create needs --feeds')");
    expect(cli).toContain('throw new UsageError(`${missing}: ${FEEDS_FORMS}`)');
    expect(cli).toContain('throw new UsageError(`what a queue feeds is ${FEEDS_FORMS}`)');
    expect(cli).toContain('throw new UsageError(`--${TARGET_TEXTS.limit}`)');
    expect(targets).toContain('limit: `limit must be a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}: the most runs at once.`');
  });

  it('feeds list: what the queues feed, in columns under a header as the image\'s command line has them; only the fields shown are passed on', async () => {
    const unreachable = 'RPA Control cannot be reached or did not answer in time: nothing is handed out to this pool until it answers.';
    const feeds = [
      { feeds: 'browser', limit: 40, inProgress: 12, ready: 3, queues: ['invoices', 'orders'], setAt: '2026-12-03T09:00:00.000Z', setBy: 'admin-key', followed: false, machinesOnline: null, mayRunNow: 40 },
      { feeds: 'pool:finance', limit: 4, inProgress: 4, ready: 0, queues: [], setAt: '2026-12-03T09:00:00.000Z', setBy: 'console:ada', followed: true, machinesOnline: 3, mayRunNow: 3, state: 'answered' },
      { feeds: 'pool:night', limit: 1, inProgress: 0, ready: 7, queues: ['reports'], setAt: '2026-12-03T09:00:00.000Z', setBy: 'admin-key', followed: true, machinesOnline: null, mayRunNow: 0, state: 'unreachable', stateText: unreachable },
    ];
    let body: unknown = { feeds };
    answer = () => ({ status: 200, body });
    const r = await control('feeds', 'list', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen).toEqual([{ method: 'GET', path: '/v1/admin/feeds', authorization: `Bearer ${ADMIN_KEY}`, body: undefined }]);
    expect(r.out).toBe([
      'FEEDS         RUNS AT ONCE  IN PROGRESS  READY  QUEUES           MAY RUN NOW  MACHINES ONLINE',
      'browser       40            12           3      invoices,orders  40           -',
      'pool:finance  4             4            0      -                3            3',
      'pool:night    1             0            7      reports          0            -',
      '',
      `pool:night: ${unreachable}`,
      '',
    ].join('\n'));
    expect(r.err).toBe('');
    const json = await control('feeds', 'list', '--json', ...auth());
    expect(JSON.parse(json.out)).toEqual({ ok: true, command: 'control feeds list', data: { feeds: feeds.map(({ setAt, setBy, followed, state, ...f }) => f) } });
    for (const shown of [r.out + r.err, json.out + json.err]) for (const s of [ADMIN_KEY, 'console:ada']) expect(shown).not.toContain(s);
    body = { feeds: [] };
    expect((await control('feeds', 'list', ...auth())).out).toBe('No queue feeds anything yet: npx n8n-nodes-rpa control queue create <name> --feeds browser|pool:<name> --limit <n> makes the first.\n');
    for (const args of [['feeds', 'list', 'browser'], ['feeds'], ['feeds', 'show']]) {
      expect((await control(...args, ...auth())).code, args.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(3);
  });

  it('feeds set: the new limit on the admin API, the old and the new limit printed, and that a lower limit stops no run', async () => {
    let from = 40;
    answer = (q) => {
      const { feeds, limit } = q.body as { feeds: string; limit: number };
      return { status: 200, body: { feeds, limit, from, changed: limit !== from, setAt: '2026-12-05T09:00:00.000Z', setBy: 'admin-key' } };
    };
    const lower = await control('feeds', 'set', 'browser', '--limit', '20', ...auth());
    expect(lower.code).toBe(EXIT.ok);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/admin/feeds', authorization: `Bearer ${ADMIN_KEY}`, body: { feeds: 'browser', limit: 20 } }]);
    expect(lower.out).toBe('browser takes 20 runs at once now (it was 40). The runs in progress go on: claims hand out nothing more until fewer are in progress.\n');
    from = 4;
    const higher = await control('feeds', 'set', 'pool:finance', '--limit', '8', ...auth());
    expect(seen[1].body).toEqual({ feeds: 'pool:finance', limit: 8 });
    expect(higher.out).toBe('pool:finance takes 8 runs at once now (it was 4).\n');
    from = 8;
    expect((await control('feeds', 'set', 'pool:finance', '--limit', '8', ...auth())).out).toBe('pool:finance takes 8 runs at once already: nothing changed.\n');
    from = 40;
    const json = await control('feeds', 'set', 'browser', '--limit', '10000', '--json', ...auth());
    expect(seen[3].body).toEqual({ feeds: 'browser', limit: 10000 });
    expect(JSON.parse(json.out)).toEqual({ ok: true, command: 'control feeds set', data: { feeds: 'browser', limit: 10000, from: 40, changed: true } });
    for (const shown of [lower.out + lower.err, higher.out + higher.err, json.out + json.err]) expect(shown).not.toContain(ADMIN_KEY);
    expect(seen).toHaveLength(4);
  });

  it('feeds set refuses a bad thing fed, a missing or bad --limit and a missing admin key before anything is sent, in the image\'s words', async () => {
    answer = () => ({ status: 200, body: { feeds: 'browser', limit: 4, from: 4, changed: false } });
    const said = async (...args: string[]) => {
      const r = await control(...args, '--json', ...auth());
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.out + r.err).not.toContain(ADMIN_KEY);
      return JSON.parse(r.out).error.message as string;
    };
    expect(await said('feeds', 'set')).toBe('feeds set needs what the queues feed: browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control).');
    for (const thing of ['Browser', 'windows', 'pool:', 'pool:fi nance', `pool:${'x'.repeat(64)}`]) {
      expect(await said('feeds', 'set', thing, '--limit', '4'), thing).toBe('what a queue feeds is browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control).');
    }
    expect(await said('feeds', 'set', 'browser', 'pool:hr', '--limit', '4')).toBe('The feeds commands are: control feeds list, control feeds set <browser|pool:name> --limit <n>.');
    expect(await said('feeds', 'set', 'browser')).toBe('feeds set needs --limit <n>: the most runs at once.');
    for (const limit of ['0', '10001', '2.5', '1e3', 'ten']) {
      expect(await said('feeds', 'set', 'browser', '--limit', limit), limit).toBe('--limit must be a whole number from 1 to 10000: the most runs at once.');
    }
    // No admin key, or both ways at once: refused before anything is read or sent.
    for (const args of [['feeds', 'list', '--admin-url', url], ['feeds', 'set', 'browser', '--limit', '4', '--admin-url', url], ['feeds', 'list', ...auth(), '--admin-key-stdin']]) {
      const r = await control(...args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.out + r.err).toContain('Give the admin key with --admin-key-file <file> or --admin-key-stdin (one of the two).');
    }
    // An admin key on the command line is refused, and never repeated.
    const typed = await control('feeds', 'set', 'browser', '--limit', '4', '--admin-url', url, '--admin-key-file', ADMIN_KEY);
    expect(typed.code).toBe(EXIT.usage);
    expect(typed.out + typed.err).not.toContain(ADMIN_KEY);
    expect(seen).toEqual([]);
  });

  it('feeds list and feeds set: the service\'s refusals in its own sentence; the admin key is never printed', async () => {
    const queuesOff = 'RPA Control connects Windows machines only, so it has no work queues: those are in RPA Queue.';
    const notFound = 'Nothing feeds pool:hr yet: it gets its limit when the first queue that feeds it is made.';
    for (const [args, status, error, message, code, expected] of [
      [['feeds', 'set', 'pool:hr', '--limit', '4'], 404, 'not_found', notFound, 'NOT_FOUND', notFound],
      [['feeds', 'set', 'browser', '--limit', '4'], 409, 'queues_off', queuesOff, 'QUEUES_OFF', `RPA Control refused (queues_off). ${queuesOff}`],
      [['feeds', 'list'], 409, 'queues_off', queuesOff, 'QUEUES_OFF', `RPA Control refused (queues_off). ${queuesOff}`],
      [['feeds', 'list'], 401, 'unauthorized', 'The admin API needs a valid admin key.', 'UNAUTHORIZED', 'RPA Control refused (unauthorized). The admin API needs a valid admin key.'],
      [['feeds', 'set', 'browser', '--limit', '4'], 503, 'not_leader', 'No replica leads just now.', 'NOT_LEADER', 'RPA Control refused (not_leader). No replica leads just now.'],
    ] as const) {
      answer = () => ({ status, body: { error, message } });
      const j = await control(...args, '--json', ...auth());
      expect(j.code, error).toBe(EXIT.problems);
      expect(JSON.parse(j.out).error, error).toMatchObject({ code, message: expected, decidedBy: 'person' });
      const plain = await control(...args, ...auth());
      expect(plain.code, error).toBe(EXIT.problems);
      expect(plain.out + plain.err, error).toContain(expected);
      for (const shown of [j.out + j.err, plain.out + plain.err]) expect(shown).not.toContain(ADMIN_KEY);
    }
    // An answer that is not what the admin API gives for feeds set is not printed as a change.
    answer = () => ({ status: 200, body: { feeds: 'browser', limit: '4' } });
    expect((await control('feeds', 'set', 'browser', '--limit', '4', ...auth())).code).toBe(EXIT.problems);
    answer = () => ({ status: 200, body: { pools: [] } });
    expect((await control('feeds', 'list', ...auth())).code).toBe(EXIT.problems);
  });

  it('feeds list and feeds set print what the image\'s command line prints (images/control: admin-cli.mjs, targets.mjs)', () => {
    const image = (path: string) => readFileSync(new URL(`../../../images/control/${path}`, import.meta.url), 'utf8');
    const cli = image('src/admin-cli.mjs');
    expect(cli).toContain("feedsOf(rest[1], 'feeds set needs what the queues feed')");
    expect(cli).toContain("throw new UsageError('feeds set needs --limit <n>: the most runs at once')");
    expect(cli).toContain("return ['POST', '/v1/admin/feeds', { feeds, limit: limitOf(flags.limit) }];");
    expect(cli).toContain("'No queue feeds anything yet: queue create <name> --feeds browser|pool:<name> --limit <n> makes the first.'");
    expect(cli).toContain("const table = [['FEEDS', 'RUNS AT ONCE', 'IN PROGRESS', 'READY', 'QUEUES', 'MAY RUN NOW', 'MACHINES ONLINE'],");
    expect(cli).toContain("...feeds.map((f) => [f.feeds, f.limit, f.inProgress, f.ready, f.queues.join(',') || '-', f.mayRunNow ?? '-', f.machinesOnline ?? '-'])]");
    expect(cli).toContain("const states = feeds.filter((f) => typeof f.stateText === 'string').map((f) => `${f.feeds}: ${f.stateText}`);");
    // The sentence the fake answer above carries is one RPA Queue says (pool-read.mjs STATE_TEXTS, with the services' names filled in).
    expect(image('src/pool-read.mjs')).toContain('unreachable: `${CONTROL} cannot be reached or did not answer in time: nothing is handed out to this pool until it answers.`');
    expect(cli).toContain('if (!json.changed) return `${json.feeds} takes ${json.limit} runs at once already: nothing changed.`;');
    expect(cli).toContain("const lower = json.limit < json.from ? ' The runs in progress go on: claims hand out nothing more until fewer are in progress.' : '';");
    expect(cli).toContain('return `${json.feeds} takes ${json.limit} runs at once now (it was ${json.from}).${lower}`;');
    expect(cli).toContain("const FEEDS_REFUSALS = new Set(['limit_differs', 'not_found']);");
    expect(image('src/targets.mjs')).toContain('notFound: (name) => `Nothing feeds ${name} yet: it gets its limit when the first queue that feeds it is made.`');
  });

  it('item resolve: an item in review becomes new, done or failed on the admin API, and the error text of the answer is never shown', async () => {
    answer = (q) => ({ status: 200, body: { id: '42', reference: 'INV-1', status: (q.body as { to: string }).to, attempts: 2, error: 'secret page text', queue: 'invoices', createdAt: 'x', updatedAt: 'x' } });
    const r = await control('item', 'resolve', '42', '--to', 'failed', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/admin/items/42/resolve', authorization: `Bearer ${ADMIN_KEY}`, body: { to: 'failed' } }]);
    expect(r.out).toContain('Item 42 (reference INV-1) of queue invoices is decided: it is failed and is not run again.');
    expect((await control('item', 'resolve', '42', '--to', 'new', ...auth())).out).toContain('it is claimed again, as its next attempt.');
    const j = await control('item', 'resolve', '42', '--to', 'done', '--json', ...auth());
    expect(JSON.parse(j.out)).toEqual({ ok: true, command: 'control item resolve', data: { id: '42', reference: 'INV-1', queue: 'invoices', status: 'done', attempts: 2 } });
    expect(r.out + j.out).not.toContain('secret page text');
    for (const args of [['item', 'resolve', '42'], ['item', 'resolve', '42', '--to', 'review'], ['item', 'resolve', '42', '--to', 'NEW'], ['item', 'resolve', '4/2', '--to', 'done'], ['item', 'resolve', '--to', 'done'], ['item', 'list']]) {
      expect((await control(...args, ...auth())).code, args.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(3);
    answer = () => ({ status: 409, body: { error: 'invalid_state', message: 'Only an item in review can be resolved.' } });
    const notInReview = await control('item', 'resolve', '42', '--to', 'done', '--json', ...auth());
    expect(notInReview.code).toBe(EXIT.problems);
    expect(JSON.parse(notInReview.out).error).toMatchObject({ code: 'INVALID_STATE' });
  });

  it('a bare client key from RPA Control is not printed: the credential refuses one without its address', async () => {
    answer = () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools: ['finance'], queues: [], expiresAt: null, clientKey: CLIENT_KEY } });
    const r = await control('key', 'create', '--pools', 'finance', ...auth());
    expect(r.code).toBe(EXIT.problems);
    expect(r.out + r.err).not.toContain(CLIENT_KEY);
  });

  it('machines, approve, release, revoke: the admin API by the name as written', async () => {
    answer = (q) => q.method === 'GET'
      ? { status: 200, body: { machines: [{ machineId: 'm1', name: 'PC-01', pool: 'finance', status: 'active', version: '0.3.0', online: true, busy: false, lastSeen: '2026-12-01T00:00:00.000Z' }] } }
      : { status: 200, body: { machineId: 'm1', name: 'PC-01', pool: 'finance', status: 'revoked' } };
    const list = await control('machines', ...auth());
    expect(list.code).toBe(EXIT.ok);
    expect(list.out).toMatch(/PC-01\s+finance\s+active\s+online\s+2026-12-01T00:00:00.000Z/);
    for (const action of ['approve', 'release', 'revoke']) expect((await control(action, 'PC-01', ...auth())).code).toBe(EXIT.ok);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /v1/admin/machines', 'POST /v1/admin/machines/PC-01/approve', 'POST /v1/admin/machines/PC-01/release', 'POST /v1/admin/machines/PC-01/revoke',
    ]);
    expect((await control('revoke', '../tokens', ...auth())).code).toBe(EXIT.usage);
    expect(seen).toHaveLength(4);
  });

  it('pools: the admin API\'s pool list in columns under a header, the runs waiting for one machine, the longest wait in seconds; only the fields shown are passed on', async () => {
    const pools = [
      { pool: 'finance', active: 4, online: 3, free: 0, runsWaiting: 5, runsWaitingForMachine: 2, longestWaitMs: 125_400, extra: 'not passed on' },
      { pool: 'hr', active: 2, online: 2, free: 2, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null },
    ];
    let body: unknown = { pools };
    answer = () => ({ status: 200, body });
    const r = await control('pools', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/admin/pools']);
    expect(r.out).toBe([
      'POOL     ACTIVE  ONLINE  FREE  WAITING                LONGEST WAIT',
      'finance  4       3       0     5 (2 for one machine)  125 s',
      'hr       2       2       2     0                      none',
      '',
    ].join('\n'));
    const json = await control('pools', '--json', ...auth());
    expect(JSON.parse(json.out)).toEqual({ ok: true, command: 'control pools', data: { pools: pools.map(({ extra, ...p }) => p) } });
    body = { pools: [] };
    expect((await control('pools', ...auth())).out).toBe('No pool yet: a pool exists once a machine has enrolled in it.\n');
    expect((await control('pools', 'finance', ...auth())).code).toBe(EXIT.usage);
    expect(seen).toHaveLength(3);
    answer = () => ({ status: 401, body: { error: 'unauthorized', message: 'no' } });
    expect((await control('pools', ...auth())).code).toBe(EXIT.problems);
  });

  it('names follow RPA Control\'s rule, the protocol\'s name format: what the service accepts is sent, what it refuses is not', async () => {
    const { pattern, accept, refuse } = (JSON.parse(readFileSync(new URL('../../../images/control/protocol/fixtures/constants.json', import.meta.url), 'utf8')) as {
      formats: { name: { pattern: string; accept: string[]; refuse: string[] } };
    }).formats.name;
    // Only what is sent counts here: the stand-in refuses every request.
    answer = () => ({ status: 404, body: { error: 'not_found', message: 'No such machine.' } });
    // The samples, and the two that the image's command line let through before (64 characters, a leading dash).
    for (const name of [...accept, ...refuse, 'a'.repeat(64), '-x']) {
      const ok = new RegExp(pattern).test(name);
      // A comma-separated list takes its names with the spaces around them trimmed, on both command lines.
      const listed = new RegExp(pattern).test(name.trim());
      const cases: [string[], boolean][] = [[['approve', name], ok], [['token', '--pool', name], ok], [['key', 'create', '--pools', name], listed]];
      for (const [argv, expected] of cases) {
        seen = [];
        const r = await control(...argv, ...auth());
        expect(seen, `${argv.slice(0, 2).join(' ')} ${JSON.stringify(name)}`).toHaveLength(expected ? 1 : 0);
        if (!expected) expect(r.code).toBe(EXIT.usage);
        if (!expected && argv[0] === 'approve' && !name.startsWith('-')) expect(r.err + r.out).toContain('1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit');
      }
    }
  });

  it('audit: shows where events go (the host only), the backlog, the abandoned ones and the last delivery error', async () => {
    answer = () => ({
      status: 200,
      body: {
        endpoint: 'siem.example.com', backlog: 12, oldestUndeliveredAt: '2026-12-01T00:00:00.000Z', oldestUndeliveredSeconds: 340,
        abandoned: 1, lastDeliveredAt: '2026-12-01T00:05:00.000Z', lastError: 'HTTP 503', lastErrorAt: '2026-12-01T00:06:00.000Z', extra: CLIENT_HASH,
      },
    });
    const r = await control('audit', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/admin/audit']);
    expect(r.out).toContain('Audit events are delivered to siem.example.com.');
    expect(r.out).toContain('Backlog: 12 events not yet delivered, the oldest from 2026-12-01T00:00:00.000Z (340 s ago).');
    expect(r.out).toContain('Abandoned: 1 event');
    expect(r.out).toContain('Last delivery error: HTTP 503 at 2026-12-01T00:06:00.000Z.');
    const json = await control('audit', '--json', ...auth());
    expect(JSON.parse(json.out).data).toEqual({
      endpoint: 'siem.example.com', backlog: 12, oldestUndeliveredAt: '2026-12-01T00:00:00.000Z', oldestUndeliveredSeconds: 340,
      abandoned: 1, lastDeliveredAt: '2026-12-01T00:05:00.000Z', lastError: 'HTTP 503', lastErrorAt: '2026-12-01T00:06:00.000Z',
    });
    expect(json.out).not.toContain(CLIENT_HASH);
    answer = () => ({ status: 200, body: { endpoint: null, backlog: 0, oldestUndeliveredAt: null, oldestUndeliveredSeconds: null, abandoned: 0, lastDeliveredAt: null, lastError: null, lastErrorAt: null } });
    const none = await control('audit', ...auth());
    expect(none.out).toContain('No audit address is set (RPA_CONTROL_AUDIT_URL)');
    expect(none.out).toContain('Backlog: none.');
    expect((await control('audit', 'extra', ...auth())).code).toBe(EXIT.usage);
  });

  it('key list and key revoke: the admin API by key id; a key or hash is never printed', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    answer = (q) => q.method === 'GET'
      ? { status: 200, body: { clientKeys: [
        { id, name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, revokedAt: null, createdBy: 'admin-key', hash: CLIENT_HASH },
        { id: '22222222-2222-4222-8222-222222222222', name: 'old', pools: [], queues: ['q'], createdAt: '2026-11-01T00:00:00.000Z', expiresAt: null, revokedAt: '2026-12-02T00:00:00.000Z', createdBy: 'admin-key' },
      ] } }
      : { status: 200, body: { id, name: 'n8n-prod', revokedAt: '2026-12-02T00:00:00.000Z' } };
    const list = await control('key', 'list', ...auth());
    expect(list.code).toBe(EXIT.ok);
    expect(list.out).toMatch(/11111111-1111-4111-8111-111111111111\s+n8n-prod\s+pools finance\s+queues -\s+active/);
    expect(list.out).toMatch(/revoked 2026-12-02T00:00:00.000Z/);
    const json = await control('key', 'list', '--json', ...auth());
    expect(JSON.parse(json.out).data.clientKeys).toHaveLength(2);
    const revoked = await control('key', 'revoke', id.toUpperCase(), ...auth());
    expect(revoked.code).toBe(EXIT.ok);
    expect(revoked.out).toMatch(/is revoked since 2026-12-02T00:00:00.000Z/);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/admin/client-keys', 'GET /v1/admin/client-keys', `POST /v1/admin/client-keys/${id}/revoke`]);
    for (const shown of [list.out + list.err, json.out + json.err, revoked.out + revoked.err]) {
      for (const s of [ADMIN_KEY, CLIENT_KEY, CLIENT_HASH]) expect(shown).not.toContain(s);
    }
  });

  it('key revoke refuses a missing, malformed or extra id, and a client key as id, before anything is sent', async () => {
    for (const args of [['key', 'revoke'], ['key', 'revoke', 'n8n-prod'], ['key', 'revoke', '../tokens'], ['key', 'revoke', CLIENT_KEY], ['key', 'revoke', '11111111-1111-4111-8111-111111111111', 'x'], ['key', 'list', 'x']]) {
      const r = await control(...args, ...auth());
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.out + r.err).not.toContain(CLIENT_KEY);
    }
    expect(seen).toEqual([]);
    answer = () => ({ status: 404, body: { error: 'not_found', message: 'There is no such item.' } });
    expect((await control('key', 'revoke', '11111111-1111-4111-8111-111111111111', ...auth())).code).toBe(EXIT.problems);
  });

  it('token list and token revoke: the admin API by token id; a token or hash is never printed', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    answer = (q) => q.method === 'GET'
      ? { status: 200, body: { tokens: [
        { id, pool: 'finance', usesLeft: 1, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z', ended: false, createdBy: 'admin-key', hash: CLIENT_HASH },
        { id: '44444444-4444-4444-8444-444444444444', pool: 'hr', usesLeft: 0, createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-02T00:00:00.000Z', ended: true, createdBy: 'admin-key' },
      ] } }
      : { status: 200, body: { id, pool: 'finance', ended: true } };
    const list = await control('token', 'list', ...auth());
    expect(list.code).toBe(EXIT.ok);
    expect(list.out).toMatch(/33333333-3333-4333-8333-333333333333\s+finance\s+1 use left\s+expires 2026-12-02T00:00:00.000Z\s+active/);
    expect(list.out).toMatch(/hr\s+0 uses left .* ended/);
    const json = await control('token', 'list', '--json', ...auth());
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, command: 'control token list' });
    const ended = await control('token', 'revoke', id.toUpperCase(), ...auth());
    expect(ended.code).toBe(EXIT.ok);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/admin/tokens', 'GET /v1/admin/tokens', `POST /v1/admin/tokens/${id}/revoke`]);
    for (const shown of [list.out + list.err, json.out + json.err, ended.out + ended.err]) {
      for (const s of [ADMIN_KEY, TOKEN, CLIENT_HASH]) expect(shown).not.toContain(s);
    }
    for (const args of [['token', 'revoke'], ['token', 'revoke', 'finance'], ['token', 'revoke', id, 'x'], ['token', 'list', 'x']]) {
      expect((await control(...args, ...auth())).code, args.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(3);
  });

  it('token list ends with the ended tokens it leaves out, as the image\'s command line says it', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const token = { id, pool: 'erp', usesLeft: 1, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z', ended: false };
    const row = `${id}  erp  1 use left  expires 2026-12-02T00:00:00.000Z  active`;
    let body: unknown = { tokens: [token], endedNotShown: 17 };
    answer = () => ({ status: 200, body });
    const many = await control('token', 'list', ...auth());
    expect(many.code).toBe(EXIT.ok);
    expect(many.out).toBe(`${row}\n17 older tokens are not shown: all have ended (used up, ended or expired), so none can enroll a machine.\n`);
    const json = await control('token', 'list', '--json', ...auth());
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, command: 'control token list', data: { endedNotShown: 17 } });
    body = { tokens: [], endedNotShown: 1 };
    expect((await control('token', 'list', ...auth())).out).toBe('1 older token is not shown: it has ended (used up, ended or expired), so it cannot enroll a machine.\n');
    // None left out, or an RPA Control that does not say: the list alone.
    for (const answered of [{ tokens: [token], endedNotShown: 0 }, { tokens: [token] }]) {
      body = answered;
      expect((await control('token', 'list', ...auth())).out).toBe(`${row}\n`);
    }
    body = { tokens: [] };
    expect((await control('token', 'list', ...auth())).out).toBe('No enrollment token has been made yet.\n');
  });

  it('machines ends with whether a new machine waits for approval, as RPA Control has RPA_CONTROL_APPROVE_NEW_MACHINES', async () => {
    const machines = [{ machineId: 'm', name: 'PC-01', pool: 'finance', status: 'pending', version: null, online: false, busy: false, lastSeen: null }];
    let body: unknown = { machines, approveNewMachines: true };
    answer = () => ({ status: 200, body });
    const on = await control('machines', ...auth());
    expect(on.code).toBe(EXIT.ok);
    expect(on.out).toBe('PC-01  finance  pending  offline  never seen\nNew machines wait as pending until an admin approves them (RPA_CONTROL_APPROVE_NEW_MACHINES is 1).\n');
    const json = await control('machines', '--json', ...auth());
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, command: 'control machines', data: { approveNewMachines: true } });
    body = { machines: [], approveNewMachines: false };
    expect((await control('machines', ...auth())).out).toBe('No machine has enrolled yet.\nNew machines are active at once, with no approval (RPA_CONTROL_APPROVE_NEW_MACHINES is 0 or not set).\n');
    body = { machines: [] };
    expect((await control('machines', ...auth())).out).toBe('No machine has enrolled yet.\nWhether new machines wait for approval is not known: this RPA Control does not say.\n');
  });

  it('key create takes --queues alone and a date or a time without milliseconds; a usage mistake is exit 1, a refusal exit 2', async () => {
    answer = () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools: [], queues: ['invoices'], expiresAt: null, clientKey: `${CLIENT_KEY}@rpa.example.com` } });
    for (const given of ['2027-06-30', '2027-06-30T00:00:00Z']) {
      const made = await control('key', 'create', '--queues', 'invoices', '--expires', given, ...auth());
      expect(made.code).toBe(EXIT.ok);
      expect(seen.at(-1)?.body).toEqual({ name: 'n8n', pools: [], queues: ['invoices'], expiresAt: '2027-06-30T00:00:00.000Z' });
      // A key with queues and no pool comes from RPA Queue (RPA Control makes none): it belongs in the RPA Queue credential.
      expect(made.out).toContain('It is shown this once (RPA Queue keeps only its hash). Paste it as the Client Key of the RPA Queue credential in n8n, or save it as the file --queue-key-file names for npx n8n-nodes-rpa setup --queue:');
      expect(made.out).not.toContain('RPA Control');
    }
    expect((await control('key', 'create', '--pools', 'finance', '--expires', 'tomorrow', ...auth())).code).toBe(EXIT.usage);
    answer = () => ({ status: 401, body: { error: 'unauthorized', message: 'no' } });
    expect((await control('machines', ...auth())).code).toBe(EXIT.problems);
  });

  it('key rotate: makes the second value, prints it once with the command that ends the old one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const oldValue = '55555555-5555-4555-8555-555555555555';
    const bound = `${CLIENT_KEY}@rpa.example.com`;
    answer = (q) => ({ status: 201, body: {
      id, name: 'n8n-prod', pools: ['finance'], queues: [], clientKey: bound, hash: CLIENT_HASH,
      value: { id: '66666666-6666-4666-8666-666666666666', createdAt: '2026-12-03T00:00:00.000Z', expiresAt: (q.body as any)?.expiresAt ?? null, expired: false },
      oldValue: { id: oldValue, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, expired: false },
    } });
    const r = await control('key', 'rotate', id.toUpperCase(), '--expires', '2027-06-30', ...auth());
    expect(r.code).toBe(EXIT.ok);
    expect(seen[0]).toMatchObject({ method: 'POST', path: `/v1/admin/client-keys/${id}/rotate`, body: { expiresAt: '2027-06-30T00:00:00.000Z' } });
    expect(count(r.out, CLIENT_KEY)).toBe(1);
    expect(r.out).toContain('valid until 2027-06-30T00:00:00.000Z');
    expect(r.out).toContain(`npx n8n-nodes-rpa control key revoke ${id} --value ${oldValue}`);
    const json = await control('key', 'rotate', id, '--json', ...auth());
    expect(seen[1].body).toEqual({});
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, command: 'control key rotate', data: { id, oldValue: { id: oldValue }, clientKey: bound } });
    for (const shown of [r.out + r.err, json.out + json.err]) for (const s of [ADMIN_KEY, CLIENT_HASH]) expect(shown).not.toContain(s);
    for (const args of [['key', 'rotate'], ['key', 'rotate', 'n8n-prod'], ['key', 'rotate', id, 'x'], ['key', 'rotate', id, '--expires', 'tomorrow']]) {
      expect((await control(...args, ...auth())).code, args.join(' ')).toBe(EXIT.usage);
    }
    expect(seen).toHaveLength(2);
    answer = () => ({ status: 409, body: { error: 'two_values', message: 'The client key has two values already.' } });
    const two = await control('key', 'rotate', id, ...auth());
    expect(two.code).toBe(EXIT.problems);
    expect(two.out + two.err).toMatch(/two_values/);
  });

  it('key revoke --value ends one value; key list shows the old and the new value with their open connections', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const oldValue = '55555555-5555-4555-8555-555555555555';
    const newValue = '66666666-6666-4666-8666-666666666666';
    answer = (q) => q.method === 'GET'
      ? { status: 200, body: { clientKeys: [{ id, name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, revokedAt: null, createdBy: 'admin-key', values: [
        { id: oldValue, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, expired: false, connections: 2, hash: CLIENT_HASH },
        { id: newValue, createdAt: '2026-12-03T00:00:00.000Z', expiresAt: '2027-06-30T00:00:00.000Z', expired: false, connections: 1 },
      ] }] } }
      : { status: 200, body: { id, name: 'n8n-prod', value: { id: oldValue, revokedAt: '2026-12-03T01:00:00.000Z' } } };
    const list = await control('key', 'list', ...auth());
    expect(list.code).toBe(EXIT.ok);
    expect(list.out).toContain(`  old value ${oldValue}  made 2026-12-01T00:00:00.000Z  no expiry  2 open connections`);
    expect(list.out).toContain(`  new value ${newValue}  made 2026-12-03T00:00:00.000Z  expires 2027-06-30T00:00:00.000Z  1 open connection`);
    const json = await control('key', 'list', '--json', ...auth());
    expect(JSON.parse(json.out).data.clientKeys[0].values.map((v: any) => v.id)).toEqual([oldValue, newValue]);
    expect(json.out).not.toContain(CLIENT_HASH);
    const ended = await control('key', 'revoke', id, '--value', oldValue.toUpperCase(), ...auth());
    expect(ended.code).toBe(EXIT.ok);
    expect(ended.out).toContain(`Value ${oldValue} of client key n8n-prod (${id}) is revoked since 2026-12-03T01:00:00.000Z`);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/admin/client-keys', 'GET /v1/admin/client-keys', `POST /v1/admin/client-keys/${id}/values/${oldValue}/revoke`]);
    for (const args of [['key', 'revoke', id, '--value', 'old'], ['key', 'revoke', '--value', oldValue], ['key', 'revoke', id, '--value', CLIENT_KEY]]) {
      const r = await control(...args, ...auth());
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.out + r.err).not.toContain(CLIENT_KEY);
    }
    expect(seen).toHaveLength(3);
  });

  it('key list marks a key whose every value is past its expiry as expired', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    answer = () => ({ status: 200, body: { clientKeys: [{ id, name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T00:00:00.000Z', revokedAt: null, createdBy: 'admin-key', values: [
      { id: '55555555-5555-4555-8555-555555555555', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T00:00:00.000Z', expired: true, connections: 0 },
    ] }] } });
    const list = await control('key', 'list', ...auth());
    expect(list.code).toBe(EXIT.ok);
    expect(list.out).toMatch(new RegExp(`^${id}\\s+n8n-prod\\s+pools finance\\s+queues -\\s+expired 2026-11-30T00:00:00.000Z$`, 'm'));
  });

  it('an admin key file with two keys (the key being changed): the first is sent, the second only when the first is refused', async () => {
    const next = secret('rpa_ak_');
    const both = join(dir, 'admin-keys');
    writeFileSync(both, `${ADMIN_KEY}\r\n${next}\n`, { mode: 0o600 });
    let accepted = [`Bearer ${ADMIN_KEY}`];
    answer = (q) => (accepted.includes(q.authorization ?? '') ? { status: 200, body: { machines: [] } } : { status: 401, body: { error: 'unauthorized', message: 'no' } });
    expect((await control('machines', '--admin-url', url, '--admin-key-file', both)).code).toBe(EXIT.ok);
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${ADMIN_KEY}`]);
    accepted = [`Bearer ${next}`];
    const r = await control('machines', '--admin-url', url, '--admin-key-file', both);
    expect(r.code).toBe(EXIT.ok);
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${ADMIN_KEY}`, `Bearer ${ADMIN_KEY}`, `Bearer ${next}`]);
    for (const s of [ADMIN_KEY, next]) expect(r.out + r.err).not.toContain(s);
    const three = join(dir, 'admin-keys-3');
    writeFileSync(three, `${ADMIN_KEY}\n${next}\n${secret('rpa_ak_')}\n`, { mode: 0o600 });
    expect((await control('machines', '--admin-url', url, '--admin-key-file', three)).code).toBe(EXIT.problems);
    expect(seen).toHaveLength(3);
  });

  it('sends the admin key over https, or http to this computer only; follows no redirect', async () => {
    const r = await control('machines', '--admin-url', 'http://rpa.example.com:8081', '--admin-key-file', KEY_FILE);
    expect(r.code).toBe(EXIT.usage);
    answer = () => ({ status: 302, body: {} });
    expect((await control('machines', ...auth())).code).toBe(EXIT.problems);
    expect(seen).toHaveLength(1);
  });

  it('over https, --ca-file is the only trust and --tls-name the name checked: through a port forward to 127.0.0.1 it works', async () => {
    const own = testCertificate('rpa.example.com');
    const other = testCertificate('rpa.example.com');
    const tls = createHttpsServer({ cert: own.cert, key: own.key }, standIn);
    await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
    try {
      const https = `https://127.0.0.1:${(tls.address() as AddressInfo).port}`;
      answer = () => ({ status: 200, body: { machines: [] } });
      const ok = await control('machines', '--admin-url', https, '--ca-file', own.certFile, '--tls-name', 'rpa.example.com', '--admin-key-file', KEY_FILE);
      expect(ok.code).toBe(EXIT.ok);
      expect(seen).toEqual([{ method: 'GET', path: '/v1/admin/machines', authorization: `Bearer ${ADMIN_KEY}`, body: undefined }]);

      // The name defaults to the URL's host: the certificate names no IP address, so the handshake fails and nothing is sent.
      // So it does with no --ca-file (the system's CAs do not hold this certificate) and with another certificate.
      for (const [args, code] of [
        [['--ca-file', own.certFile], 'ERR_TLS_CERT_ALTNAME_INVALID'],
        [['--tls-name', 'rpa.example.com'], 'DEPTH_ZERO_SELF_SIGNED_CERT'],
        [['--ca-file', other.certFile, '--tls-name', 'rpa.example.com'], undefined],
        [['--ca-file', own.certFile, '--tls-name', 'other.example.com'], 'ERR_TLS_CERT_ALTNAME_INVALID'],
      ] as const) {
        const r = await control('machines', '--admin-url', https, ...args, '--admin-key-file', KEY_FILE, '--json');
        expect(r.code, args.join(' ')).toBe(EXIT.problems);
        const error = JSON.parse(r.out).error;
        expect(error.code).toBe('UNREACHABLE');
        expect(error.message).toMatch(/\(no connection, [A-Z][A-Z0-9_]+\)\.$/);
        if (code) expect(error.message).toContain(code);
        expect(error.fix).toContain('--ca-file');
        for (const s of [ADMIN_KEY, 'BEGIN', own.cert.split('\n')[1]]) expect(r.out + r.err).not.toContain(s);
      }
      expect(seen).toHaveLength(1);

      // No redirect is followed over https either.
      answer = () => ({ status: 302, body: {} });
      expect((await control('machines', '--admin-url', https, '--ca-file', own.certFile, '--tls-name', 'rpa.example.com', '--admin-key-file', KEY_FILE)).code).toBe(EXIT.problems);
      expect(seen).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => tls.close(() => resolve()));
    }
  });

  it('--ca-file and --tls-name: https only, a host name, a file of certificates; each refused before anything is sent', async () => {
    const own = testCertificate('rpa.example.com');
    const withKey = join(dir, 'with-key.pem');
    writeFileSync(withKey, `${own.cert}${own.key}`, { mode: 0o600 });
    const notPem = join(dir, 'not-pem.txt');
    writeFileSync(notPem, 'not a certificate');
    const https = 'https://127.0.0.1:1';
    for (const [args, exit, code] of [
      [['--admin-url', url, '--ca-file', own.certFile], EXIT.usage, 'USAGE'],
      [['--admin-url', url, '--tls-name', 'rpa.example.com'], EXIT.usage, 'USAGE'],
      [['--admin-url', https, '--tls-name', '*.example.com'], EXIT.usage, 'USAGE'],
      [['--admin-url', https, '--tls-name', 'rpa example'], EXIT.usage, 'USAGE'],
      [['--admin-url', https, '--ca-file', join(dir, 'missing.pem')], EXIT.problems, 'CA_FILE_NOT_READ'],
      [['--admin-url', https, '--ca-file', dir], EXIT.problems, 'CA_FILE_NOT_READ'],
      [['--admin-url', https, '--ca-file', withKey], EXIT.problems, 'CA_FILE_INVALID'],
      [['--admin-url', https, '--ca-file', notPem], EXIT.problems, 'CA_FILE_INVALID'],
    ] as const) {
      const r = await control('machines', ...args, '--admin-key-file', KEY_FILE, '--json');
      expect(r.code, args.join(' ')).toBe(exit);
      if (code !== 'USAGE') expect(JSON.parse(r.out).error.code, args.join(' ')).toBe(code);
      for (const s of [ADMIN_KEY, own.key.split('\n')[1], own.cert.split('\n')[1]]) expect(r.out + r.err).not.toContain(s);
    }
    expect(seen).toEqual([]);
  });

  it('a refusal of RPA Control names its code; a file that is not an admin key is refused before anything is sent', async () => {
    answer = () => ({ status: 401, body: { error: 'unauthorized', message: 'The admin API needs a valid admin key.' } });
    const r = await control('machines', ...auth());
    expect(r.code).toBe(EXIT.problems);
    expect(r.err).toMatch(/unauthorized/);
    const wrong = join(dir, 'wrong-key');
    writeFileSync(wrong, CLIENT_KEY);
    const w = await control('machines', '--admin-url', url, '--admin-key-file', wrong);
    expect(w.code).toBe(EXIT.problems);
    expect(w.out + w.err).not.toContain(CLIENT_KEY);
    expect(seen).toHaveLength(1);
  });

  it('help, --help and -h print the usage and exit 0, with or without an admin key; nothing is sent', async () => {
    const asked = await control('--help');
    expect(asked.code).toBe(EXIT.ok);
    expect(asked.out).toContain('control machines');
    expect(asked.out).toContain('  control feeds list     lists what the queues in RPA Queue feed');
    expect(asked.out).toContain('  control feeds set <browser|pool:name> --limit <n>\n');
    expect(asked.out).toContain('A lower limit stops no\n                         run: claims hand out nothing more until fewer are in progress.');
    for (const args of [['help'], ['-h'], ['help', ...auth()]]) {
      const r = await control(...args);
      expect(r.code).toBe(EXIT.ok);
      expect(r.out).toBe(asked.out);
      expect(r.err).toBe('');
    }
    expect(seen).toEqual([]);
  });
});
