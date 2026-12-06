// Sign-in to the console with OpenID Connect: the authorization code flow with PKCE, through openid-client.
//
// The identity provider is found by discovery from RPA_CONTROL_OIDC_ISSUER (its /.well-known/openid-configuration),
// whose `issuer` must be exactly the configured one; one discovery at a time, and one that failed is not tried again
// for DISCOVERY_RETRY_MS. RPA Control then calls only what that document names: the token
// endpoint and the JWK set (the browser goes to the authorization endpoint). Every call is HTTPS with the certificate
// checked against the public CAs and RPA_CONTROL_OIDC_CA_FILE; there is no way to turn the check off, and a call to any
// other address, or a redirect, is refused. The ID token's signature (against the provider's published keys), issuer,
// audience, expiry and nonce are checked, and the PKCE verifier proves to the provider that the code is redeemed by
// whoever started the sign-in. The client authenticates with its secret (client_secret_post).
//
// A sign-in in progress is held in no process's memory and in no database row: the browser holds it, in the cookie
// __Host-rpa_console_signin (HttpOnly, Secure, SameSite=Lax, Path=/, 10 minutes), as 32 random bytes, the time it
// started and the local path to return to. The state, the nonce and the PKCE verifier are hashes of that whole value
// under different labels, so each is unpredictable, and the state the provider sends back proves that the cookie's
// time and return path are the ones the sign-in started with. A callback is accepted only with that cookie, in the
// browser that started the sign-in, within 10 minutes; so it completes on whichever replica it reaches, also after a
// failover. A code is redeemed once (the provider refuses a second use), and the cookie is removed at the callback.
//
// The user's role comes from one claim of the ID token (RPA_CONTROL_OIDC_ROLES_CLAIM, default `roles`: Entra ID's app
// roles), a string or a list of strings, read through RPA_CONTROL_OIDC_ROLE_MAP when it is set. The highest role named
// counts. None: the sign-in is refused and no session is made.
//
// Nothing secret leaves this module in a log line, an error page or an audit event: not the client secret, a code, a
// token, the verifier or the cookie. Errors are reported by a reason of this module and the library's error code.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import * as client from 'openid-client';
import { CONSOLE_ROLES } from '../config.mjs';
import { IMAGE_ROLE } from '../role.mjs';

/** The sign-in cookie. */
export const SIGN_IN_COOKIE = '__Host-rpa_console_signin';
/** A sign-in must come back from the identity provider within this long. */
export const SIGN_IN_MS = 10 * 60 * 1000;
/** The discovered configuration is used for this long, then discovered again. */
export const DISCOVERY_MS = 60 * 60 * 1000;
/**
 * A discovery that failed is not tried again within this long: a sign-in in that time is refused with the same reason
 * at once, so callers without a session cannot make RPA Control call the identity provider more often than this.
 */
export const DISCOVERY_RETRY_MS = 5_000;
/** Each call to the identity provider: no answer within this is a failure. */
export const IDP_TIMEOUT_MS = 10_000;
/** The largest answer read from the identity provider. */
export const MAX_IDP_ANSWER_BYTES = 1024 * 1024;
/** The scopes asked for: the ID token and the user's name for the page. */
export const SCOPES = 'openid profile email';

/** Why a sign-in was refused (the `reason` of a console.sign-in-refused event). */
export class SignInRefused extends Error {
  /**
   * @param {string} reason no_sign_in, expired, state_mismatch, idp_error, idp_unreachable, token_invalid, no_role,
   *   claim_overage; rate_limited (console.mjs: too many refused callbacks from the address)
   * @param {Record<string, unknown>} [fields] what may be recorded: error (a code), user ({ subject, name })
   */
  constructor(reason, fields = {}) {
    super(reason);
    this.name = 'SignInRefused';
    this.reason = reason;
    this.fields = fields;
  }
}

/**
 * The reasons that come after a checked ID token, so with a user behind them: written one by one. Every other refusal
 * has no verified user (anyone can cause it, as often as they like) and is counted instead.
 */
export const VERIFIED_REASONS = Object.freeze(['no_role', 'claim_overage']);

// ---- The return path ----

const RETURN_PATH = /^\/console(?:\/[A-Za-z0-9._~-]+)*\/?(?:\?[A-Za-z0-9._~=&%-]{0,512})?$/;
/** Where to go after sign-in when nothing (or nothing local to the console) was asked for. */
export const DEFAULT_RETURN = '/console';

/** A path of the console to return to after sign-in, or DEFAULT_RETURN: never another host, scheme or a dot segment. */
export function localReturnPath(text) {
  if (typeof text !== 'string' || text.length > 1024 || !RETURN_PATH.test(text)) return DEFAULT_RETURN;
  if (text.split('?')[0].split('/').some((s) => s === '.' || s === '..')) return DEFAULT_RETURN;
  return text;
}

// ---- The sign-in cookie and what is derived from it ----

const derive = (label, cookie) => createHash('sha256').update(`rpa-console ${label} v1\n${cookie}`).digest('base64url');

