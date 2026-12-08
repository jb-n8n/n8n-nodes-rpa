// The console in a real browser. The other console tests send requests themselves, with the headers they choose; a
// browser chooses its own (Origin and Sec-Fetch-Site from the page's Referrer-Policy, the cookies by their attributes),
// and a form the console refuses in a browser works in every other test. So here Chromium signs in through the test's
// own OpenID provider (oidc-issuer.js) and sends one form of each kind against the console's real answers, behind a
// TLS front at the console's address: a button form (Approve), a form whose answer shows a secret once (Make token,
// and its reload, which the browser sends again and the console answers 409), and Sign out. Then the same with two
// replicas, through the one that does not lead (below), and RPA Queue's Queues page with two replicas of RPA Queue.
//
// Needs Postgres (RPA_CONTROL_TEST_DATABASE_URL) and a playwright-core (RPA_CONTROL_TEST_PLAYWRIGHT_CORE, the folder of
// the package), and is skipped, with a message, without either. RPA Control never depends on playwright-core: CI's
// control-db job installs the engine's (the lockfile's version) on its Postgres 17 leg only and points this variable
// at it. RPA_CONTROL_TEST_BROWSER_CHANNEL picks an installed browser (CI: chrome, the runner's own, so nothing is
// downloaded); without it playwright-core's own Chromium is used (`npx playwright install chromium`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { createServer } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { encodeRunMetadata } from '../protocol/messages.mjs';
import { openWebSocket } from '../protocol/ws.mjs';
import { HOP_PATH } from '../src/admin-forward.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createLeader } from '../src/leader.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { CONSOLE_HEADERS } from '../src/console/console.mjs';
import { SESSION_COOKIE } from '../src/console/session.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';
import { startIssuer } from './oidc-issuer.js';
import { testCertificate } from './tls-helpers.js';

const CORE = process.env.RPA_CONTROL_TEST_PLAYWRIGHT_CORE;
const CHANNEL = process.env.RPA_CONTROL_TEST_BROWSER_CHANNEL || undefined;
const browserSkip = dbSkip || (CORE ? false : 'no browser: set RPA_CONTROL_TEST_PLAYWRIGHT_CORE to the folder of a playwright-core to run the console in Chromium');

const SECRET_PATH = '/run/secrets/oidc-client-secret';
const CA_PATH = '/run/secrets/oidc-ca.pem';
const ADA = { sub: 'browser-admin-1', name: 'Ada Browser', roles: ['admin'] };

/**
 * A TLS front for the console's address (RPA Control speaks plain HTTP behind a TLS proxy, and the console's cookies
 * and its RPA_CONTROL_CONSOLE_URL are https): a byte pipe to `to()`'s address, as deploy/test/tls-front.mjs is. A new
 * `to()` ends the connections open to the old address, so the browser's next request reaches the new one.
 *
 * close() ends every connection the front took, the ones still in their TLS handshake too: with allowHalfOpen, one
 * that Chrome closed before its handshake ended (a context or the browser closed while it connected) stays half open
 * until the 120 s handshake timeout, whose timer does not hold the event loop, so server.close() alone would wait for
 * it with nothing left to keep the process alive (a tls.Server has no closeAllConnections).
 */
async function startFront() {
  const tls = testCertificate('localhost');
  let target;
  const open = new Set();
  const accepted = new Set();
  const server = createServer({ cert: tls.cert, key: tls.key, allowHalfOpen: true }, (client) => {
    open.add(client);
    client.on('close', () => open.delete(client));
    const upstream = connect({ ...target, allowHalfOpen: true });
    const both = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on('error', both);
      s.on('close', both);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  // Every TCP connection, before its TLS handshake (destroying it ends its TLS socket and that one's upstream too).
  server.on('connection', (raw) => {
    accepted.add(raw);
    raw.on('close', () => accepted.delete(raw));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    origin: `https://localhost:${server.address().port}`,
    to(base) {
      const u = new URL(base);
      target = { host: u.hostname, port: Number(u.port) };
      for (const s of open) s.destroy();
    },
    close: () => new Promise((done) => {
      server.close(() => done());
      for (const s of accepted) s.destroy();
    }),
  };
}

/** A role's settings (RPA Control's unless given) with the console at the front's address and the test's provider. */
function consoleConfig(issuer, front, role = ROLES.control) {
  const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, [SECRET_PATH]: issuer.clientSecret, [CA_PATH]: issuer.ca };
  const P = role.settingsPrefix;
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      [`${P}OIDC_ISSUER`]: issuer.issuer,
      [`${P}OIDC_CLIENT_ID`]: issuer.clientId,
      [`${P}OIDC_CLIENT_SECRET_FILE`]: SECRET_PATH,
      [`${P}OIDC_CA_FILE`]: CA_PATH,
      [`${P}CONSOLE_URL`]: front.origin,
    },
    { readFile: (path) => (Object.hasOwn(files, path) ? files[path] : assert.fail(`no file ${path}`)), role },
  );
}

