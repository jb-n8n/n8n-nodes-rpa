// The admin console on the admin listener: sign-in with single sign-on, the session, the role check and CSRF
// protection, and the one page that shows who is signed in. The console exists only when single sign-on is configured
// (config.console, the RPA_CONTROL_OIDC_* settings and RPA_CONTROL_CONSOLE_URL); otherwise no /console path is
// registered and every one answers 404. It is never on the service listener (http.mjs keeps /console off it).
//
//   GET  /console              who is signed in, with which role, and a sign-out button (any role)
//   GET  /console/login        starts a sign-in (?return=<a /console path>) and sends the browser to the provider
//   GET  /console/callback     the redirect URI: completes the sign-in, makes the session, returns to the path
//   POST /console/logout       ends the session (CSRF token required)
//   GET  /console/signed-out   the page after sign-out (it does not sign in again by itself)
//   GET  /console/console.css  the stylesheet
//
// Later pages register through route(method, path, { role }, handler) and get, in this order: a session (no session:
// a GET goes to sign-in and comes back, anything else answers 401), for any method but GET, HEAD and OPTIONS the
// CSRF check (csrf.mjs) on a form body of at most MAX_FORM_BYTES, then the role check (session.mjs CONSOLE_RIGHTS).
// A refused CSRF or role check answers 403 and is an audit event (console.refused). GET, HEAD and OPTIONS never change
// anything; the callback is the one GET that makes something (the session), and only for the browser that started
// the sign-in (oidc.mjs).
//
// Every answer of the console carries CONSOLE_HEADERS: a Content-Security-Policy that allows no script at all and
// nothing from another origin, no framing, Cache-Control: no-store, no Referer. Every value written into a page is
// escaped (html``). Audit events: console.sign-in, console.sign-in-refused, console.sign-out, console.refused. A
// refused sign-in without a verified user (everything but no_role and claim_overage, which come after a checked ID
// token) can be caused by anyone with a sign-in cookie from /console/login, as often as they like: it is counted and
// written as one event per reason per minute, so a flood of them cannot fill the outbox.
//
// The callback is limited per address (http.mjs addressBucket): after SIGN_IN_FAILURE_LIMIT refused callbacks without
// a verified user in SIGN_IN_FAILURE_WINDOW_MS, the address is answered 429 for the rest of the window before anything
// is checked or sent to the identity provider, so nobody can make RPA Control hammer the provider's token endpoint
// (a provider that throttles the client would lock real admins out). The counts are this replica's own (only the
// replica that leads serves the console) and are not sign-in state: losing them on a restart loses nothing.
//
// Writes (the session, sign-out, the audit events in a transaction) go through the database handle the console is
// given: in the service, the leader's checked writes (leader.mjs fenced), so a replica that stopped leading meanwhile
// fails the write with not_leader, which the listener answers 503 like any request on a replica that does not lead.
import { recordEvent } from '../audit.mjs';
import { readBody, utf8 } from '../enroll.mjs';
import { addressBucket } from '../http.mjs';
import { SAFE_METHODS, csrfAllowed, csrfToken } from './csrf.mjs';
import { SIGN_IN_COOKIE, SIGN_IN_MS, SignInRefused, VERIFIED_REASONS, createOidc, localReturnPath } from './oidc.mjs';
import { ABSOLUTE_MS, CONSOLE_RIGHTS, SESSION_COOKIE, cookieValue, createSession, deleteSession, hasRole, hostCookie, loadSession } from './session.mjs';

/** The headers of every console answer. */
export const CONSOLE_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000',
});
/** The largest form a console page takes. */
export const MAX_FORM_BYTES = 64 * 1024;
/** Refused sign-ins without a verified user are written as one event per reason per this window. */
export const REFUSED_WINDOW_MS = 60_000;
/** Addresses, and provider error codes, one such event names at most. */
const REFUSED_ADDRESSES = 10;
/** Refused callbacks without a verified user one address may cause per window; more are answered 429. */
export const SIGN_IN_FAILURE_LIMIT = 10;
export const SIGN_IN_FAILURE_WINDOW_MS = 60_000;
/** Addresses counted at once at most; past it, the oldest count is dropped. */
const SIGN_IN_FAILURE_ADDRESSES = 10_000;

// ---- Escaping ----

const RAW = Symbol('html');
/** Text already safe for HTML (made by html``). */
const safe = (text) => ({ [RAW]: text });
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text escaped for an HTML element or a quoted attribute. */
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);
function render(v) {
  if (v === undefined || v === null || v === false) return '';
  if (Array.isArray(v)) return v.map(render).join('');
  if (typeof v === 'object' && Object.hasOwn(v, RAW)) return v[RAW];
  return escapeHtml(v);
}
/** The text of what html`` made (or of any value, escaped). */
export const htmlText = render;
/** A template tag: every value is escaped, except what html`` made (so templates nest). */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1];
  });
  return safe(out);
}

