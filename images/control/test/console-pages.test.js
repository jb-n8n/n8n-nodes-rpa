// RPA Control's console pages: Machines, Enrollment tokens, Client keys and Sessions (RPA Queue's Queues page is
// console-queues.test.js). Without a database: escaping of hostile
// names, quotes and control characters; the words for states; the list query and the pager; what each role sees; the
// confirm pages' words. With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set; CI's
// control-db job sets it): each action by role (allowed, refused with 403, refused without the CSRF token), the same
// audit events as the admin API with the console user as the actor; a token and a key shown once and nowhere else, and
// a form sent twice making nothing; pagination and search past 100 rows; ending a person's sessions; and a page and an
// action through the replica that does not lead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createAudit } from '../src/audit.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createLeader } from '../src/leader.mjs';
import { createPools } from '../src/pools.mjs';
import { createRegistry } from '../src/registry.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { consoleRoutes, CONSOLE_HEADERS } from '../src/console/console.mjs';
import { csrfToken } from '../src/console/csrf.mjs';
import { htmlText, STYLESHEET } from '../src/console/html.mjs';
import { keyConsequences, keyShown, keysBody, rotateForm, valueConsequences } from '../src/console/pages/keys.mjs';
import { machineConsequences, machinesBody, machineState, poolsBody, waited } from '../src/console/pages/machines.mjs';
import { sessionsBody, sessionsConsequences } from '../src/console/pages/sessions.mjs';
import { tokensBody } from '../src/console/pages/tokens.mjs';
import { listQuery, PAGE_SIZE, pager } from '../src/console/pages/ui.mjs';
import { CONSOLE_RIGHTS, createSession, SESSION_COOKIE } from '../src/console/session.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const CONSOLE_URL = 'https://rpa-admin.example.com';
// Markup, quotes, a control character, a right-to-left mark and a right-to-left override (escapes: this file holds no
// such character itself).
const HOSTILE = '<img src=x onerror=alert(1)>"\'&\u{7}\u{200f}\u{202e}';
const FFFD = '\u{fffd}';

function config() {
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
    '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only',
  };
  return loadConfig(
    {
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
      RPA_CONTROL_OIDC_ISSUER: 'https://idp.example.com/realm',
      RPA_CONTROL_OIDC_CLIENT_ID: 'rpa-console',
      RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
      RPA_CONTROL_CONSOLE_URL: CONSOLE_URL,
    },
    { readFile: (path) => files[path] },
  );
}

const viewer = { name: 'Vera', role: 'viewer', csrf: 'c'.repeat(43) };
const operator = { name: 'Otto', role: 'operator', csrf: 'c'.repeat(43) };
const admin = { name: 'Ada', role: 'admin', csrf: 'c'.repeat(43) };
const firstPage = { prefix: '', state: undefined, page: 1, offset: 0 };
const OLD_VALUE = '00000000-0000-0000-0000-0000000000a1';
const NEW_VALUE = '00000000-0000-0000-0000-0000000000a2';
/** A client key as client-keys.mjs lists it; with two values unless `values` says otherwise. */
const twoValueKey = (fields = {}) => ({
  id: '00000000-0000-0000-0000-000000000002', name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-12-03T09:00:00.000Z',
  createdBy: 'admin-key', expiresAt: null, revokedAt: null,
  values: [
    { id: OLD_VALUE, createdAt: '2026-12-03T09:00:00.000Z', expiresAt: null, expired: false },
    { id: NEW_VALUE, createdAt: '2026-12-04T09:00:00.000Z', expiresAt: '2027-01-31T00:00:00.000Z', expired: false },
  ],
  ...fields,
});

/** No raw markup of a hostile value: escaped, with the control and bidirectional characters shown as U+FFFD. */
function assertEscaped(text, where) {
  assert.ok(!text.includes('<img'), `${where}: no markup from a value`);
  assert.doesNotMatch(text, /[\u{7}\u{200f}\u{202e}]/u, `${where}: no control or bidi character`);
  assert.ok(text.includes(`&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;${FFFD.repeat(3)}`), `${where}: the value, escaped`);
  assert.doesNotMatch(text, /<script|\sstyle=/i, `${where}: no script, no inline style`);
}

// ---- Without a database