test('in Chromium: sign in, approve a machine, make a token (its reload is refused with 409), sign out', { skip: browserSkip, timeout: 120_000 }, async () => {
  const { chromium } = await import(pathToFileURL(join(resolve(CORE), 'index.mjs')).href);
  const issuer = await startIssuer();
  after(() => issuer.close());
  const front = await startFront();
  after(() => front.close());
  const config = consoleConfig(issuer, front);
  issuer.user = ADA;

  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const mem = memoryLog();
    const control = createControl({ config, pool, log: mem.log, deliverAudit: false });
    await control.listen(LOOPBACK);
    front.to(control.address('admin'));
    // localhost to the front's IPv4 address only (it listens on 127.0.0.1), whatever the system resolves it to.
    const browser = await chromium.launch({ channel: CHANNEL, args: ['--host-resolver-rules=MAP localhost 127.0.0.1'] });
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      // The test provider has no sign-in page: its authorization endpoint sends the browser straight back to the
      // console with a code for ADA, which the console redeems at the provider's token endpoint.
      const page = await context.newPage();
      // What the browser sent with each form, and the console's headers on each page it showed.
      const sent = [];
      page.on('request', (r) => {
        if (r.method() === 'POST') sent.push(`${new URL(r.url()).pathname}: Origin ${r.headers().origin ?? '(none)'}`);
      });
      const seen = [];
      page.on('response', (r) => {
        if (r.url().startsWith(`${front.origin}/console`) && r.headers()['content-type']?.startsWith('text/html')) seen.push(r);
      });
      /** The console's answer to the form sent by clicking `button` (the browser then follows a redirect, if any). */
      const submit = async (button) => {
        const [r] = await Promise.all([page.waitForResponse((x) => x.request().method() === 'POST'), page.waitForNavigation({ waitUntil: 'load' }), button.click()]);
        assert.notEqual(r.status(), 403, `the console refused the form; the browser sent ${sent.at(-1)}. The page says: ${await page.locator('main').innerText()}`);
        return r;
      };

      // Sign in: the console sends the browser to the provider and back, then to the page it asked for.
      await page.goto(`${front.origin}/console`);
      assert.equal(page.url(), `${front.origin}/console`);
      assert.match(await page.locator('main').innerText(), /Signed in as\s+Ada Browser/);

      // A button form: Approve on the list.
      await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-NEW-01', 'finance', 'key-of-PC-NEW-01', 'pending')");
      await page.goto(`${front.origin}/console/machines?state=pending`);
      // The search row: the field, the select and the button one height, on one line.
      const boxes = await Promise.all(['#q', '#state', 'form.filters button'].map((s) => page.locator(s).boundingBox()));
      for (const b of boxes.slice(1)) {
        assert.ok(Math.abs(b.y - boxes[0].y) < 1 && Math.abs(b.height - boxes[0].height) < 1, `the search row lines up: ${JSON.stringify(boxes)}`);
      }
      // A phone's width: the table scrolls in its own box, and the page (with its dark header) is as wide as the screen.
      await page.setViewportSize({ width: 390, height: 844 });
      const narrow = await page.evaluate(() => {
        const box = document.querySelector('.scroll');
        const wide = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > 391 && !e.closest('.scroll')).map((e) => `${e.tagName}.${e.className}`);
        return { wide, page: document.documentElement.scrollWidth, header: document.querySelector('header').getBoundingClientRect().width, inner: box.scrollWidth, outer: box.clientWidth };
      });
      assert.equal(narrow.page, 390, `the page is as wide as the screen: ${JSON.stringify(narrow)}`);
      assert.equal(narrow.header, 390, 'the header too');
      assert.ok(narrow.inner > narrow.outer, `the table is wider than its box, which scrolls: ${JSON.stringify(narrow)}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      const approved = await submit(page.locator('form[action="/console/machines/PC-NEW-01/approve"] button'));
      assert.equal(approved.status(), 200);
      assert.match(await page.locator('main').innerText(), /PC-NEW-01 \(pool finance\) is approved/);
      assert.equal((await pool.query("SELECT status FROM machines WHERE name = 'PC-NEW-01'")).rows[0].status, 'active');
      const [approve] = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'machine.approve'")).rows.map((r) => r.event);
      assert.deepEqual([approve.actor, approve.via], [`user:${ADA.sub}`, 'console']);

      // A form whose answer shows a secret once: Make token; the reload sends it again and makes nothing.
      await page.goto(`${front.origin}/console/tokens`);
      await page.locator('form.make input[name="pool"]').fill('finance');
      const made = await submit(page.locator('form.make button[type="submit"]'));
      assert.equal(made.status(), 201);
      assert.match(await page.locator('output.secret').innerText(), /^rpa_et_[A-Za-z0-9_-]{43}$/);
      const again = await page.reload();
      assert.equal(again.status(), 409, 'the reload is the same form again');
      assert.equal(again.request().method(), 'POST');
      assert.match(await page.locator('main').innerText(), /This form made its token already/);
      assert.equal(await page.locator('output.secret').count(), 0, 'the token is not shown again');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM tokens')).rows[0].n, 1, 'one token');

      // Sign out: the session row and the cookie are gone.
      const out = await submit(page.locator('form[action="/console/logout"] button'));
      assert.equal(out.status(), 200);
      assert.equal(page.url(), `${front.origin}/console/logout`);
      assert.match(await page.locator('main').innerText(), /You are signed out of the RPA Control console/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
      assert.ok(!(await context.cookies()).some((c) => c.name === SESSION_COOKIE), 'no session cookie');
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'console.sign-out'")).rows[0].n, 1);

      // Every console page came with the console's headers, as the browser got them.
      assert.ok(seen.length >= 6, `the console's pages were seen (${seen.length})`);
      for (const r of seen) {
        const headers = await r.allHeaders();
        for (const [name, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(headers[name.toLowerCase()], value, `${new URL(r.url()).pathname}: ${name}`);
      }
      await context.close();
    } finally {
      await browser.close();
      await control.close(0);
    }
  });
});