/** A new sign-in cookie value: random.startedAtSeconds.returnPath(base64url). */
export function newSignIn(returnPath, now = Date.now()) {
  return `${randomBytes(32).toString('base64url')}.${Math.floor(now / 1000)}.${Buffer.from(localReturnPath(returnPath)).toString('base64url')}`;
}

/** The state, nonce and PKCE verifier of a sign-in cookie value. */
export function signInSecrets(cookie) {
  return { state: derive('state', cookie), nonce: derive('nonce', cookie), verifier: derive('pkce', cookie) };
}

/** A sign-in cookie value read back: { startedAt (ms), returnPath }, or undefined when it is not one. */
export function parseSignIn(cookie) {
  const m = /^([A-Za-z0-9_-]{43})\.([0-9]{1,12})\.([A-Za-z0-9_-]{1,1400})$/.exec(typeof cookie === 'string' ? cookie : '');
  if (!m) return undefined;
  return { startedAt: Number(m[2]) * 1000, returnPath: localReturnPath(Buffer.from(m[3], 'base64url').toString('utf8')) };
}

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---- HTTPS to the identity provider ----

/** An error of a call to the identity provider, with a code only. */
const callError = (code) => Object.assign(new Error(`the identity provider could not be reached (${code})`), { code, unreachable: true });

/**
 * The fetch openid-client uses: HTTPS only, the certificate checked against the public CAs and `ca`, TLS 1.2 or later,
 * no redirect followed, at most MAX_IDP_ANSWER_BYTES read, IDP_TIMEOUT_MS per call, and only to the addresses
 * allowed() accepts.
 * @param {{ ca?: string, allowed: (url: URL) => boolean }} options
 */
export function idpFetch({ ca, allowed }) {
  return (input, init = {}) =>
    new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(String(input));
      } catch {
        reject(callError('EINVALIDURL'));
        return;
      }
      if (url.protocol !== 'https:') {
        reject(callError('ENOTHTTPS'));
        return;
      }
      if (!allowed(url)) {
        reject(callError('ENOTDISCOVERED'));
        return;
      }
      const body = init.body === undefined || init.body === null ? undefined : Buffer.from(String(init.body), 'utf8');
      const headers = { ...Object.fromEntries(new Headers(init.headers ?? {}).entries()), 'user-agent': IMAGE_ROLE.auditSource };
      if (body !== undefined) headers['content-length'] = String(body.length);
      const req = httpsRequest(url, {
        method: init.method ?? 'GET',
        headers,
        ...(ca !== undefined ? { ca: [...rootCertificates, ca] } : {}),
        minVersion: 'TLSv1.2',
      });
      const timer = setTimeout(() => req.destroy(callError('ETIMEDOUT')), IDP_TIMEOUT_MS);
      const abort = () => req.destroy(callError('ETIMEDOUT'));
      init.signal?.addEventListener?.('abort', abort, { once: true });
      req.on('response', (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_IDP_ANSWER_BYTES) req.destroy(callError('EFBIG'));
          else chunks.push(chunk);
        });
        res.on('error', () => {});
        res.on('end', () => {
          clearTimeout(timer);
          const answerHeaders = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            try {
              answerHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
            } catch {
              // a header the Fetch API cannot hold is dropped
            }
          }
          const status = res.statusCode ?? 502;
          const noBody = status === 204 || status === 304 || (status >= 100 && status < 200);
          resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, headers: answerHeaders }));
        });
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(typeof err?.code === 'string' ? callError(err.code) : callError('ECONNECTION'));
      });
      req.end(body);
    });
}

// ---- Roles ----

/**
 * The role a set of ID token claims gives: the highest one named, or undefined. `settings` as config.console.
 * @returns {{ role?: string, overage: boolean }} overage: the claim is absent because the provider sent a reference
 *   instead (Entra ID past 200 groups)
 */
export function roleOf(claims, settings) {
  const raw = claims?.[settings.rolesClaim];
  const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((v) => typeof v === 'string') : [];
  const roles = new Set();
  for (const v of values) {
    if (settings.roleMap) for (const r of settings.roleMap[v] ?? []) roles.add(r);
    else if (CONSOLE_ROLES.includes(v)) roles.add(v);
  }
  const role = [...CONSOLE_ROLES].reverse().find((r) => roles.has(r));
  const overage = raw === undefined && claims?._claim_names !== null && typeof claims?._claim_names === 'object' && Object.hasOwn(claims._claim_names, settings.rolesClaim);
  return { role, overage };
}

/** A code of an error, safe to record: an OAuth error code or a library code, never a message. */
function errorCodeOf(err) {
  const code = typeof err?.error === 'string' ? err.error : typeof err?.code === 'string' ? err.code : typeof err?.cause?.code === 'string' ? err.cause.code : 'error';
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : 'error';
}

/** Whether an error is a failure to reach the provider (no answer, a TLS refusal, a timeout), rather than an answer from it. */
const unreachable = (err) => err?.unreachable === true || err?.cause?.unreachable === true;

/**
 * The console's OpenID Connect client.
 * @param {{ settings: NonNullable<ReturnType<typeof import('../config.mjs').loadConfig>['console']>, now?: () => number }} options
 */