test('every page writes hostile names, versions, bots and people escaped, with no script and no inline style', () => {
  const machine = { machineId: 'm-1', name: HOSTILE, pool: HOSTILE, status: 'active', version: HOSTILE, online: true, busy: true, lastSeen: '2026-12-03T09:00:00.000Z' };
  const runs = new Map([['m-1', { bot: HOSTILE, version: 3, since: new Date('2026-12-03T09:01:00Z') }]]);
  assertEscaped(htmlText(machinesBody({ machines: [machine], total: 1, runs, query: firstPage, session: admin })), 'machines');
  assertEscaped(htmlText(poolsBody({ pools: [{ pool: HOSTILE, active: 1, online: 1, free: 0, runsWaiting: 1, runsWaitingForMachine: 0, longestWaitMs: 5000 }] })), 'pools');
  assertEscaped(htmlText(machineConsequences('revoke', machine, { connected: true, run: runs.get('m-1') })), 'machine confirm');
  assertEscaped(htmlText(machineConsequences('approve', machine, { connected: true })), 'machine approve confirm');
  const token = { id: '00000000-0000-0000-0000-000000000001', pool: HOSTILE, usesLeft: 1, createdAt: '2026-12-03T09:00:00.000Z', expiresAt: '2026-12-04T09:00:00.000Z', createdBy: HOSTILE, ended: false };
  assertEscaped(htmlText(tokensBody({ tokens: [token], total: 1, query: firstPage, session: admin })), 'tokens');
  const key = twoValueKey({ name: HOSTILE, pools: [HOSTILE], createdBy: HOSTILE });
  assertEscaped(htmlText(keysBody({ keys: [key], total: 1, query: firstPage, session: admin, connections: () => 0 })), 'keys');
  assertEscaped(htmlText(keyConsequences(key, 3)), 'key confirm');
  assertEscaped(htmlText(valueConsequences(key, key.values[0].id, 3)), 'value confirm');
  const session = { subject: HOSTILE, name: HOSTILE, role: 'admin', since: '2026-12-03T09:00:00.000Z', lastUsed: '2026-12-03T09:05:00.000Z', current: false };
  const sessions = htmlText(sessionsBody({ sessions: [session], total: 1, query: firstPage, session: admin }));
  assertEscaped(sessions, 'sessions');
  assert.ok(sessions.includes(`subject=${encodeURIComponent(HOSTILE)}`.replace(/&/g, '&amp;').replace(/'/g, '&#39;')), 'the subject goes into the link encoded');
  assertEscaped(htmlText(sessionsConsequences({ name: HOSTILE, subject: HOSTILE, count: 2, self: false })), 'sessions confirm');
});

test('the console\'s source files and this test hold only ASCII: no invisible or bidirectional character, only escapes', () => {
  const dir = new URL('../src/console/', import.meta.url);
  const files = [
    ...readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => new URL(f, dir)),
    ...readdirSync(new URL('pages/', dir)).filter((f) => f.endsWith('.mjs')).map((f) => new URL(`pages/${f}`, dir)),
    new URL(import.meta.url),
  ];
  assert.ok(files.length >= 10, 'the console files are found');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // Tab, line feed and printable ASCII only: a bidirectional character or a mark would change what a reviewer sees.
    const bad = /[^\t\n\u{20}-\u{7e}]/u.exec(text);
    assert.equal(bad, null, `${file.pathname}: U+${bad?.[0].codePointAt(0).toString(16).padStart(4, '0')} at ${bad?.index}`);
  }
});

test('states are words: online, busy, offline since, pending approval, released, revoked', () => {
  const at = '2026-12-03T09:00:00.000Z';
  assert.equal(machineState({ status: 'active', online: true, busy: false }).word, 'Online');
  assert.equal(machineState({ status: 'active', online: true, busy: true }).word, 'Online, busy');
  assert.deepEqual(machineState({ status: 'active', online: false, lastSeen: at }), { word: 'Offline', tone: 'bad', since: at });
  assert.deepEqual(machineState({ status: 'active', online: false, lastSeen: null }), { word: 'Offline, never connected', tone: 'bad' });
  assert.deepEqual(machineState({ status: 'active', online: false }), { word: 'Offline, never connected', tone: 'bad' });
  assert.equal(machineState({ status: 'pending', online: true }).word, 'Pending approval');
  assert.equal(machineState({ status: 'released' }).word, 'Released');
  assert.equal(machineState({ status: 'revoked' }).word, 'Revoked');
});

test('the Pools table: a row per pool with a header cell, the numbers as given, the waits for one machine and the longest wait in words; the first 100 by name and how many more', () => {
  const finance = { pool: 'finance', active: 4, online: 3, free: 0, runsWaiting: 5, runsWaitingForMachine: 2, longestWaitMs: 125_400 };
  const hr = { pool: 'hr', active: 2, online: 2, free: 2, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null };
  const text = htmlText(poolsBody({ pools: [finance, hr] }));
  assert.match(text, /^<h2>Pools<\/h2><div class="scroll"><table>/);
  assert.match(text, /<caption>Pools, by name: /);
  assert.match(text, /<thead><tr><th scope="col">Pool<\/th><th scope="col">Machines \(active\)<\/th><th scope="col">Online<\/th><th scope="col">Free<\/th><th scope="col">Runs waiting<\/th><th scope="col">Longest wait<\/th><\/tr><\/thead>/);
  assert.match(text, /<tr><th scope="row">finance<\/th><td>4<\/td><td>3<\/td><td>0<\/td><td>5<br><span class="muted">2 for one machine<\/span><\/td><td>2 min 5 s<\/td><\/tr>/);
  assert.match(text, /<tr><th scope="row">hr<\/th><td>2<\/td><td>2<\/td><td>2<\/td><td>0<\/td><td><span class="muted">none<\/span><\/td><\/tr>/);
  assert.doesNotMatch(text, /method="post"|<form|<a /, 'read-only');
  assert.doesNotMatch(text, /The first/, 'all shown');
  assert.deepEqual([0, 999, 59_999, 60_000, 61_000, 3_600_000, 3_660_000, 7_325_000].map(waited), ['0 s', '0 s', '59 s', '1 min', '1 min 1 s', '1 h', '1 h 1 min', '2 h 2 min']);
  // Many pools: the first 100, and a line with how many there are and where all are listed.
  const many = Array.from({ length: 130 }, (_, i) => ({ ...hr, pool: `pool-${String(i).padStart(3, '0')}` }));
  const bounded = htmlText(poolsBody({ pools: many }));
  assert.equal(bounded.match(/<tr><th scope="row">/g).length, PAGE_SIZE);
  assert.match(bounded, /pool-099<\/th>/);
  assert.doesNotMatch(bounded, /pool-100<\/th>/);
  assert.match(bounded, /<p class="muted">The first 100 of 130 pools, by name\. <code>control pools<\/code> lists them all\.<\/p>/);
  assert.equal(htmlText(poolsBody({ pools: [] })), '<h2>Pools</h2><p class="empty">No pool yet: a pool exists once a machine has enrolled in it.</p>');
});

test('the list query: a name prefix, one state of the list, a page number; anything else is a 400 with a sentence', () => {
  const q = (text, options = { states: ['online', 'offline'] }) => listQuery(new URLSearchParams(text), options);
  assert.deepEqual(q(''), { prefix: '', state: undefined, page: 1, offset: 0 });
  assert.deepEqual(q('q=PC-1&state=online&page=3'), { prefix: 'PC-1', state: 'online', page: 3, offset: 2 * PAGE_SIZE });
  for (const bad of ['q=%25', 'q=a%27b', 'state=gone', 'page=0', 'page=x', 'page=10001', 'q=a&q=b', 'q=' + 'a'.repeat(64)]) assert.ok(q(bad).problem, bad);
  assert.equal(q('q=Ada%20L%C3%B3pez', { states: ['admin'], text: true }).prefix, 'Ada L\u{f3}pez','a person\'s name may hold any text');
  assert.ok(q('q=a%07', { states: [], text: true }).problem, 'but no control character');
  const p = htmlText(pager({ action: '/console/machines', page: 2, total: 250, params: { q: 'pc', state: 'online' } }));
  assert.match(p, /Showing 101 to 200 of 250\. Page 2 of 3\./);
  assert.ok(p.includes('href="/console/machines?q=pc&amp;state=online" rel="prev"') && p.includes('page=3" rel="next"'));
  const past = htmlText(pager({ action: '/console/machines', page: 9, total: 250, params: {} }));
  assert.match(past, /Page 9 is past the last page, 3\..*href="\/console\/machines\?page=3">Last page/);
  const pastBody = htmlText(machinesBody({ machines: [], total: 250, runs: new Map(), query: { prefix: '', state: undefined, page: 9, offset: 800 }, session: viewer }));
  assert.doesNotMatch(pastBody, /No machine has enrolled yet/, 'a page past the last is not an empty list');
});

test('a viewer sees every list and no button; an operator approves and releases; only an admin revokes, makes and ends', () => {
  const pending = { machineId: 'm-1', name: 'PC-01', pool: 'finance', status: 'pending', version: null, online: false, busy: false, lastSeen: null };
  const body = (session) => htmlText(machinesBody({ machines: [pending], total: 1, runs: new Map(), query: firstPage, session }));
  assert.doesNotMatch(body(viewer), /method="post"|\/approve|\/release|\/revoke|>Actions</);
  assert.match(body(viewer), /needs the operator or admin role/);
  assert.match(body(operator), /<form class="inline" method="post" action="\/console\/machines\/PC-01\/approve"/);
  assert.match(body(operator), /<a href="\/console\/machines\/PC-01\/release">Release/);
  assert.doesNotMatch(body(operator), /\/revoke/);
  assert.match(body(admin), /<a href="\/console\/machines\/PC-01\/revoke">Revoke/);
  const tokens = (session) => htmlText(tokensBody({ tokens: [], total: 0, query: firstPage, session }));
  assert.doesNotMatch(tokens(operator), /Make token/);
  assert.match(tokens(admin), /Make token/);
  assert.match(tokens(admin), /name="once" value="[A-Za-z0-9_-]{22}"/, 'the make form carries a form id');
  assert.notEqual(tokens(admin).match(/name="once" value="([^"]+)"/)[1], tokens(admin).match(/name="once" value="([^"]+)"/)[1], 'a new one each time');
  const keys = (session, k) => htmlText(keysBody({ keys: [k], total: 1, query: firstPage, session, connections: (v) => (v === OLD_VALUE ? 2 : 0) }));
  const one = twoValueKey({ values: [twoValueKey().values[0]] });
  assert.doesNotMatch(keys(operator, one), /Make key|Add a second value|End this/);
  assert.match(keys(operator, one), new RegExp(`<code>${OLD_VALUE}</code>, made .*; 2 open connections`), 'each value with its id and connections');
  assert.match(keys(admin, one), /Make key/);
  assert.match(keys(admin, one), new RegExp(`href="/console/client-keys/${one.id}/rotate">Add a second value`), 'a key with one value can get a second');
  assert.doesNotMatch(keys(admin, one), /End this value/, 'the only value is not ended on its own');
  const two = keys(admin, twoValueKey());
  assert.doesNotMatch(two, /Add a second value/, 'a key with two values gets no third');
  assert.match(two, /<strong>Old<\/strong>.*<strong>New<\/strong>/s);
  assert.match(two, new RegExp(`href="/console/client-keys/${one.id}/values/${NEW_VALUE}/revoke">End this value`));
  assert.match(two, new RegExp(`href="/console/client-keys/${one.id}/revoke">End this key`));
  // An expired value says so; a key whose every value expired is Expired; an ended key has no action.
  const expiredOld = twoValueKey({ values: [{ ...twoValueKey().values[0], expiresAt: '2026-12-01T00:00:00.000Z', expired: true }, twoValueKey().values[1]] });
  assert.match(keys(admin, expiredOld), /expired <time datetime="2026-12-01T00:00:00.000Z">.*<span class="state good">Active<\/span>/s);
  const allExpired = twoValueKey({ values: [{ ...twoValueKey().values[0], expiresAt: '2026-12-01T00:00:00.000Z', expired: true }] });
  assert.match(keys(admin, allExpired), /<span class="state bad">Expired<\/span>/);
  const ended = keys(admin, twoValueKey({ revokedAt: '2026-12-02T00:00:00.000Z' }));
  assert.match(ended, /<span class="state bad">Ended<\/span>/);
  assert.doesNotMatch(ended, /End this|Add a second value/);
  assert.doesNotMatch(htmlText(sessionsBody({ sessions: [], total: 0, query: firstPage, session: operator })), /End this person/);
  // The rights: viewers read, operators run the fleet, admins grant and take away access.
  const actions = ['machines.approve', 'machines.release', 'machines.revoke', 'tokens.create', 'tokens.revoke', 'client-keys.create', 'client-keys.rotate', 'client-keys.revoke-value', 'client-keys.revoke', 'sessions.end'];
  assert.deepEqual(actions.map((a) => CONSOLE_RIGHTS[a]), ['operator', 'operator', ...Array(8).fill('admin')]);
});

test("adding a second value: the form says an empty expiry keeps the key's; the page shown says the new value's expiry, or no expiry", () => {
  const k = twoValueKey({ values: [twoValueKey().values[0]] });
  assert.match(htmlText(rotateForm({ csrf: 'c', k })), /Left empty, the new value ends when the key does/);
  const made = (expiresAt) => ({ ...k, value: { id: NEW_VALUE, expiresAt }, oldValue: { id: OLD_VALUE } });
  assert.match(htmlText(keyShown(made('2027-01-31T00:00:00.000Z'), 'rpa_ck_x@rpa.example.com', { rotated: true })), new RegExp(`<code>${NEW_VALUE}</code>, until <time datetime="2027-01-31T00:00:00.000Z">`));
  assert.match(htmlText(keyShown(made(null), 'rpa_ck_x@rpa.example.com', { rotated: true })), new RegExp(`<code>${NEW_VALUE}</code>, with no expiry\\)`));
});

test('a narrow screen: every list scrolls in a box of its own, so the page (and its dark header) stays as wide as the screen', () => {
  const machine = { machineId: 'm-1', name: 'PC-01', pool: 'finance', status: 'active', version: '1.0', online: true, busy: false, lastSeen: '2026-12-03T09:00:00.000Z' };
  const token = { id: '00000000-0000-0000-0000-000000000001', pool: 'finance', usesLeft: 1, createdAt: '2026-12-03T09:00:00.000Z', expiresAt: '2026-12-04T09:00:00.000Z', createdBy: 'admin-key', ended: false };
  const person = { subject: 's-1', name: 'Ada', role: 'admin', since: '2026-12-03T09:00:00.000Z', lastUsed: '2026-12-03T09:05:00.000Z', current: false };
  for (const [what, body] of [
    ['machines', machinesBody({ machines: [machine], total: 1, runs: new Map(), query: firstPage, session: admin })],
    ['pools', poolsBody({ pools: [{ pool: 'finance', active: 1, online: 1, free: 1, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null }] })],
    ['tokens', tokensBody({ tokens: [token], total: 1, query: firstPage, session: admin })],
    ['keys', keysBody({ keys: [twoValueKey()], total: 1, query: firstPage, session: admin, connections: () => 0 })],
    ['sessions', sessionsBody({ sessions: [person], total: 1, query: firstPage, session: admin })],
  ]) {
    const text = htmlText(body);
    assert.equal(text.match(/<table>/g).length, 1, what);
    assert.match(text, /<div class="scroll"><table>[\s\S]*<\/table><\/div>/, what);
  }
  // position:relative keeps the visually hidden labels in the table (position:absolute) inside the box too.
  assert.match(STYLESHEET, /\.scroll\{overflow-x:auto;max-width:100%;position:relative\}/);
  // Links and buttons side by side keep apart: the Actions column, and a confirm page's button and Cancel.
  assert.match(STYLESHEET, /td\.actions>:is\(a,form\)\+:is\(a,form\)\{margin-left:1rem\}/);
  assert.match(STYLESHEET, /\.buttons\{display:flex;[^}]*gap:/);
  // The search row: the field, the select and the button one height, their bottoms in line, so one baseline.
  assert.match(STYLESHEET, /form\.filters input,form\.filters select,form\.filters button\{box-sizing:border-box;height:2\.25rem/);
  assert.match(STYLESHEET, /form\.filters,form\.make\{[^}]*align-items:flex-end/);
});

test('the confirm pages say exactly what will happen', () => {
  const m = { name: 'PC-01', pool: 'finance' };
  const connected = htmlText(machineConsequences('revoke', m, { connected: true, run: { bot: 'Invoices', version: 3, since: new Date() } }));
  assert.match(connected, /its connection to RPA Control is closed/);
  assert.match(connected, /Its run in progress \(bot Invoices version 3\) ends/);
  assert.match(connected, /never accepts that key again/);
  assert.match(htmlText(machineConsequences('release', m, { connected: false })), /not connected now, so no connection is closed/);
  assert.match(htmlText(machineConsequences('approve', m, { connected: true })), /^<p>Approving <strong>PC-01<\/strong> \(pool finance\) lets it take the pool's runs, with the values those runs send it\. It is connected now and can take a run at once\.<\/p>$/);
  assert.match(htmlText(keyConsequences(twoValueKey(), 3)), /with both its values.*It has 3 connections to RPA Control now/);
  assert.match(htmlText(keyConsequences(twoValueKey({ values: [twoValueKey().values[0]] }), 0)), /with its value.*no connection to RPA Control now/);
  const value = htmlText(valueConsequences(twoValueKey(), OLD_VALUE, 1));
  assert.match(value, new RegExp(`Ending the old value \\(<code>${OLD_VALUE}</code>\\).*It has 1 open connection now.*it is closed`));
  assert.match(value, new RegExp(`The other value \\(<code>${NEW_VALUE}</code>\\) keeps working`));
  assert.match(htmlText(sessionsConsequences({ name: 'Bob', subject: 's-1', count: 2, self: false })), /signs them out of 2 sessions at once/);
  assert.match(htmlText(sessionsConsequences({ name: 'Ada', subject: 's-0', count: 1, self: true })), /you are signed out too/);
});

// ---- With a database

/**
 * A worker leg as the pages use it: the runs in progress and each client key value's connections, set by the test, and
 * the pools' capacity from a real line (pools.mjs) on the registry, where a test puts its waiters (leg.line.enqueue).
 */
function standInWorkerLeg(registry) {
  // connections: value id -> open connections; valuesOf: key id -> its value ids (for ending a whole key).
  const leg = { runsByMachine: new Map(), connections: new Map(), valuesOf: new Map(), ended: [] };
  leg.line = createPools({ registry, open: () => {} });
  leg.capacity = () => leg.line.capacity(performance.now());
  leg.runs = () => leg.runsByMachine;
  leg.valueConnections = (valueId) => leg.connections.get(valueId) ?? 0;
  /** As the worker leg's: a key (all its values' connections) or one value; how many ended. */
  leg.endKey = (keyId, { valueId } = {}) => {
    leg.ended.push(valueId === undefined ? keyId : `${keyId}/${valueId}`);
    const ids = valueId === undefined ? leg.valuesOf.get(keyId) ?? [] : [valueId];
    let n = 0;
    for (const id of ids) {
      n += leg.connections.get(id) ?? 0;
      leg.connections.delete(id);
    }
    return n;
  };
  return leg;
}

/** The console on an admin listener of its own, on a migrated database, with a real registry. */
async function withPages(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const mem = memoryLog();
    const cfg = config();
    const listener = createListener('admin', { log: mem.log, proxies: proxyList([]) });
    const audit = createAudit({ pool, settings: cfg.audit, log: mem.log });
    const registry = createRegistry({ pool, log: mem.log });
    const workerLeg = standInWorkerLeg(registry);
    const ui = consoleRoutes(listener, { pool, config: cfg, log: mem.log, audit, registry, workerLeg });
    await new Promise((resolve) => listener.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${listener.server.address().port}`;
    const signedIn = async (role, subject = `${role}-1`, name = role[0].toUpperCase() + role.slice(1)) => createSession(pool, { subject, name, role, issuer: 'https://idp.example.com/realm' });
    try {
      await fn({ base, pool, mem, registry, workerLeg, signedIn });
    } finally {
      await ui.close();
      await audit.close();
      workerLeg.line.close();
      await registry.close();
      await listener.drain(0);
      await listener.closeRemaining(0);
    }
  });
}

const withSession = (session, init = {}) => ({ ...init, headers: { cookie: `${SESSION_COOKIE}=${session}`, ...(init.headers ?? {}) } });
const page = (base, path, session) => get(base, path, withSession(session));
/** A POST of a console form: the session's CSRF token unless csrf is given (null: none). */
const post = (base, path, session, fields = {}, { csrf = csrfToken(session) } = {}) =>
  get(base, path, withSession(session, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...(csrf === null ? {} : { csrf }), ...fields }).toString(),
  }));
const until = async (check, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const events = async (pool, kind) => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [kind])).rows.map((r) => r.event);
const addMachine = (pool, name, status = 'active', extra = {}) =>
  pool.query('INSERT INTO machines (name, pool, public_key, status, version) VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id', [name, extra.pool ?? 'finance', `key-of-${name}`, status, extra.version ?? null]).then((r) => r.rows[0].id);
const onceOf = (body) => body.match(/name="once" value="([^"]+)"/)[1];

function assertPage(r, status, where) {
  assert.equal(r.status, status, `${where}: ${r.body.slice(0, 400)}`);
  for (const [name, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(r.headers.get(name), value, `${where}: ${name}`);
  assert.match(r.body, /<main>/, `${where}: a main landmark`);
}

test('machines: 100 to a page with the count in the heading, search by name, filter by state, live state and the run in progress', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, registry, workerLeg, signedIn }) => {
    await pool.query("INSERT INTO machines (name, pool, public_key, status) SELECT 'pc-' || lpad(g::text, 3, '0'), 'finance', 'key-' || g, 'active' FROM generate_series(1, 150) g");
    await addMachine(pool, 'NEW-01', 'pending');
    const hostile = await addMachine(pool, HOSTILE, 'active', { version: HOSTILE, pool: HOSTILE });
    const s = await signedIn('viewer');
    const first = await page(base, '/console/machines', s);
    assertPage(first, 200, 'the list');
    assert.match(first.body, /<h1>Machines \(152\)<\/h1>/);
    assert.equal((first.body.match(/<tr>\n<th scope="row">/g) ?? []).length, PAGE_SIZE);
    assert.match(first.body, /Showing 1 to 100 of 152\. Page 1 of 2\./);
    const second = await page(base, '/console/machines?page=2', s);
    assert.equal((second.body.match(/<tr>\n<th scope="row">/g) ?? []).length, 52);
    // Where the markup-named machine sorts depends on the database's collation: it is on one of the two pages.
    assertEscaped(first.body + second.body, 'a machine named with markup');
    const search = await page(base, '/console/machines?q=PC-1', s);
    assert.match(search.body, /<h1>Machines \(51\)<\/h1>/, 'pc-100 to pc-150, without regard to case');
    assert.match((await page(base, '/console/machines?q=pc_', s)).body, /<h1>Machines \(0\)<\/h1>/, '_ is no wildcard');
    const pending = await page(base, '/console/machines?state=pending', s);
    assert.match(pending.body, /<h1>Machines \(1\)<\/h1>/);
    assert.match(pending.body, /Pending approval/);
    // A live leg and a run in progress.
    const id = (await pool.query("SELECT id::text AS id FROM machines WHERE name = 'pc-007'")).rows[0].id;
    registry.attach({ machineId: id, name: 'pc-007', pool: 'finance', leg: { end() {}, send() {}, probe() {} } }, registry.dropCount(id));
    registry.heartbeat(id, { version: '3.1.0', busy: true });
    workerLeg.runsByMachine.set(id, { bot: 'Invoices <b>', version: 4, since: new Date('2026-12-03T09:00:00Z') });
    const online = await page(base, '/console/machines?state=online', s);
    assert.match(online.body, /<h1>Machines \(1\)<\/h1>/);
    assert.match(online.body, /Online, busy/);
    assert.match(online.body, /bot <strong>Invoices &lt;b&gt;<\/strong> version 4, since <time datetime="2026-12-03T09:00:00.000Z">2026-12-03 09:00 UTC<\/time>/);
    assert.match(online.body, /<td>3\.1\.0<\/td>/);
    assert.match((await page(base, '/console/machines?state=offline', s)).body, /<h1>Machines \(150\)<\/h1>/, 'the active machines without a leg here');
    // Error state: a search a name cannot hold.
    assertPage(await page(base, '/console/machines?q=%3Cx%3E', s), 400, 'a bad search');
    // Empty state.
    assert.match((await page(base, '/console/machines?q=zzz', s)).body, /No machine matches this search/);
    assert.ok(hostile);
  });
});

test('machines: the Pools table above the machines, for every role: active machines from the database, online, free and waiting as the line holds them', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, registry, workerLeg, signedIn }) => {
    const busy = await addMachine(pool, 'pc-1');
    await addMachine(pool, 'pc-2', 'pending');
    const free = await addMachine(pool, 'hr-1', 'active', { pool: 'HR' });
    await addMachine(pool, 'old-1', 'revoked', { pool: 'gone' });
    const leg = { end() {}, send() {}, probe() {} };
    registry.attach({ machineId: busy, name: 'pc-1', pool: 'finance', leg }, registry.dropCount(busy));
    registry.heartbeat(busy, { version: '0.4.0', busy: true });
    registry.attach({ machineId: free, name: 'hr-1', pool: 'HR', leg }, registry.dropCount(free));
    registry.heartbeat(free, { version: '0.4.0', busy: false });
    // A run that has waited 65 s for a machine of finance, whose one online machine is busy.
    workerLeg.line.enqueue({ ...workerLeg.line.target({ pool: 'finance' }), since: performance.now() - 65_000, gone: () => false });
    for (const role of ['viewer', 'operator', 'admin']) {
      const r = await page(base, '/console/machines', await signedIn(role));
      assertPage(r, 200, role);
      const pools = r.body.indexOf('<h2>Pools</h2>');
      assert.ok(pools >= 0 && pools < r.body.indexOf('<h2>Machines</h2>'), `${role}: the pools first`);
      assert.match(r.body, /<tr><th scope="row">finance<\/th><td>1<\/td><td>1<\/td><td>0<\/td><td>1<\/td><td>1 min \d+ s<\/td><\/tr>/, role);
      assert.match(r.body, /<tr><th scope="row">HR<\/th><td>1<\/td><td>1<\/td><td>1<\/td><td>0<\/td><td><span class="muted">none<\/span><\/td><\/tr>/, role);
      assert.ok(r.body.indexOf('scope="row">finance<') < r.body.indexOf('scope="row">HR<'), 'by name without case');
      assert.doesNotMatch(r.body, /scope="row">gone</, 'a pool with no machine pending or active and nothing waiting is not listed');
      assert.equal((r.body.match(/<tr>\n<th scope="row">/g) ?? []).length, 4, 'and every machine below, the revoked one too');
    }
  });
});

test('machines: approve and release by an operator, revoke by an admin after a confirm page; refused by role and without the CSRF token; every action address opened as a GET is its confirm page', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, registry, workerLeg, signedIn }) => {
    const id = await addMachine(pool, 'PC-01', 'pending');
    const v = await signedIn('viewer');
    const o = await signedIn('operator', 'op-1', 'Otto <ops>');
    const a = await signedIn('admin');
    const status = async () => (await pool.query('SELECT status FROM machines WHERE id = $1', [id])).rows[0].status;
    assertPage(await post(base, '/console/machines/PC-01/approve', v), 403, 'a viewer approves');
    assertPage(await post(base, '/console/machines/PC-01/approve', o, {}, { csrf: null }), 403, 'no CSRF token');
    assertPage(await post(base, '/console/machines/PC-01/approve', o, {}, { csrf: 'x'.repeat(43) }), 403, 'a wrong CSRF token');
    assert.equal(await status(), 'pending', 'nothing changed');
    // The approve address opened in the address bar (a GET): a confirm page, by role, as release and revoke have.
    assertPage(await page(base, '/console/machines/PC-01/approve', v), 403, 'a viewer asks to approve');
    const ask = await page(base, '/console/machines/pc-01/approve', o);
    assertPage(ask, 200, 'the approve confirm page');
    assert.match(ask.body, /<h1>Approve PC-01\?<\/h1>/);
    assert.match(ask.body, /Approving <strong>PC-01<\/strong> \(pool finance\) lets it take the pool's runs, with the values those runs send it\. It is not connected now/);
    assert.match(ask.body, /<div class="buttons"><form class="inline" method="post" action="\/console\/machines\/PC-01\/approve">.*<button type="submit">Approve PC-01<\/button><\/form><a href="\/console\/machines">Cancel<\/a><\/div>/);
    assert.equal(await status(), 'pending', 'the confirm page changes nothing');
    const nope = await page(base, '/console/machines/NOPE/approve', o);
    assertPage(nope, 404, 'the approve page of no machine');
    assert.match(nope.body, /There is no machine of this name/);
    const other = await page(base, '/console/machines/PC-01/other', o);
    assertPage(other, 404, 'an address that is not an action');
    assert.doesNotMatch(other.body, /No such machine|no machine of this name/, 'never "no such machine" for one that exists');
    // The first page says how many wait for approval, as a link to that filter; nothing once none does.
    const home = await page(base, '/console', v);
    assertPage(home, 200, 'the first page');
    assert.match(home.body, /<a href="\/console\/machines\?state=pending">1 machine waits for approval<\/a>/);
    await addMachine(pool, 'PC-02', 'pending');
    assert.match((await page(base, '/console', v)).body, />2 machines wait for approval</);
    await pool.query("DELETE FROM machines WHERE name = 'PC-02'");
    const approved = await post(base, '/console/machines/PC-01/approve', o);
    assertPage(approved, 200, 'an operator approves');
    assert.match(approved.body, /PC-01 \(pool finance\) is approved/);
    assert.equal(await status(), 'active');
    assert.doesNotMatch((await page(base, '/console', v)).body, /wait(s)? for approval/, 'none waits: no line');
    const [event] = await events(pool, 'machine.approve');
    assert.equal(event.actor, 'user:op-1');
    assert.deepEqual(event.user, { subject: 'op-1', name: 'Otto <ops>', role: 'operator' });
    assert.equal(event.via, 'console');
    assert.equal(event.machine.name, 'PC-01');
    assertPage(await post(base, '/console/machines/PC-01/approve', o), 409, 'approved already');
    const again = await page(base, '/console/machines/PC-01/approve', o);
    assertPage(again, 409, 'the approve page of an active machine');
    assert.match(again.body, /PC-01 is active already; there is nothing to do\./);
    // Revoke: an operator is refused, the confirm page too.
    assertPage(await page(base, '/console/machines/PC-01/revoke', o), 403, 'an operator asks to revoke');
    assertPage(await post(base, '/console/machines/PC-01/revoke', o), 403, 'an operator revokes');
    // A refusal is the console's own event, written in a statement of its own (audit.emit), so it may land a little later.
    const refusals = await until(async () => {
      const found = (await events(pool, 'console.refused')).filter((e) => e.reason === 'role');
      return found.length >= 3 && found;
    }, 5000, 'the refusal events');
    assert.ok(refusals.every((e) => e.user.role === 'viewer' || e.user.role === 'operator'));
    // The admin's confirm page names the live connection and the run, and the POST drops it.
    const ended = [];
    registry.attach({ machineId: id, name: 'PC-01', pool: 'finance', leg: { end: (code) => ended.push(code), send() {}, probe() {} } }, registry.dropCount(id));
    workerLeg.runsByMachine.set(id, { bot: 'Invoices', version: 2, since: new Date() });
    const confirm = await page(base, '/console/machines/pc-01/revoke', a);
    assertPage(confirm, 200, 'the confirm page');
    assert.match(confirm.body, /It is connected now: its connection to RPA Control is closed\. Its run in progress \(bot Invoices version 2\) ends/);
    assert.match(confirm.body, /<button type="submit" class="danger">Revoke PC-01<\/button>/);
    assert.match(confirm.body, /<div class="buttons"><form class="inline" method="post" action="\/console\/machines\/PC-01\/revoke">.*<\/form><a href="\/console\/machines">Cancel<\/a><\/div>/, 'the button and Cancel in one row, apart');
    assert.equal(await status(), 'active', 'the confirm page changes nothing');
    assertPage(await post(base, '/console/machines/PC-01/revoke', a), 200, 'an admin revokes');
    assert.equal(await status(), 'revoked');
    assert.deepEqual(ended, ['machine_revoked'], 'the connection is dropped, as the admin API drops it');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM revoked_keys')).rows[0].n, 1);
    assert.equal((await events(pool, 'machine.revoke'))[0].actor, 'user:admin-1');
    // Release by the operator.
    assertPage(await page(base, '/console/machines/PC-01/release', o), 200, 'the release confirm page');
    assertPage(await post(base, '/console/machines/PC-01/release', o), 200, 'an operator releases');
    assert.equal(await status(), 'released');
    const released = await page(base, '/console/machines/PC-01/approve', o);
    assertPage(released, 409, 'the approve page of a released machine');
    assert.match(released.body, /PC-01 is released; only a machine pending approval can be approved\./);
    assertPage(await post(base, '/console/machines/NOPE/approve', o), 404, 'no such machine');
  });
});

test('tokens: an admin makes one and sees it once; reloading makes nothing and shows nothing; it is in no log, event, session row or list', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, mem, signedIn }) => {
    const o = await signedIn('operator');
    const a = await signedIn('admin');
    const list = await page(base, '/console/tokens', a);
    assertPage(list, 200, 'the list');
    assert.match(list.body, /There are no enrollment tokens yet/);
    const once = onceOf(list.body);
    assertPage(await post(base, '/console/tokens', o, { pool: 'finance', uses: '5', hours: '24', once }), 403, 'an operator makes a token');
    assertPage(await post(base, '/console/tokens', a, { pool: 'finance', uses: '5', hours: '24', once }, { csrf: null }), 403, 'no CSRF token');
    const bad = await post(base, '/console/tokens', a, { pool: 'finance', uses: '501', hours: '24', once });
    assertPage(bad, 400, 'too many uses');
    assert.match(bad.body, /uses must be a whole number from 1 to 500\. Nothing was made\./);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tokens')).rows[0].n, 0);
    const made = await post(base, '/console/tokens', a, { pool: 'finance', uses: '5', hours: '24', once });
    assertPage(made, 201, 'the token, shown');
    const token = made.body.match(/rpa_et_[A-Za-z0-9_-]{43}/)[0];
    assert.equal(made.body.split(token).length - 1, 1, 'shown once on the page');
    assert.equal(made.headers.get('location'), null, 'not in a redirect');
    assert.equal(made.headers.get('set-cookie'), null, 'not in a cookie');
    // The same form again: nothing made, nothing shown.
    const again = await post(base, '/console/tokens', a, { pool: 'finance', uses: '5', hours: '24', once });
    assertPage(again, 409, 'the form sent again');
    assert.doesNotMatch(again.body, /rpa_et_/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tokens')).rows[0].n, 1, 'one token');
    const after = await page(base, '/console/tokens', a);
    assert.match(after.body, /<h1>Enrollment tokens \(1\)<\/h1>/);
    assert.doesNotMatch(after.body, /rpa_et_/);
    const outbox = JSON.stringify((await pool.query('SELECT event FROM audit_outbox')).rows);
    const sessions = JSON.stringify((await pool.query('SELECT * FROM sessions')).rows);
    for (const [where, text] of [['the log', mem.text()], ['the audit outbox', outbox], ['the sessions table', sessions], ['the list', after.body]]) assert.ok(!text.includes(token), `${where} holds no token`);
    const [event] = await events(pool, 'token.create');
    assert.equal(event.actor, 'user:admin-1');
    assert.equal(event.via, 'console');
    assert.equal(event.token.pool, 'finance');
    assert.equal((await pool.query('SELECT created_by FROM tokens')).rows[0].created_by, 'user:admin-1');
    // End it.
    const id = (await pool.query('SELECT id FROM tokens')).rows[0].id;
    assertPage(await post(base, `/console/tokens/${id}/revoke`, o), 403, 'an operator ends a token');
    const endIt = await post(base, `/console/tokens/${id}/revoke`, a);
    assertPage(endIt, 200, 'an admin ends it');
    assert.match(endIt.body, /no machine can enroll with it any more/);
    assert.equal((await events(pool, 'token.revoke'))[0].actor, 'user:admin-1');
    assert.match((await page(base, '/console/tokens?state=ended', a)).body, /<h1>Enrollment tokens \(1\)<\/h1>/);
  });
});

test('tokens: 100 to a page, newest first, search by pool', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, signedIn }) => {
    await pool.query("INSERT INTO tokens (hash, pool, uses_left, created_at, expires_at, created_by) SELECT md5(g::text) || md5(g::text), CASE WHEN g % 2 = 0 THEN 'finance' ELSE 'hr' END, 1, now() - make_interval(secs => g), now() + interval '1 hour', 'admin-key' FROM generate_series(1, 130) g");
    const s = await signedIn('viewer');
    const first = await page(base, '/console/tokens', s);
    assert.match(first.body, /<h1>Enrollment tokens \(130\)<\/h1>/);
    assert.equal((first.body.match(/<tr>\n<th scope="row">/g) ?? []).length, PAGE_SIZE);
    assert.match((await page(base, '/console/tokens?q=FIN', s)).body, /<h1>Enrollment tokens \(65\)<\/h1>/);
    assert.equal(((await page(base, '/console/tokens?page=2', s)).body.match(/<tr>\n<th scope="row">/g) ?? []).length, 30);
  });
});

test('client keys: a key and a second value made and shown once; ending a value or the key asks first, names the connections and ends them; refused by role and without CSRF', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, mem, workerLeg, signedIn }) => {
    const o = await signedIn('operator');
    const a = await signedIn('admin');
    const once = onceOf((await page(base, '/console/client-keys', a)).body);
    const fields = { name: 'n8n-prod', pools: 'finance, hr', queues: '', expires: '', once };
    assertPage(await post(base, '/console/client-keys', o, fields), 403, 'an operator makes a key');
    assertPage(await post(base, '/console/client-keys', a, fields, { csrf: null }), 403, 'no CSRF token');
    assertPage(await post(base, '/console/client-keys', a, { ...fields, pools: '' }), 400, 'no pool and no queue');
    assertPage(await post(base, '/console/client-keys', a, { ...fields, expires: '2001-01-01' }), 400, 'an expiry in the past');
    // RPA Control has no work queues: a key that names one is refused in one sentence, with the form (queues_off).
    const withQueue = await post(base, '/console/client-keys', a, { ...fields, queues: 'invoices' });
    assertPage(withQueue, 409, 'a key that names a queue');
    assert.match(withQueue.body, /so a client key here names pools, or is an audit key or a read-only key: keys for work queues are in RPA Queue\. Nothing was made\./);
    const made = await post(base, '/console/client-keys', a, fields);
    assertPage(made, 201, 'the key, shown');
    const key = made.body.match(/rpa_ck_[A-Za-z0-9_-]{43}@rpa\.example\.com/)[0];
    assert.equal(made.body.split(key).length - 1, 1);
    assertPage(await post(base, '/console/client-keys', a, fields), 409, 'the form sent again');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM client_keys')).rows[0].n, 1);
    const list = await page(base, '/console/client-keys', a);
    assert.match(list.body, /<h1>Client keys \(1\)<\/h1>/);
    assert.match(list.body, /finance, hr/);
    assert.doesNotMatch(list.body, /name="queues"|<th scope="col">Queues<\/th>/, 'no Queues field and no Queues column');
    const bare = key.split('@')[0];
    const outbox = JSON.stringify((await pool.query('SELECT event FROM audit_outbox')).rows);
    for (const text of [mem.text(), outbox, list.body, JSON.stringify((await pool.query('SELECT * FROM sessions')).rows)]) assert.ok(!text.includes(bare));
    const [event] = await events(pool, 'client-key.create');
    assert.deepEqual([event.actor, event.via, event.clientKey.name, event.clientKey.pools], ['user:admin-1', 'console', 'n8n-prod', ['finance', 'hr']]);
    assert.equal((await pool.query('SELECT created_by FROM client_keys')).rows[0].created_by, 'user:admin-1');
    const { id, value_id: oldValue } = (await pool.query('SELECT id, value_id::text FROM client_keys')).rows[0];
    workerLeg.connections.set(oldValue, 2);
    assert.match((await page(base, '/console/client-keys', a)).body, new RegExp(`<code>${oldValue}</code>, made .*no expiry; 2 open connections`), 'its value, with its open connections');

    // The only value cannot end on its own: the refusal in the console's words, and the way to end the key.
    const last = await page(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, a);
    assertPage(last, 409, 'the last value');
    assert.match(last.body, /This is the only value of this key: to turn the key off, end the key itself\./);
    assert.match(last.body, new RegExp(`href="/console/client-keys/${id}/revoke">End n8n-prod`));
    assertPage(await post(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, a), 409, 'the last value, sent anyway');

    // A second value: asked for on a page of its own, shown once, a resent form makes nothing, no third.
    assertPage(await page(base, `/console/client-keys/${id}/rotate`, o), 403, 'an operator asks to rotate');
    const ask = await page(base, `/console/client-keys/${id}/rotate`, a);
    assertPage(ask, 200, 'the rotate page');
    assert.match(ask.body, /works next to its value/);
    const rotateOnce = onceOf(ask.body);
    assertPage(await post(base, `/console/client-keys/${id}/rotate`, o, { once: rotateOnce }), 403, 'an operator rotates');
    assertPage(await post(base, `/console/client-keys/${id}/rotate`, a, { once: rotateOnce }, { csrf: null }), 403, 'no CSRF token');
    assertPage(await post(base, `/console/client-keys/${id}/rotate`, a, { once: rotateOnce, expires: '2001-01-01' }), 400, 'an expiry in the past');
    const rotated = await post(base, `/console/client-keys/${id}/rotate`, a, { once: rotateOnce, expires: '' });
    assertPage(rotated, 201, 'the second value, shown');
    const second = rotated.body.match(/rpa_ck_[A-Za-z0-9_-]{43}@rpa\.example\.com/)[0];
    assert.notEqual(second, key);
    assert.equal(rotated.body.split(second).length - 1, 1);
    assert.match(rotated.body, new RegExp(`no open connection for the old value \\(<code>${oldValue}</code>\\)`));
    const resent = await post(base, `/console/client-keys/${id}/rotate`, a, { once: rotateOnce, expires: '' });
    assertPage(resent, 409, 'the rotate form sent again');
    assert.doesNotMatch(resent.body, /rpa_ck_/);
    const { next_value_id: newValue } = (await pool.query('SELECT next_value_id::text FROM client_keys')).rows[0];
    assert.ok(newValue);
    const third = await page(base, `/console/client-keys/${id}/rotate`, a);
    assertPage(third, 409, 'no third value');
    assert.match(third.body, /This key has two values already: use End this value on the one n8n no longer uses, then Add a second value again\./);
    assert.doesNotMatch(third.body, /revoke|rotate again/i, 'the console\'s words, not the admin API\'s');
    const [rotateEvent] = await events(pool, 'client-key.rotate');
    assert.deepEqual([rotateEvent.actor, rotateEvent.via, rotateEvent.value.id, rotateEvent.oldValue.id], ['user:admin-1', 'console', newValue, oldValue]);
    const listed = (await page(base, '/console/client-keys', a)).body;
    assert.match(listed, /<strong>Old<\/strong>.*<strong>New<\/strong>/s);
    for (const text of [mem.text(), JSON.stringify((await pool.query('SELECT event FROM audit_outbox')).rows), listed, JSON.stringify((await pool.query('SELECT * FROM sessions')).rows)]) {
      assert.ok(!text.includes(second.split('@')[0]), 'the second value is nowhere else');
    }

    // End the old value: asked first, with its connections; the new one keeps working.
    assertPage(await page(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, o), 403, 'an operator asks to end a value');
    const confirmValue = await page(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, a);
    assertPage(confirmValue, 200, 'the value confirm page');
    assert.match(confirmValue.body, /It has 2 open connections now/);
    assert.equal((await pool.query('SELECT value_id::text FROM client_keys')).rows[0].value_id, oldValue, 'the confirm page changes nothing');
    assertPage(await post(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, a, {}, { csrf: null }), 403, 'no CSRF token');
    const endedValue = await post(base, `/console/client-keys/${id}/values/${oldValue}/revoke`, a);
    assertPage(endedValue, 200, 'the value ended');
    assert.match(endedValue.body, /2 connections were closed\. The other value keeps working/);
    assert.deepEqual(workerLeg.ended, [`${id}/${oldValue}`], 'only its connections ended, as the admin API ends them');
    assert.deepEqual((await pool.query('SELECT value_id::text, next_value_id FROM client_keys')).rows[0], { value_id: newValue, next_value_id: null });
    assert.equal((await events(pool, 'client-key.revoke-value'))[0].via, 'console');

    // End the key.
    workerLeg.connections.set(newValue, 3);
    workerLeg.valuesOf.set(id, [newValue]);
    assertPage(await page(base, `/console/client-keys/${id}/revoke`, o), 403, 'an operator asks to end the key');
    const confirm = await page(base, `/console/client-keys/${id}/revoke`, a);
    assertPage(confirm, 200, 'the confirm page');
    assert.match(confirm.body, /It has 3 connections to RPA Control now/);
    assert.equal((await pool.query('SELECT revoked_at FROM client_keys')).rows[0].revoked_at, null, 'the confirm page changes nothing');
    assertPage(await post(base, `/console/client-keys/${id}/revoke`, a, {}, { csrf: null }), 403, 'no CSRF token');
    const done = await post(base, `/console/client-keys/${id}/revoke`, a);
    assertPage(done, 200, 'ended');
    assert.match(done.body, /3 connections were closed/);
    assert.deepEqual(workerLeg.ended, [`${id}/${oldValue}`, id], 'its connections ended, as the admin API ends them');
    assert.equal((await events(pool, 'client-key.revoke'))[0].actor, 'user:admin-1');
    assert.match((await page(base, '/console/client-keys?state=revoked', a)).body, /<h1>Client keys \(1\)<\/h1>/);
    assertPage(await page(base, `/console/client-keys/${id}/rotate`, a), 409, 'an ended key gets no value');
  });
});

test('sessions: who is signed in; an admin ends a person\'s sessions after a confirm page, and their next request is signed out', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, signedIn }) => {
    const a = await signedIn('admin', 'adm-1', 'Ada');
    const o = await signedIn('operator', 'op-1', 'Otto');
    const bob1 = await signedIn('viewer', 'bob-1', 'Bob');
    const bob2 = await signedIn('viewer', 'bob-1', 'Bob');
    const list = await page(base, '/console/sessions', o);
    assertPage(list, 200, 'the list');
    assert.match(list.body, /<h1>Sessions \(4\)<\/h1>/);
    assert.match(list.body, /Otto <span class="muted">\(you, this session\)<\/span>/);
    assert.doesNotMatch(list.body, /End this person/, 'not for an operator');
    assert.match((await page(base, '/console/sessions?q=bo', a)).body, /<h1>Sessions \(2\)<\/h1>/);
    assert.match((await page(base, '/console/sessions?state=admin', a)).body, /<h1>Sessions \(1\)<\/h1>/);
    assertPage(await page(base, '/console/sessions/end?subject=bob-1', o), 403, 'an operator asks');
    assertPage(await post(base, '/console/sessions/end', o, { subject: 'bob-1' }), 403, 'an operator ends');
    const confirm = await page(base, '/console/sessions/end?subject=bob-1', a);
    assertPage(confirm, 200, 'the confirm page');
    assert.match(confirm.body, /signs them out of 2 sessions at once/);
    assert.equal((await page(base, '/console', bob1)).status, 200, 'the confirm page ends nothing');
    assertPage(await post(base, '/console/sessions/end', a, { subject: 'bob-1' }, { csrf: null }), 403, 'no CSRF token');
    const done = await post(base, '/console/sessions/end', a, { subject: 'bob-1' });
    assertPage(done, 200, 'ended');
    assert.match(done.body, /2 sessions of Bob ended/);
    for (const s of [bob1, bob2]) {
      const next = await page(base, '/console', s);
      assert.equal(next.status, 303, 'signed out');
      assert.match(next.headers.get('location'), /^\/console\/login/);
    }
    assert.equal((await page(base, '/console', a)).status, 200, 'others stay signed in');
    const [event] = await events(pool, 'console.sessions-end');
    assert.deepEqual([event.actor, event.via, event.target, event.count], ['user:adm-1', 'console', { subject: 'bob-1', name: 'Bob' }, 2]);
  });
});

test('through the replica that does not lead, a page and an action both work (passed on to the leader)', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {} });
    const poolFor = (max) => {
      const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
      u.pathname = `/${name}`;
      return createPool({ connectionString: u.toString(), poolMax: max }, { log: memoryLog().log });
    };
    const made = [];
    const one = async (label) => {
      const p = poolFor(3);
      const l = poolFor(1);
      const mem = memoryLog();
      let address = null;
      const leader = createLeader({ pool: p, leasePool: l, log: mem.log, holder: `test-host/${label}`, adminAddress: () => address });
      const control = createControl({ config: config(), pool: p, log: mem.log, leader, deliverAudit: false, forward: { acceptTarget: () => true } });
      await control.listen(LOOPBACK);
      address = control.address('admin').slice('http://'.length);
      const r = { leader, control, admin: control.address('admin'), pools: [p, l] };
      made.push(r);
      return r;
    };
    try {
      const a = await one('a');
      const b = await one('b');
      await a.leader.tick();
      await b.leader.tick();
      assert.ok(a.leader.isLeader() && !b.leader.isLeader());
      for (let i = 0; i < 100 && (await pool.query('SELECT count(*)::int AS n FROM forward_key')).rows[0].n === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await addMachine(pool, 'PC-09', 'pending');
      const s = await createSession(pool, { subject: 'op-1', name: 'Otto', role: 'operator', issuer: 'https://idp.example.com/realm' });
      const list = await page(b.admin, '/console/machines', s);
      assertPage(list, 200, 'a page through the replica that does not lead');
      assert.match(list.body, /PC-09/);
      const approved = await post(b.admin, '/console/machines/PC-09/approve', s);
      assertPage(approved, 200, 'an action through the replica that does not lead');
      assert.equal((await pool.query("SELECT status FROM machines WHERE name = 'PC-09'")).rows[0].status, 'active');
    } finally {
      for (const r of made) {
        r.leader.close();
        await r.control.close(0);
        for (const p of r.pools) await p.end();
      }
    }
  });
});

test('client keys: an audit key made with the form reaches no pool or queue, is shown once and listed as such', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, signedIn }) => {
    const a = await signedIn('admin');
    const form = (await page(base, '/console/client-keys', a)).body;
    assert.match(form, /<input id="audit" name="audit" type="checkbox" value="on" aria-describedby="audit-help">/);
    const fields = { name: 'n8n-audit', pools: '', queues: '', audit: 'on', expires: '', once: onceOf(form) };
    const mixed = await post(base, '/console/client-keys', a, { ...fields, pools: 'finance' });
    assertPage(mixed, 400, 'an audit key with a pool');
    assert.match(mixed.body, /<input id="audit" name="audit" type="checkbox" value="on" checked aria-describedby="audit-help">/, 'the box stays ticked');
    const made = await post(base, '/console/client-keys', a, fields);
    assertPage(made, 201, 'the audit key, shown');
    assert.match(made.body, /The audit key <strong>n8n-audit<\/strong> is made/);
    const key = made.body.match(/rpa_ck_[A-Za-z0-9_-]{43}@rpa\.example\.com/)[0];
    assert.equal(made.body.split(key).length - 1, 1);
    const { rows } = await pool.query('SELECT audit, pools, queues FROM client_keys');
    assert.deepEqual(rows, [{ audit: true, pools: [], queues: [] }]);
    assert.match((await page(base, '/console/client-keys', a)).body, /<td>audit events only<\/td>/);
  });
});

test('client keys: a read-only key made with the form reads its pools only, is shown once and listed as such', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withPages(async ({ base, pool, signedIn }) => {
    const a = await signedIn('admin');
    const form = (await page(base, '/console/client-keys', a)).body;
    assert.match(form, /<input id="read-only" name="readOnly" type="checkbox" value="on" aria-describedby="read-only-help">/);
    assert.match(form, /Reads the machines and capacity of its pools only \(GET \/v1\/machines, GET \/v1\/pools\): pools, no queues/);
    const fields = { name: 'scaler', pools: 'finance, hr', queues: '', readOnly: 'on', expires: '', once: onceOf(form) };
    for (const [refused, what] of [[{ queues: 'invoices' }, 'a read-only key with a queue'], [{ pools: '' }, 'a read-only key with no pool'], [{ audit: 'on' }, 'a read-only audit key']]) {
      const r = await post(base, '/console/client-keys', a, { ...fields, ...refused });
      assertPage(r, 400, what);
      assert.match(r.body, /<input id="read-only" name="readOnly" type="checkbox" value="on" checked aria-describedby="read-only-help">/, 'the box stays ticked');
    }
    const made = await post(base, '/console/client-keys', a, fields);
    assertPage(made, 201, 'the read-only key, shown');
    assert.match(made.body, /The read-only key <strong>scaler<\/strong> is made, for pools finance, hr: it reads their machines and capacity and nothing else\./);
    const key = made.body.match(/rpa_ck_[A-Za-z0-9_-]{43}@rpa\.example\.com/)[0];
    assert.equal(made.body.split(key).length - 1, 1);
    // Its pools are kept apart from the pools a key reaches (migration 0015).
    const { rows } = await pool.query('SELECT audit, pools, queues, read_pools FROM client_keys');
    assert.deepEqual(rows, [{ audit: false, pools: [], queues: [], read_pools: ['finance', 'hr'] }]);
    assert.match((await page(base, '/console/client-keys', a)).body, /<td>finance, hr<br><span class="muted">read-only<\/span><\/td>/);
    const [event] = await events(pool, 'client-key.create');
    assert.deepEqual([event.clientKey.pools, event.clientKey.readOnly], [['finance', 'hr'], true]);
  });
});