// ---- Two replicas: the console through the replica that does not lead
//
// Two replicas on one database with the real lease (leader.mjs), A leading; the console's address (the TLS front) is
// B's admin listener, so every console request reaches B, which passes it on to A over the encrypted hop
// (admin-forward.mjs). The browser's Origin, Sec-Fetch-Site and cookies, the console's Set-Cookie, Location and headers
// all cross the hop, and the test checks each from the browser's side.
//
// Not tested, on purpose: a sign-in started at one replica's own address and finished at the other's. The console has
// one address, RPA_CONTROL_CONSOLE_URL: the provider sends the browser back to that address only (the redirect URI),
// and the console's cookies are __Host- cookies, kept by the browser for the one host that set them, so a sign-in begun
// at another address could not finish anyway. Behind that one address (a load balancer) either replica may get any
// request; the failover test points the address at one replica, then at the other.

const BEA = { sub: 'browser-viewer-1', name: 'Bea Viewer', roles: ['viewer'] };
/** RPA_CONTROL_TEST_SCREENSHOTS: a folder for a screenshot of each step of the first test (CI uploads it). */
const SHOTS = process.env.RPA_CONTROL_TEST_SCREENSHOTS || undefined;

/** A screenshot of the whole page into SHOTS (nothing without it); the one secret a page shows is masked. */
async function shot(page, name) {
  if (SHOTS === undefined) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true, mask: [page.locator('output.secret')] });
}

/**
 * Runs fn({ browser, pool, a, b, front }) with two replicas of a role (RPA Control unless given) on a fresh database, A
 * leading and B not, the forward key made, and the front (the console's address) at B's admin listener. a and b:
 * { leader, control, mem, admin }.
 */
