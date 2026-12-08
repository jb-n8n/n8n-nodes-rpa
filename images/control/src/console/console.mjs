// The admin console on the admin listener: sign-in with single sign-on, the session, the role check and CSRF
// protection, the home page, and the pages (pages/: Machines, Enrollment tokens, Client keys, Queues, Sessions; each file lists
// its paths and roles). The console exists only when single sign-on is configured
// (config.console, the OIDC_* settings and CONSOLE_URL); otherwise no /console path is registered and every one
// answers 404. It is never on the service listener (http.mjs keeps /console off it). Its title and texts name the
// product of the image (role.mjs: RPA Queue or RPA Control).
//
//   GET  /console              who is signed in, with which role, the pages, and a sign-out button (any role)
//   GET  /console/login        starts a sign-in (?return=<a /console path>) and sends the browser to the provider
//   GET  /console/callback     the redirect URI: completes the sign-in, makes the session, returns to the path
//   POST /console/logout       ends the session (CSRF token required) and answers with the signed-out page itself
//                              (it does not sign in again by itself)
//
// The two sign-in routes (SIGN_IN_PATHS) are the only paths of the console that answer without a session: they are the
// sign-in itself, which no credential can come before. What protects them: the sign-in cookie, from which the state,
// the nonce and the PKCE verifier are derived (oidc.mjs), and a limit per address on each. Every page carries the
// stylesheet in its head (html.mjs), so there is no stylesheet route, and an unknown console path without a session
// goes to sign-in like a known one (signed in, it is a page that says there is no such page).
//
// RPA Queue has no machine side: there is no Machines or Enrollment tokens page, no link to them and no line about
// machines waiting for approval; their paths are answered as any other unknown console path.
//
// RPA Control has no work queues: there is no Queues page and no link to it, and the Client keys page makes no key for
// queues; the Queues paths are answered as any other unknown console path.
//
// The pages register through route(method, path, { role }, handler) and get, in this order: a session (no session:
// a GET goes to sign-in and comes back, anything else answers 401), for any method but GET, HEAD and OPTIONS the
// CSRF check (csrf.mjs) on a form body of at most MAX_FORM_BYTES, then the role check (session.mjs CONSOLE_RIGHTS).
// A refused CSRF or role check answers 403 and is an audit event (console.refused). GET, HEAD and OPTIONS never change
// anything; the callback is the one GET that makes something (the session), and only for the browser that started
// the sign-in (oidc.mjs).
//
// Every answer of the console carries CONSOLE_HEADERS: a Content-Security-Policy that allows no script at all, no style
// but the one stylesheet (by its hash) and nothing from another origin, no framing, Cache-Control: no-store, no Referer. Every value written into a page is
// escaped (html.mjs). Audit events: console.sign-in, console.sign-in-refused, console.sign-out, console.refused (and
// the pages' actions write the admin API's events, via: console, and console.sessions-end). A
// refused sign-in without a verified user (everything but no_role and claim_overage, which come after a checked ID
// token) can be caused by anyone with a sign-in cookie from /console/login, as often as they like: it is counted and
// written as one event per reason per minute, so a flood of them cannot fill the outbox.
//
// The callback is limited per address (address-limit.mjs, by http.mjs addressBucket): after SIGN_IN_FAILURE_LIMIT
// refused callbacks without a verified user in SIGN_IN_FAILURE_WINDOW_MS, the address is answered 429 for the rest of
// the window before anything is checked or sent to the identity provider, so nobody can make RPA Control hammer the
// provider's token endpoint (a provider that throttles the client would lock real admins out). The start of a sign-in
// is limited the same way, counting every start: after SIGN_IN_START_LIMIT starts from one address in the same window,
// the next is answered 429 before the provider's configuration is read or discovered. The
// counts are this replica's own (only the replica that leads serves the console) and are not sign-in state: losing
// them on a restart loses nothing. A discovery of the provider that failed is not tried again for a few seconds
// (oidc.mjs DISCOVERY_RETRY_MS).
//
// A session cookie of the console's form that names no session is a refused credential (address-limit.mjs, the
// service's refusals): an address with too many recent refusals is answered 429 before its cookie is looked up,
// unless the cookie is one this replica accepted lately.
//
// Writes (the session, sign-out, the audit events in a transaction) go through the database handle the console is
// given: in the service, the leader's checked writes (leader.mjs fenced), so a replica that stopped leading meanwhile
// fails the write with not_leader, which the listener answers 503 like any request on a replica that does not lead.
import { recordEvent } from '../audit.mjs';
import { readBody, utf8 } from '../enroll.mjs';
import { createAddressLimit } from '../address-limit.mjs';
import { isSecret } from '../secrets.mjs';
import { SAFE_METHODS, csrfAllowed, csrfToken } from './csrf.mjs';
import { STYLE_SOURCE, html, renderPage } from './html.mjs';
import { SIGN_IN_COOKIE, SIGN_IN_MS, SignInRefused, VERIFIED_REASONS, createOidc, localReturnPath } from './oidc.mjs';
import { waitingLine } from './pages/machines.mjs';
import { consolePages } from './pages/pages.mjs';
import { ABSOLUTE_MS, CONSOLE_RIGHTS, SESSION_COOKIE, cookieValue, createSession, deleteSession, hasRole, hostCookie, loadSession } from './session.mjs';
import { IMAGE_ROLE } from '../role.mjs';

