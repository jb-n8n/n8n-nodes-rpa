// The console in a real browser. The other console tests send requests themselves, with the headers they choose; a
// browser chooses its own (Origin and Sec-Fetch-Site from the page's Referrer-Policy, the cookies by their attributes),
// and a form the console refuses in a browser works in every other test. So here Chromium signs in through the test's
// own OpenID provider (oidc-issuer.js) and sends one form of each kind against the console's real answers, behind a
// TLS front at the console's address: a button form (Approve), a form whose answer shows a secret once (Make token,
// and its reload, which the browser sends again and the console answers 409), and Sign out.
//
// Needs Postgres (RPA_CONTROL_TEST_DATABASE_URL) and a playwright-core (RPA_CONTROL_TEST_PLAYWRIGHT_CORE, the folder of
// the package), and is skipped, with a message, without either. RPA Control never depends on playwright-core: CI's
// control-db job installs the engine's (the lockfile's version) on its Postgres 17 leg only and points this variable
// at it. RPA_CONTROL_TEST_BROWSER_CHANNEL picks an installed browser (CI: chrome, the runner's own, so nothing is
// downloaded); without it playwright-core's own Chromium is used (`npx playwright install chromium`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { createServer } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createControl } from '../src/server.mjs';
import { CONSOLE_HEADERS } from '../src/console/console.mjs';
import { SESSION_COOKIE } from '../src/console/session.mjs';
import { dbSkip, withDatabase } from './helpers.js';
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
 * and its RPA_CONTROL_CONSOLE_URL are https): a byte pipe to `to()`'s address, as deploy/test/tls-front.mjs is.
 */
async function startFront() {
  const tls = testCertificate('localhost');
  let target;
  const server = createServer({ cert: tls.cert, key: tls.key, allowHalfOpen: true }, (client) => {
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
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    origin: `https://localhost:${server.address().port}`,
    to(base) {
      const u = new URL(base);
      target = { host: u.hostname, port: Number(u.port) };
    },
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections?.();
    }),
  };
}

test('in Chromium: sign in, approve a machine, make a token (its reload is refused with 409), sign out', { skip: browserSkip, timeout: 120_000 }, async () => {
  const { chromium } = await import(pathToFileURL(join(resolve(CORE), 'index.mjs')).href);
  const issuer = await startIssuer();
  after(() => issuer.close());
  const front = await startFront();
  after(() => front.close());
  const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, [SECRET_PATH]: issuer.clientSecret, [CA_PATH]: issuer.ca };
  const config = loadConfig(
    {
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
      RPA_CONTROL_OIDC_ISSUER: issuer.issuer,
      RPA_CONTROL_OIDC_CLIENT_ID: issuer.clientId,
      RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: SECRET_PATH,
      RPA_CONTROL_OIDC_CA_FILE: CA_PATH,
      RPA_CONTROL_CONSOLE_URL: front.origin,
    },
    { readFile: (path) => (Object.hasOwn(files, path) ? files[path] : assert.fail(`no file ${path}`)) },
  );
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
      assert.equal(out.status(), 303);
      assert.equal(page.url(), `${front.origin}/console/signed-out`);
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