async function withReplicas(fn, role = ROLES.control) {
  const { chromium } = await import(pathToFileURL(join(resolve(CORE), 'index.mjs')).href);
  const issuer = await startIssuer();
  after(() => issuer.close());
  const front = await startFront();
  after(() => front.close());
  const config = consoleConfig(issuer, front, role);
  issuer.user = ADA;
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role });
    const url = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    const made = [];
    const replica = async (label) => {
      const pools = [3, 1].map((poolMax) => createPool({ connectionString: url.toString(), poolMax }, { log: memoryLog().log }));
      const mem = memoryLog();
      let address = null;
      const leader = createLeader({ pool: pools[0], leasePool: pools[1], log: mem.log, holder: `test-host/${label}`, adminAddress: () => address });
      // All on 127.0.0.1: acceptTarget allows the loopback as the leader's address (admin-forward.test.js).
      const control = createControl({ config, pool: pools[0], log: mem.log, leader, deliverAudit: false, forward: { acceptTarget: () => true } });
      const r = { leader, control, mem, pools };
      made.push(r);
      await control.listen(LOOPBACK);
      r.admin = control.address('admin');
      address = r.admin.slice('http://'.length);
      await leader.start();
      return r;
    };
    let browser;
    try {
      const a = await replica('a');
      const b = await replica('b');
      assert.deepEqual([a.leader.isLeader(), b.leader.isLeader()], [true, false], 'A leads, B does not');
      for (let i = 0; i < 100 && (await pool.query('SELECT count(*)::int AS n FROM forward_key')).rows[0].n === 0; i++) await new Promise((r) => setTimeout(r, 20));
      front.to(b.admin);
      browser = await chromium.launch({ channel: CHANNEL, args: ['--host-resolver-rules=MAP localhost 127.0.0.1'] });
      await fn({ browser, pool, a, b, front, issuer });
    } finally {
      await browser?.close();
      for (const r of made) {
        r.leader.close();
        await r.control.close(0);
        for (const p of r.pools) await p.end();
      }
    }
  });
}

/** The number of rows of a count query. */
const count = async (pool, sql, values) => (await pool.query(sql, values)).rows[0].n;

/** Whether a request with the context's cookies is sent to sign-in: the 303 to /console/login, not followed. */
async function asksToSignIn(context, url) {
  const r = await context.request.get(url, { maxRedirects: 0 });
  return r.status() === 303 && r.headers().location?.startsWith('/console/login?');
}