export { escapeHtml, html, htmlText, renderPage } from './html.mjs';

/** The console's sign-in: the only paths of the console that answer without a session. */
export const SIGN_IN_PATHS = Object.freeze(['/console/login', '/console/callback']);

/**
 * The headers of every console answer. Referrer-Policy is same-origin, not no-referrer: under no-referrer a browser
 * sends `Origin: null` with a form posted from the page, and csrf.mjs refuses that (it cannot tell it from a sandboxed
 * or opaque origin). same-origin sends the console's own origin to the console and nothing, not even the address, to
 * any other site.
 */
export const CONSOLE_HEADERS = Object.freeze({
  'Content-Security-Policy': `default-src 'none'; style-src ${STYLE_SOURCE}; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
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
/**
 * Sign-ins one address may start per window (the same window); more are answered 429. Above the callbacks' limit, so
 * that a person who retries a failing sign-in meets the callback's limit first, and a few people behind one address
 * can sign in at the same time.
 */
export const SIGN_IN_START_LIMIT = 30;
/** Addresses counted at once at most; past it, the oldest count is dropped. */
const SIGN_IN_FAILURE_ADDRESSES = 10_000;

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

/**
 * The answer of a console page to a request without a session (none, a malformed or unknown one, one that ended): a
 * GET, HEAD or OPTIONS goes to sign-in and comes back to the path; anything else is 401 with a page that says so. A
 * session cookie it sent is removed. The same answer on every replica: a replica that does not lead gives it itself
 * for a request it does not pass on (server.mjs).
 * @param {string} product the service's name (role.product)
 */
export function answerWithoutSession(req, res, product) {
  const cookies = cookieValue(req, SESSION_COOKIE) === undefined ? [] : [hostCookie(SESSION_COOKIE, '', 0)];
  if (SAFE_METHODS.includes(req.method)) return redirect(res, `/console/login?return=${encodeURIComponent(localReturnPath(req.url))}`, cookies);
  return send(res, 401, renderPage('Signed out', html`<p>Your session has ended. <a href="/console/login">Sign in again</a>.</p>`, { product }), { cookies });
}

/** Whether a request carries one session cookie of the form the console makes (not whether its session exists). */
export function hasSessionCookie(req) {
  const value = cookieValue(req, SESSION_COOKIE);
  return value !== undefined && isSecret('sessionCookie', value);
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
 *   audit: { emit: Function }, registry?: any, workerLeg?: any, queues?: any, now?: () => number,
 *   refusals?: ReturnType<typeof import('../address-limit.mjs').createRefusals> }} options refusals: the service's count of
 *   refused credentials per address, which a session cookie that names no session adds to; pool: where the console
 *   writes, the same handle as the admin API (in the service the leader's checked writes, leader.mjs fenced: query and
 *   connect); registry and workerLeg: the machine leg's registry and the worker leg, which the pages read live state
 *   from and whose connections an action ends (pages/pages.mjs; both undefined in RPA Queue); queues: the work queues
 *   (queues.mjs createQueues), whose resolve the Queues page calls (undefined in RPA Control: without them there is no
 *   Queues page). config.role: the image's when the config has none.
 */
export function consoleRoutes(admin, { pool, config, log, audit, registry, workerLeg, queues, now = Date.now, refusals }) {
  const settings = config.console;
  if (settings === undefined) return undefined;
  // The service the console belongs to: every page takes its name and its sections from here, never from the image.
  const role = config.role ?? IMAGE_ROLE;
  const machines = role.machines;
  // The Queues page and its links: RPA Queue's, with its work queues.
  const withQueues = role.workQueues && queues !== undefined;
  const PRODUCT = role.product;
  /** A page in the console's frame, named for this service. */
  const page = (title, body, options = {}) => renderPage(title, body, { ...options, product: PRODUCT });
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

  // Refused callbacks per address, and sign-ins started per address (address-limit.mjs).
  const counting = { windowMs: SIGN_IN_FAILURE_WINDOW_MS, addresses: SIGN_IN_FAILURE_ADDRESSES, now };
  const failures = createAddressLimit({ limit: SIGN_IN_FAILURE_LIMIT, ...counting });
  const starts = createAddressLimit({ limit: SIGN_IN_START_LIMIT, ...counting });
  /** The 429 of an address over a sign-in limit: the sign-in cookie removed, when to try again. */
  const tooMany = (res, wait, body) => send(res, 429, page('Too many attempts', body), { cookies: [clearSignIn], extra: { 'Retry-After': String(wait) } });

  function refused(session, reason, need, ctx, method) {
    audit.emit('console.refused', { actor: `user:${session.subject}`, user: userOf(session), reason, need, method, path: ctx.path, address: ctx.address });
  }

  /**
   * A console page behind sign-in: handler(req, res, ctx) runs with ctx.session ({ subject, name, role, csrf }),
   * ctx.form (the form body, for any method but GET, HEAD and OPTIONS), ctx.page(status, title, body) and
   * ctx.redirect(location).
   * @param {string} method
   * @param {string | { prefix: string }} path under /console
   * @param {{ role: 'viewer' | 'operator' | 'admin' }} access the least role the page needs (a person's role, not the
   *   service's: kept apart from `role` above under the name `access`)
   */
  function route(method, path, { role: access }, handler) {
    if (!['viewer', 'operator', 'admin'].includes(access)) throw new TypeError(`a console route needs a role, not ${access}`);
    admin.route(method, path, async (req, res, ctx) => {
      const presented = cookieValue(req, SESSION_COOKIE);
      // A cookie of the session's form is a credential: an address with too many recent refusals waits before it is
      // looked up, unless this replica accepted the cookie lately (address-limit.mjs).
      const formed = presented !== undefined && isSecret('sessionCookie', presented);
      const wait = formed ? refusals?.waitFor(ctx.address, presented) ?? 0 : 0;
      if (wait > 0) {
        return send(res, 429, page('Too many attempts', html`<p>Too many requests from your address were refused. Wait a minute, then try again.</p>`), {
          extra: { 'Retry-After': String(wait) },
        });
      }
      const found = await loadSession(pool, presented);
      const safeMethod = SAFE_METHODS.includes(req.method);
      if (found === undefined || found.ended) {
        if (formed) refusals?.refused(ctx.address, presented);
        return answerWithoutSession(req, res, PRODUCT);
      }
      refusals?.accepted(presented);
      const session = found;
      const shown = { ...userOf(session), csrf: csrfToken(session.secret) };
      const framed = (title, body) => page(title, body, { session: shown, machines, queues: withQueues });
      let form;
      if (!safeMethod) {
        form = await readForm(req);
        if (typeof form === 'number') return send(res, form, framed('Not accepted', html`<p>The console takes a form of at most 64 KiB here.</p>`));
        if (!csrfAllowed(req, form, session.secret, settings.url)) {
          refused(session, 'csrf', access, ctx, req.method);
          return send(res, 403, framed('Not allowed', html`<p class="problem">This request did not come from a console page, so nothing was changed. Go back to the <a href="/console">console</a> and try again.</p>`));
        }
      }
      /** The role check: true when the session has `needed`; else a refusal (403 page, console.refused) and false. */
      const allowed = (needed) => {
        if (hasRole(session.role, needed)) return true;
        refused(session, 'role', needed, ctx, req.method);
        send(res, 403, framed('Not allowed', html`<p class="problem">This needs the ${needed} role; you are signed in as ${session.role}. Nothing was changed.</p><p><a href="/console">Back to the console</a></p>`));
        return false;
      };
      if (!allowed(access)) return undefined;
      ctx.session = shown;
      /** A further role check for a route that serves actions of several roles (the route's own role is the least). */
      ctx.need = allowed;
      Object.defineProperty(ctx, 'secret', { value: session.secret, enumerable: false });
      ctx.form = form;
      /** A page in the console's frame; current: the section's path for the navigation. */
      ctx.page = (status, title, body, { current } = {}) => send(res, status, page(title, body, { session: shown, current, machines, queues: withQueues }));
      ctx.redirect = (location, cookies) => redirect(res, location, cookies);
      return handler(req, res, ctx);
    });
  }

  // ---- Sign-in

  admin.route('GET', '/console/login', async (req, res, ctx) => {
    // Every start counts: one address cannot make the service start sign-ins (or discover the provider) without end.
    const wait = starts.waitFor(ctx.address);
    if (wait > 0) {
      refusedSignIn(new SignInRefused('rate_limited'), ctx.address);
      return tooMany(res, wait, html`<p>Too many sign-ins were started from your address. Wait a minute, then <a href="/console/login">sign in again</a>.</p>`);
    }
    starts.note(ctx.address);
    let begun;
    try {
      begun = await oidc.begin(ctx.query.get('return') ?? undefined);
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      log.warn('console sign-in cannot start: the identity provider did not answer as expected', { reason: err.reason, error: err.fields.error });
      return send(res, 502, page('Sign-in is not available', html`<p>${PRODUCT} cannot reach the identity provider just now. Try again in a minute; if it goes on, tell whoever runs ${PRODUCT}.</p>`));
    }
    return redirect(res, begun.location, [hostCookie(SIGN_IN_COOKIE, begun.cookie, SIGN_IN_MS / 1000)]);
  });

  admin.route('GET', '/console/callback', async (req, res, ctx) => {
    if (req.method !== 'GET') return send(res, 405, page('Not accepted', html`<p>Open the console to sign in.</p>`));
    const wait = failures.waitFor(ctx.address);
    if (wait > 0) {
      refusedSignIn(new SignInRefused('rate_limited'), ctx.address);
      return tooMany(res, wait, html`<p>Too many sign-ins from your address did not complete. Wait a minute, then <a href="/console/login">sign in again</a>.</p>`);
    }
    let result;
    try {
      result = await oidc.complete(cookieValue(req, SIGN_IN_COOKIE), rawQuery(req.url));
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      refusedSignIn(err, ctx.address);
      if (!VERIFIED_REASONS.includes(err.reason)) failures.note(ctx.address);
      const again = html`<p><a href="/console/login">Sign in again</a>.</p>`;
      const cookies = [clearSignIn];
      if (VERIFIED_REASONS.includes(err.reason)) {
        const why = err.reason === 'claim_overage'
          ? html`<p>The identity provider sent a reference instead of your groups (it does so for accounts in very many groups), so ${PRODUCT} cannot read your role. Whoever runs ${PRODUCT} can give you an app role instead.</p>`
          : html`<p>Your account has no role for ${PRODUCT} (admin, operator or viewer). Ask whoever runs ${PRODUCT} to give you one.</p>`;
        return send(res, 403, page('No access', html`<p>You signed in as ${err.fields.user?.name}, but you have no access to ${PRODUCT}.</p>${why}`), { cookies });
      }
      if (err.reason === 'idp_unreachable') {
        return send(res, 502, page('Sign-in is not available', html`<p>${PRODUCT} cannot reach the identity provider just now.</p>${again}`), { cookies });
      }
      return send(res, 400, page('Sign-in did not complete', html`<p>The sign-in could not be completed: it took too long, was started in another browser, or the identity provider refused it.</p>${again}`), { cookies });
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
    // The signed-out page is this answer itself: no route shows it without a session.
    return send(res, 200, page('Signed out', html`<p>You are signed out of the ${PRODUCT} console.</p><p><a href="/console/login">Sign in</a></p>`), { cookies: [clearSession] });
  });

  // ---- Pages

  route('GET', '/console', { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const s = ctx.session;
    return ctx.page(200, 'Console', html`${machines ? await waitingLine(pool) : ''}<dl><dt>Signed in as</dt><dd>${s.name}</dd><dt>Role</dt><dd>${s.role}</dd></dl>
<ul>
${machines ? html`<li><a href="/console/machines">Machines</a>: which pool has machines free and runs waiting; approve, release and revoke machines, and see what they run.</li>
<li><a href="/console/tokens">Enrollment tokens</a>: make a token for new machines of a pool, or end one.</li>
` : ''}<li><a href="/console/client-keys">Client keys</a>: the keys n8n uses to reach ${PRODUCT}.</li>
${!withQueues ? '' : html`<li><a href="/console/queues">Queues</a>: the work queues, their items in each status, and the items in review.</li>
`}<li><a href="/console/sessions">Sessions</a>: who is signed in to the console.</li>
</ul>`);
  });

  consolePages({ route, pool, config, log, registry, workerLeg, queues, now });

  // Any other GET under /console: behind sign-in like every page (no session: to sign-in), then a page of its own that
  // says there is no such page, with the console's headers (other methods get the listener's 405).
  route('GET', { prefix: '/console/' }, { role: CONSOLE_RIGHTS.view }, (req, res, ctx) => ctx.page(404, 'Not found', html`<p>There is no such page. Go to the <a href="/console">console</a>.</p>`));

  return {
    route,
    /** The stop: the counted refusals are written. */
    async close() {
      await Promise.all([...counted.keys()].map((reason) => flushCounted(reason)));
    },
  };
}