export function createOidc({ settings, now = Date.now }) {
  let discovered;
  let discoveredAt = -Infinity;
  /** The last failed discovery: { at, refusal }, until one succeeds. */
  let failed;
  /** The discovery in progress, which every sign-in that needs one waits for. */
  let pending;
  /** The addresses RPA Control may call: the discovery document, then the endpoints it names. */
  let endpoints = new Set();
  const discoveryUrl = new URL(`${settings.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`).href;
  const fetchFn = idpFetch({ ca: settings.ca, allowed: (url) => url.href === discoveryUrl || endpoints.has(url.href) });

  /**
   * The provider's configuration, discovered at first use and again after DISCOVERY_MS; one discovery at a time, and
   * none within DISCOVERY_RETRY_MS of one that failed (its refusal is thrown again).
   */
  async function configuration() {
    if (discovered !== undefined && now() - discoveredAt < DISCOVERY_MS) return discovered;
    if (failed !== undefined && now() - failed.at < DISCOVERY_RETRY_MS) throw failed.refusal;
    pending ??= discover().then(
      (config) => {
        pending = undefined;
        failed = undefined;
        return config;
      },
      (err) => {
        pending = undefined;
        if (err instanceof SignInRefused) failed = { at: now(), refusal: err };
        throw err;
      },
    );
    return pending;
  }

  async function discover() {
    let config;
    try {
      config = await client.discovery(new URL(settings.issuer), settings.clientId, settings.clientSecret, client.ClientSecretPost(settings.clientSecret), {
        [client.customFetch]: fetchFn,
        timeout: IDP_TIMEOUT_MS / 1000,
        execute: [client.enableNonRepudiationChecks],
      });
    } catch (err) {
      throw new SignInRefused(unreachable(err) ? 'idp_unreachable' : 'idp_error', { error: errorCodeOf(err) });
    }
    const meta = config.serverMetadata();
    const named = [meta.token_endpoint, meta.jwks_uri, meta.authorization_endpoint];
    if (!named.every((u) => typeof u === 'string' && u.startsWith('https://'))) {
      throw new SignInRefused('idp_error', { error: 'endpoint_not_https' });
    }
    endpoints = new Set([new URL(meta.token_endpoint).href, new URL(meta.jwks_uri).href]);
    discovered = config;
    discoveredAt = now();
    return config;
  }

  return {
    /**
     * Starts a sign-in: the cookie to set and the identity provider's address to send the browser to.
     * @returns {Promise<{ cookie: string, location: string }>}
     */
    async begin(returnPath) {
      const config = await configuration();
      const cookie = newSignIn(returnPath, now());
      const { state, nonce, verifier } = signInSecrets(cookie);
      const location = client.buildAuthorizationUrl(config, {
        redirect_uri: settings.redirectUri,
        scope: SCOPES,
        response_type: 'code',
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
      });
      return { cookie, location: location.href };
    },

    /**
     * Completes a sign-in at the callback: checks the cookie, the state, redeems the code and checks the ID token.
     * Resolves to { user: { subject, name, role, issuer }, returnPath }; throws SignInRefused.
     * @param {string | undefined} cookie the sign-in cookie's value
     * @param {string} rawQuery the callback's query as received
     */
    async complete(cookie, rawQuery) {
      const started = parseSignIn(cookie);
      if (started === undefined) throw new SignInRefused('no_sign_in');
      const age = now() - started.startedAt;
      if (!(age >= -60_000 && age <= SIGN_IN_MS)) throw new SignInRefused('expired');
      const query = new URLSearchParams(rawQuery);
      const { state, nonce, verifier } = signInSecrets(cookie);
      if (query.getAll('state').length !== 1 || !same(query.get('state'), state)) throw new SignInRefused('state_mismatch');
      if (query.has('error')) throw new SignInRefused('idp_error', { error: errorCodeOf({ error: query.get('error') }) });
      const config = await configuration();
      let claims;
      try {
        const tokens = await client.authorizationCodeGrant(config, new URL(`${settings.redirectUri}?${rawQuery}`), {
          pkceCodeVerifier: verifier,
          expectedState: state,
          expectedNonce: nonce,
          idTokenExpected: true,
        });
        claims = tokens.claims();
      } catch (err) {
        throw new SignInRefused(unreachable(err) ? 'idp_unreachable' : 'token_invalid', { error: errorCodeOf(err) });
      }
      if (claims === undefined || typeof claims.sub !== 'string' || claims.sub.length < 1 || claims.sub.length > 512) {
        throw new SignInRefused('token_invalid', { error: 'no_subject' });
      }
      const nameClaim = [claims.name, claims.preferred_username, claims.email].find((v) => typeof v === 'string' && v.trim() !== '');
      const name = (nameClaim ?? claims.sub).slice(0, 256);
      const { role, overage } = roleOf(claims, settings);
      if (role === undefined) throw new SignInRefused(overage ? 'claim_overage' : 'no_role', { user: { subject: claims.sub, name } });
      return { user: { subject: claims.sub, name, role, issuer: claims.iss }, returnPath: started.returnPath };
    },
  };
}