test('in Chromium, through the replica that does not lead: sign in, open the pages, make a token, end a session after its confirm page, sign out', { skip: browserSkip, timeout: 120_000 }, async () => {
  await withReplicas(async ({ browser, pool, a, b, front, issuer }) => {
    await pool.query(`INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-DEMO-01', 'finance', 'key-of-PC-DEMO-01', 'pending'),
      ('PC-DEMO-02', 'finance', 'key-of-PC-DEMO-02', 'active'), ('PC-DEMO-03', 'claims', 'key-of-PC-DEMO-03', 'active')`);
    // A run that waits for a machine of finance (none is online): a worker's connect with a client key, on A's service
    // listener (the replica that leads holds the line). The Pools table shows it.
    const demoKey = issueSecret('clientKey');
    await pool.query("INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, 'n8n-demo', '{finance}', 'test')", [demoKey.hash]);
    const { conn: waiting } = await openWebSocket(`${a.control.address('service')}/v1/connect?pool=finance&waitMs=600000`, {
      headers: { Authorization: `Bearer ${demoKey.secret}`, 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) }) },
    });
    waiting.start();
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const sent = [];
    page.on('request', (r) => {
      if (r.method() === 'POST') sent.push(`${new URL(r.url()).pathname}: Origin ${r.headers().origin ?? '(none)'}`);
    });
    const seen = [];
    page.on('response', (r) => {
      if (r.url().startsWith(`${front.origin}/console`) && r.headers()['content-type']?.startsWith('text/html')) seen.push(r);
    });
    const submit = async (button) => {
      const [r] = await Promise.all([page.waitForResponse((x) => x.request().method() === 'POST'), page.waitForNavigation({ waitUntil: 'load' }), button.click()]);
      assert.notEqual(r.status(), 403, `the console refused the form; the browser sent ${sent.at(-1)}. The page says: ${await page.locator('main').innerText()}`);
      return r;
    };
    const main = () => page.locator('main').innerText();

    // Sign in: B's address sends the browser to the provider and takes the callback; A runs both.
    await page.goto(`${front.origin}/console`);
    assert.equal(page.url(), `${front.origin}/console`);
    assert.match(await main(), /Signed in as\s+Ada Browser/);
    const cookie = (await context.cookies()).find((c) => c.name === SESSION_COOKIE);
    assert.deepEqual([cookie?.domain, cookie?.path, cookie?.secure, cookie?.httpOnly, cookie?.sameSite], ['localhost', '/', true, true, 'Lax'], 'the session cookie as the console sets it');
    assert.equal(await count(pool, "SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'console.sign-in'"), 1);
    await shot(page, '01-signed-in');

    // The pages.
    await page.goto(`${front.origin}/console/machines`);
    assert.match(await main(), /PC-DEMO-01[\s\S]*PC-DEMO-02|PC-DEMO-02[\s\S]*PC-DEMO-01/);
    // The Pools table above the machines: claims with its one machine offline, finance with the run that waits.
    const pools = await page.locator('main table').first().innerText();
    assert.match(pools, /Pools, by name: /);
    assert.match(pools, /Pool\s+Machines \(active\)\s+Online\s+Free\s+Runs waiting\s+Longest wait/);
    assert.match(pools, /claims\s+1\s+0\s+0\s+0\s+none\s+finance\s+1\s+0\s+0\s+1\s+\d+ (?:s|min)/);
    await shot(page, '02-machines');
    waiting.destroy();
    await page.goto(`${front.origin}/console/tokens`);
    assert.match(await page.locator('h1').innerText(), /Enrollment tokens/);
    await shot(page, '03-tokens');

    // A form whose answer shows a secret once: one token, in the database once; its reload makes none.
    await page.locator('form.make input[name="pool"]').fill('finance');
    const made = await submit(page.locator('form.make button[type="submit"]'));
    assert.equal(made.status(), 201);
    assert.match(await page.locator('output.secret').innerText(), /^rpa_et_[A-Za-z0-9_-]{43}$/);
    await shot(page, '04-token-made');
    assert.equal((await page.reload()).status(), 409, 'the reload is the same form again');
    assert.equal(await count(pool, "SELECT count(*)::int AS n FROM tokens WHERE pool = 'finance'"), 1, 'one token');

    // The Client keys page: a read-only key made with the form, shown once, and marked read-only in the list.
    await page.goto(`${front.origin}/console/client-keys`);
    assert.equal(await page.locator('label[for="read-only"]').innerText(), 'Read-only key');
    assert.equal(await page.locator('#read-only-help').innerText(), 'Reads the machines and capacity of its pools only (GET /v1/machines, GET /v1/pools): pools, no queues');
    await page.locator('form.make input[name="name"]').fill('scaler');
    await page.locator('form.make input[name="pools"]').fill('finance');
    await page.locator('form.make input[name="readOnly"]').check();
    await shot(page, '04b-read-only-key-form');
    const keyMade = await submit(page.locator('form.make button[type="submit"]'));
    assert.equal(keyMade.status(), 201);
    assert.match(await main(), /The read-only key scaler is made, for pools finance: it reads their machines and capacity and nothing else\./);
    assert.match(await page.locator('output.secret').innerText(), /^rpa_ck_[A-Za-z0-9_-]{43}@\S+$/);
    await shot(page, '04c-read-only-key-made');
    await page.goto(`${front.origin}/console/client-keys`);
    assert.match(await page.locator('tbody tr').filter({ hasText: 'scaler' }).innerText(), /finance\s+read-only/);
    await shot(page, '04d-client-keys');
    assert.deepEqual((await pool.query("SELECT pools, read_pools FROM client_keys WHERE name = 'scaler'")).rows, [{ pools: [], read_pools: ['finance'] }]);

    // A second person signs in (through B too), and Ada ends their session after the confirm page.
    issuer.user = BEA;
    const other = await browser.newContext({ ignoreHTTPSErrors: true });
    const bea = await other.newPage();
    await bea.goto(`${front.origin}/console`);
    assert.match(await bea.locator('main').innerText(), /Signed in as\s+Bea Viewer/);
    issuer.user = ADA;
    await page.goto(`${front.origin}/console/sessions`);
    assert.match(await main(), /Bea Viewer[\s\S]*Ada Browser|Ada Browser[\s\S]*Bea Viewer/);
    await shot(page, '05-sessions');
    await page.locator(`a[href="/console/sessions/end?subject=${BEA.sub}"]`).click();
    await page.waitForURL(`${front.origin}/console/sessions/end?subject=${BEA.sub}`);
    assert.match(await main(), /signs them out of 1 session/);
    await shot(page, '06-end-session-confirm');
    const ended = await submit(page.locator('form[action="/console/sessions/end"] button'));
    assert.equal(ended.status(), 200);
    assert.match(await main(), /1 session of Bea Viewer ended/);
    await shot(page, '07-session-ended');
    assert.equal(await count(pool, 'SELECT count(*)::int AS n FROM sessions WHERE subject = $1', [BEA.sub]), 0, 'her session row is gone');
    assert.equal(await count(pool, "SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'console.sessions-end'"), 1, 'ended once');
    assert.ok(await asksToSignIn(other, `${front.origin}/console`), 'her next page asks to sign in');
    await other.close();

    // RPA Control has no Queues page: its address is an unknown console page.
    assert.equal((await page.goto(`${front.origin}/console/queues`)).status(), 404);
    await page.goto(`${front.origin}/console`);
    assert.doesNotMatch(await page.locator('nav').innerText(), /Queues/, 'and no link to one');

    // Sign out: the session row is gone, and the next page asks to sign in.
    const out = await submit(page.locator('form[action="/console/logout"] button'));
    assert.equal(out.status(), 200);
    assert.equal(page.url(), `${front.origin}/console/logout`);
    assert.match(await page.locator('main').innerText(), /You are signed out/);
    await shot(page, '12-signed-out');
    assert.equal(await count(pool, 'SELECT count(*)::int AS n FROM sessions'), 0);
    assert.ok(!(await context.cookies()).some((c) => c.name === SESSION_COOKIE), 'no session cookie');
    assert.ok(await asksToSignIn(context, `${front.origin}/console/machines`), 'the next page asks to sign in');

    // A answered all of it over the hop, with the console's headers on every page; B still does not lead.
    assert.deepEqual([a.leader.isLeader(), b.leader.isLeader()], [true, false]);
    const ran = (r, path, status) => r.mem.entries().some((e) => e.msg === 'request' && e.path === path && e.status === status);
    assert.ok(ran(a, HOP_PATH, 200) && ran(a, '/console/callback', 303) && ran(a, '/console/logout', 303), 'A ran the sign-in and the sign-out, passed on by B');
    for (const r of seen) {
      const headers = await r.allHeaders();
      for (const [header, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(headers[header.toLowerCase()], value, `${new URL(r.url()).pathname}: ${header}`);
    }
    await context.close();
  });
});