/** A whole page. */
export function renderPage(title, body) {
  return render(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - RPA Control</title>
<link rel="stylesheet" href="/console/console.css">
</head>
<body>
<header><strong>RPA Control</strong></header>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`);
}

const STYLESHEET = `body{font-family:system-ui,sans-serif;margin:0;color:#1d1d1f;background:#f6f6f7}
header{background:#1d1d1f;color:#fff;padding:.75rem 1.5rem}
main{max-width:48rem;margin:2rem auto;padding:0 1.5rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.5rem 1rem}
dt{font-weight:600}
button{font:inherit;padding:.4rem 1rem;cursor:pointer}
`;

// ---- Answers ----

function send(res, status, body, { type = 'text/html; charset=utf-8', cookies = [], extra = {} } = {}) {
  const bytes = Buffer.from(body, 'utf8');
  const headers = { ...extra, ...CONSOLE_HEADERS, 'Content-Type': type, 'Content-Length': bytes.length };
  if (cookies.length > 0) headers['Set-Cookie'] = cookies;
  res.writeHead(status, headers);
  res.end(bytes);
}

function redirect(res, location, cookies = []) {
  const headers = { ...CONSOLE_HEADERS, Location: location, 'Content-Length': 0 };
  if (cookies.length > 0) headers['Set-Cookie'] = cookies;
  res.writeHead(303, headers);
  res.end();
}

/** The raw query of a request target ('' when none). */
const rawQuery = (url) => {
  const q = url.indexOf('?');
  return q === -1 ? '' : url.slice(q + 1);
};

/** The request's form body: URLSearchParams, or a number (413 too large, 415 not a form). */
async function readForm(req) {
  const bytes = await readBody(req, MAX_FORM_BYTES);
  if (bytes === undefined) return 413;
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (bytes.length === 0) return new URLSearchParams();
  if (type !== 'application/x-www-form-urlencoded') return 415;
  const text = utf8(bytes);
  return text === undefined ? 415 : new URLSearchParams(text);
}

/** Runs fn(client) in a transaction. */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken ? true : undefined);
  }
}

const userOf = (s) => ({ subject: s.subject, name: s.name, role: s.role });

/**
 * Registers the console on the admin listener, when single sign-on is configured. Returns undefined when it is not
 * (nothing is registered), else { route, close }.
 * @param {{ route: Function }} admin the admin listener (http.mjs)
 * @param {{ pool: any, config: ReturnType<typeof import('../config.mjs').loadConfig>, log: any,
 *   audit: { emit: Function }, now?: () => number }} options pool: where the console writes, the same handle as the admin API (in the service the leader's checked writes, leader.mjs fenced: query and connect)
 */
export function consoleRoutes(admin, { pool, config, log, audit, now = Date.now }) {
  const settings = config.console;
  if (settings === undefined) return undefined;
  const oidc = createOidc({ settings, now });
  const clearSession = hostCookie(SESSION_COOKIE, '', 0);
  const clearSignIn = hostCookie(SIGN_IN_COOKIE, '', 0);

  // Refused sign-ins without a verified user: counted per reason, one event per window.
  const counted = new Map();
  function flushCounted(reason) {
    const c = counted.get(reason);
    if (c === undefined) return Promise.resolve();
    counted.delete(reason);
    clearTimeout(c.timer);
    return audit.emit('console.sign-in-refused', {
      actor: 'unknown',
      reason,
      count: c.count,
      addresses: [...c.addresses],
      ...(c.errors.size > 0 ? { errors: [...c.errors] } : {}),
      firstAt: new Date(c.firstAt).toISOString(),
      lastAt: new Date(c.lastAt).toISOString(),
    });
  }
  function refusedSignIn(err, address) {
    if (VERIFIED_REASONS.includes(err.reason)) {
      log.info('console sign-in refused', { reason: err.reason });
      const user = err.fields.user;
      audit.emit('console.sign-in-refused', { actor: `user:${user.subject}`, reason: err.reason, user, address });
      return;
    }
    // A 429 is not logged one by one either: the counted event says how many.
    if (err.reason !== 'rate_limited') log.info('console sign-in refused', { reason: err.reason, error: err.fields.error });
    const t = now();
    let c = counted.get(err.reason);
    if (c === undefined) {
      c = { count: 0, addresses: new Set(), errors: new Set(), firstAt: t, lastAt: t };
      c.timer = setTimeout(() => flushCounted(err.reason), REFUSED_WINDOW_MS);
      c.timer.unref?.();
      counted.set(err.reason, c);
    }
    c.count++;
    c.lastAt = t;
    if (c.addresses.size < REFUSED_ADDRESSES) c.addresses.add(address);
    if (err.fields.error !== undefined && c.errors.size < REFUSED_ADDRESSES) c.errors.add(err.fields.error);
  }

  // Refused callbacks per address (addressBucket): { count, until }, in the order they were first counted.
  const failures = new Map();
  /** The seconds until the address may try again, or 0 when it is under the limit. */
  function blockedFor(address) {
    const f = failures.get(addressBucket(address));
    const t = now();
    if (f === undefined || f.until <= t || f.count < SIGN_IN_FAILURE_LIMIT) return 0;
    return Math.max(1, Math.ceil((f.until - t) / 1000));
  }
  function noteFailure(address) {
    const key = addressBucket(address);
    const t = now();
    let f = failures.get(key);
    if (f === undefined || f.until <= t) {
      failures.delete(key);
      if (failures.size >= SIGN_IN_FAILURE_ADDRESSES) {
        for (const [k, v] of failures) if (v.until <= t) failures.delete(k);
        if (failures.size >= SIGN_IN_FAILURE_ADDRESSES) failures.delete(failures.keys().next().value);
      }
      f = { count: 0, until: t + SIGN_IN_FAILURE_WINDOW_MS };
      failures.set(key, f);
    }
    f.count++;
  }

  function refused(session, reason, need, ctx, method) {
    audit.emit('console.refused', { actor: `user:${session.subject}`, user: userOf(session), reason, need, method, path: ctx.path, address: ctx.address });
  }

  /**
   * A console page behind sign-in: handler(req, res, ctx) runs with ctx.session ({ subject, name, role, csrf }),
   * ctx.form (the form body, for any method but GET, HEAD and OPTIONS), ctx.page(status, title, body) and
   * ctx.redirect(location).
   * @param {string} method
   * @param {string | { prefix: string }} path under /console
   * @param {{ role: 'viewer' | 'operator' | 'admin' }} access the least role the page needs
   */
  function route(method, path, { role }, handler) {
    if (!['viewer', 'operator', 'admin'].includes(role)) throw new TypeError(`a console route needs a role, not ${role}`);
    admin.route(method, path, async (req, res, ctx) => {
      const presented = cookieValue(req, SESSION_COOKIE);
      const found = await loadSession(pool, presented);
      const safeMethod = SAFE_METHODS.includes(req.method);
      if (found === undefined || found.ended) {
        const cookies = presented === undefined ? [] : [clearSession];
        if (safeMethod) return redirect(res, `/console/login?return=${encodeURIComponent(localReturnPath(req.url))}`, cookies);
        return send(res, 401, renderPage('Signed out', html`<p>Your session has ended. <a href="/console/login">Sign in again</a>.</p>`), { cookies });
      }
      const session = found;
      let form;
      if (!safeMethod) {
        form = await readForm(req);
        if (typeof form === 'number') return send(res, form, renderPage('Not accepted', html`<p>The console takes a form of at most 64 KiB here.</p>`));
        if (!csrfAllowed(req, form, session.secret, settings.url)) {
          refused(session, 'csrf', role, ctx, req.method);
          return send(res, 403, renderPage('Not allowed', html`<p>This request did not come from a console page. Go back to the <a href="/console">console</a> and try again.</p>`));
        }
      }
      if (!hasRole(session.role, role)) {
        refused(session, 'role', role, ctx, req.method);
        return send(res, 403, renderPage('Not allowed', html`<p>This needs the ${role} role; you are signed in as ${session.role}.</p>`));
      }
      ctx.session = { ...userOf(session), csrf: csrfToken(session.secret) };
      Object.defineProperty(ctx, 'secret', { value: session.secret, enumerable: false });
      ctx.form = form;
      ctx.page = (status, title, body) => send(res, status, renderPage(title, body));
      ctx.redirect = (location, cookies) => redirect(res, location, cookies);
      return handler(req, res, ctx);
    });
  }

  // ---- Sign-in

  admin.route('GET', '/console/login', async (req, res, ctx) => {
    let begun;
    try {
      begun = await oidc.begin(ctx.query.get('return') ?? undefined);
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      log.warn('console sign-in cannot start: the identity provider did not answer as expected', { reason: err.reason, error: err.fields.error });
      return send(res, 502, renderPage('Sign-in is not available', html`<p>RPA Control cannot reach the identity provider just now. Try again in a minute; if it goes on, tell whoever runs RPA Control.</p>`));
    }
    return redirect(res, begun.location, [hostCookie(SIGN_IN_COOKIE, begun.cookie, SIGN_IN_MS / 1000)]);
  });

  admin.route('GET', '/console/callback', async (req, res, ctx) => {
    if (req.method !== 'GET') return send(res, 405, renderPage('Not accepted', html`<p>Open the console to sign in.</p>`));
    const wait = blockedFor(ctx.address);
    if (wait > 0) {
      refusedSignIn(new SignInRefused('rate_limited'), ctx.address);
      return send(res, 429, renderPage('Too many attempts', html`<p>Too many sign-ins from your address did not complete. Wait a minute, then <a href="/console/login">sign in again</a>.</p>`), {
        cookies: [clearSignIn], extra: { 'Retry-After': String(wait) },
      });
    }
    let result;
    try {
      result = await oidc.complete(cookieValue(req, SIGN_IN_COOKIE), rawQuery(req.url));
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      refusedSignIn(err, ctx.address);
      if (!VERIFIED_REASONS.includes(err.reason)) noteFailure(ctx.address);
      const again = html`<p><a href="/console/login">Sign in again</a>.</p>`;
      const cookies = [clearSignIn];
      if (VERIFIED_REASONS.includes(err.reason)) {
        const why = err.reason === 'claim_overage'
          ? html`<p>The identity provider sent a reference instead of your groups (it does so for accounts in very many groups), so RPA Control cannot read your role. Whoever runs RPA Control can give you an app role instead.</p>`
          : html`<p>Your account has no role for RPA Control (admin, operator or viewer). Ask whoever runs RPA Control to give you one.</p>`;
        return send(res, 403, renderPage('No access', html`<p>You signed in as ${err.fields.user?.name}, but you have no access to RPA Control.</p>${why}`), { cookies });
      }
      if (err.reason === 'idp_unreachable') {
        return send(res, 502, renderPage('Sign-in is not available', html`<p>RPA Control cannot reach the identity provider just now.</p>${again}`), { cookies });
      }
      return send(res, 400, renderPage('Sign-in did not complete', html`<p>The sign-in could not be completed: it took too long, was started in another browser, or the identity provider refused it.</p>${again}`), { cookies });
    }
    const { user, returnPath } = result;
    const secret = await inTransaction(pool, async (c) => {
      const made = await createSession(c, user, cookieValue(req, SESSION_COOKIE));
      await recordEvent(c, 'console.sign-in', { actor: `user:${user.subject}`, user: { subject: user.subject, name: user.name, role: user.role }, address: ctx.address });
      return made;
    });
    log.info('console sign-in', { role: user.role });
    return redirect(res, returnPath, [clearSignIn, hostCookie(SESSION_COOKIE, secret, ABSOLUTE_MS / 1000)]);
  });

  // ---- Sign-out

  route('POST', '/console/logout', { role: 'viewer' }, async (req, res, ctx) => {
    await inTransaction(pool, async (c) => {
      if (await deleteSession(c, ctx.secret)) await recordEvent(c, 'console.sign-out', { actor: `user:${ctx.session.subject}`, user: userOf(ctx.session), address: ctx.address });
    });
    return redirect(res, '/console/signed-out', [clearSession]);
  });

  admin.route('GET', '/console/signed-out', (req, res) => send(res, 200, renderPage('Signed out', html`<p>You are signed out of the RPA Control console.</p><p><a href="/console/login">Sign in</a></p>`)));

  // ---- Pages

  route('GET', '/console', { role: CONSOLE_RIGHTS.view }, (req, res, ctx) => {
    const s = ctx.session;
    return ctx.page(200, 'Console', html`<dl><dt>Signed in as</dt><dd>${s.name}</dd><dt>Role</dt><dd>${s.role}</dd></dl>
<form method="post" action="/console/logout"><input type="hidden" name="csrf" value="${s.csrf}"><button type="submit">Sign out</button></form>`);
  });

  admin.route('GET', '/console/console.css', (req, res) => send(res, 200, STYLESHEET, { type: 'text/css; charset=utf-8' }));

  // Any other GET under /console: a page of its own, with the console's headers (other methods get the listener's 405).
  admin.route('GET', { prefix: '/console/' }, (req, res) => send(res, 404, renderPage('Not found', html`<p>There is no such page. Go to the <a href="/console">console</a>.</p>`)));

  return {
    route,
    /** The stop: the counted refusals are written. */
    async close() {
      await Promise.all([...counted.keys()].map((reason) => flushCounted(reason)));
    },
  };
}