test('in Chromium, through the replica of RPA Queue that does not lead: the Queues page, a queue\'s items in review, the page that says what each choice does, Mark it done', { skip: browserSkip, timeout: 120_000 }, async () => {
  await withReplicas(async ({ browser, pool, a, b, front }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const sent = [];
    page.on('request', (r) => {
      if (r.method() === 'POST') sent.push(`${new URL(r.url()).pathname}: Origin ${r.headers().origin ?? '(none)'}`);
    });
    const submit = async (button) => {
      const [r] = await Promise.all([page.waitForResponse((x) => x.request().method() === 'POST'), page.waitForNavigation({ waitUntil: 'load' }), button.click()]);
      assert.notEqual(r.status(), 403, `the console refused the form; the browser sent ${sent.at(-1)}. The page says: ${await page.locator('main').innerText()}`);
      return r;
    };
    const main = () => page.locator('main').innerText();
    await page.goto(`${front.origin}/console`);
    assert.match(await main(), /Signed in as\s+Ada Browser/);

    // The Queues page, a queue's items in review (one with a reference made of markup, shown as text), the page that
    // says what each choice does, and Mark it done.
    await makeQueues(pool, ['invoices', 'orders']);
    await pool.query(`INSERT INTO items (queue, reference, status, attempts, outcome, failure_kind, payload, created_at) VALUES
      ('invoices', 'INV-1001', 'review', 1, 'system', 'system', '{"demo":"payload"}', now() - interval '2 hours'),
      ('invoices', '<img src=x onerror=alert(1)>', 'review', 2, NULL, NULL, '{}', now() - interval '90 minutes'),
      ('invoices', 'INV-1003', 'new', 0, NULL, NULL, '{}', now() - interval '25 minutes'),
      ('invoices', 'INV-1004', 'new', 0, NULL, NULL, '{}', now() - interval '5 minutes'),
      ('invoices', 'INV-0999', 'done', 1, 'done', NULL, '{}', now() - interval '1 day'),
      ('orders', 'PO-77', 'new', 0, NULL, NULL, '{}', now() - interval '3 minutes')`);
    // One that its workflow deferred 30 times and then sent to review: nothing ran on its last try.
    await pool.query("INSERT INTO items (queue, reference, status, attempts, deferrals, outcome, payload, created_at) VALUES ('invoices', 'INV-1002', 'review', 0, 30, 'deferred', '{}', now() - interval '45 minutes')");
    await page.goto(`${front.origin}/console/queues`);
    assert.match(await main(), /invoices[\s\S]*orders/);
    await shot(page, '08-queues');
    await page.locator('a[href="/console/queues/review?queue=invoices"]').click();
    await page.waitForURL(`${front.origin}/console/queues/review?queue=invoices`);
    assert.match(await main(), /<img src=x onerror=alert\(1\)>/, 'the reference, as text');
    assert.equal(await page.locator('main img').count(), 0, 'no image from a reference');
    assert.match(await main(), /INV-1002[\s\S]*Deferred too often: nothing ran on its last try/, 'the deferred item with its reason');
    await shot(page, '09-queue-review');
    // The resolve page of the deferred item says that nothing ran, and does not warn of a second write.
    const deferred = (await pool.query("SELECT id::text AS id FROM items WHERE reference = 'INV-1002'")).rows[0].id;
    await page.goto(`${front.origin}/console/items/${deferred}/resolve`);
    assert.match(await main(), /deferred it 30 times because no machine or browser session was free/);
    assert.doesNotMatch(await main(), /may do that write twice/);
    await shot(page, '09b-resolve-deferred');
    await page.goto(`${front.origin}/console/queues/review?queue=invoices`);
    const first = (await pool.query("SELECT id::text AS id FROM items WHERE reference = 'INV-1001'")).rows[0].id;
    await page.locator(`a[href="/console/items/${first}/resolve"]`).click();
    await page.waitForURL(`${front.origin}/console/items/${first}/resolve`);
    assert.match(await main(), /may do that write twice/);
    assert.doesNotMatch(await main(), /payload/);
    await shot(page, '10-resolve-confirm');
    const resolved = await submit(page.locator('form[action$="/resolve"]:has(input[name="to"][value="done"]) button'));
    assert.equal(resolved.status(), 200);
    assert.match(await main(), /of invoices is done/);
    await shot(page, '11-resolved');
    const [resolve] = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.item.resolve'")).rows.map((r) => r.event);
    assert.deepEqual([resolve.actor, resolve.via, resolve.reason, resolve.to], [`user:${ADA.sub}`, 'console', 'console', 'done']);

    // A answered all of it over the hop; B still does not lead.
    assert.deepEqual([a.leader.isLeader(), b.leader.isLeader()], [true, false]);
    assert.ok(a.mem.entries().some((e) => e.msg === 'request' && e.path === HOP_PATH && e.status === 200), 'A ran it, passed on by B');
    await context.close();
  }, ROLES.queue);
});

test('in Chromium: a session made through the replica that does not lead holds when the other replica takes over, with no new sign-in', { skip: browserSkip, timeout: 120_000 }, async () => {
  await withReplicas(async ({ browser, pool, a, b, front }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(`${front.origin}/console`);
    assert.match(await page.locator('main').innerText(), /Signed in as\s+Ada Browser/);

    // A stops leading (a planned stop gives the lease up) and B takes over.
    await a.leader.release();
    await b.leader.tick();
    assert.deepEqual([a.leader.isLeader(), b.leader.isLeader()], [false, true], 'B leads, A does not');

    /** Opens a page: it is served at once, without a detour through sign-in. */
    const opens = async (path, text) => {
      const r = await page.goto(`${front.origin}${path}`);
      assert.equal(r.status(), 200, `${path}: ${await page.locator('main').innerText()}`);
      assert.equal(r.request().redirectedFrom(), null, `${path} came without a redirect`);
      assert.equal(page.url(), `${front.origin}${path}`);
      assert.match(await page.locator('main').innerText(), text);
    };
    // The address still at B, which now leads.
    await opens('/console/machines', /Machines/);
    // The address at A, which now passes the request on to B.
    front.to(a.admin);
    await opens('/console/sessions', /Ada Browser/);
    assert.ok(b.mem.entries().some((e) => e.msg === 'request' && e.path === HOP_PATH && e.status === 200), 'B ran it, passed on by A');
    assert.equal(await count(pool, "SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'console.sign-in'"), 1, 'one sign-in');
    assert.equal(await count(pool, 'SELECT count(*)::int AS n FROM sessions'), 1, 'one session');
    await context.close();
  });
});
