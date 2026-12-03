// A small OpenID Connect provider for the console's tests: discovery, an authorization endpoint that signs in whichever
// user the test names (no login form), a token endpoint that checks the client secret, the code (once), the redirect
// URI and the PKCE verifier, and a JWK set. HTTPS with a self-signed certificate for 127.0.0.1 (the test passes it to
// RPA Control as its CA file). The ID token can be spoiled on purpose (tamper) to test RPA Control's checks. Test
// material only: the client secret and keys are made per run.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:https';
import { testCertificate } from './tls-helpers.js';

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** A signed JWT (RS256 unless alg says otherwise; 'none' is unsigned). */
export function signJwt(payload, { privateKey, kid, alg = 'RS256' }) {
  const head = b64({ alg, kid, typ: 'JWT' });
  const body = b64(payload);
  if (alg === 'none') return `${head}.${body}.`;
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * Starts the provider. issuer.user is who the next sign-in is (claims besides iss, aud, exp, iat, nonce; sub
 * required); issuer.tamper spoils the next ID token: { aud, iss, exp, nonce, foreignKey, alg, plainHttpJwks }.
 * issuer.calls lists the paths RPA Control called (method and path), issuer.authorize(url) answers a browser's visit to
 * the authorization endpoint with the redirect it would get.
 */
export async function startIssuer({ clientId = 'rpa-console', clientSecret = randomBytes(24).toString('base64url') } = {}) {
  const tls = testCertificate('localhost');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const codes = new Map();
  const state = { user: { sub: 'user-1', name: 'Ada Admin', roles: ['admin'] }, tamper: {}, error: undefined, calls: [], metadata: {}, issued: [] };
  let issuer;

  const server = createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    const url = new URL(req.url, issuer);
    state.calls.push(`${req.method} ${url.pathname}`);
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/realm/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: state.tamper.plainHttpJwks ? `http://127.0.0.1:1/jwks` : `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        ...state.metadata,
      });
    }
    // A real browser's visit (console-browser.test.js): the same answer as authorize(), as a redirect.
    if (url.pathname === '/realm/authorize' && req.method === 'GET') {
      let location;
      try {
        location = provider.authorize(url.href);
      } catch (err) {
        return json(400, { error: 'invalid_request', error_description: err.message });
      }
      res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/realm/jwks') {
      return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/realm/token' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        let id = form.get('client_id');
        let secret = form.get('client_secret');
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
        if (basic) [id, secret] = Buffer.from(basic[1], 'base64').toString('utf8').split(':').map(decodeURIComponent);
        if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client' });
        if (form.get('grant_type') !== 'authorization_code') return json(400, { error: 'unsupported_grant_type' });
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        if (!grant || grant.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
        const t = state.tamper;
        state.tamper = {};
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: t.iss ?? issuer,
          aud: t.aud ?? clientId,
          iat: now,
          exp: t.exp ?? now + 300,
          nonce: t.nonce ?? grant.nonce,
          ...grant.user,
        };
        const idToken = signJwt(claims, { privateKey: t.foreignKey ? foreign.privateKey : privateKey, kid, alg: t.alg });
        const accessToken = randomBytes(16).toString('hex');
        state.issued.push(idToken, accessToken, form.get('code_verifier'));
        return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
      });
      return undefined;
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `https://127.0.0.1:${server.address().port}/realm`;

  const provider = {
    issuer,
    clientId,
    clientSecret,
    ca: tls.cert,
    get calls() {
      return state.calls;
    },
    /** Every code, ID token, access token and PKCE verifier it handed out or received: none may reach a log or an event. */
    get issued() {
      return state.issued;
    },
    set user(u) {
      state.user = u;
    },
    set tamper(t) {
      state.tamper = t;
    },
    /** Extra fields of the discovery document. */
    set metadata(m) {
      state.metadata = m;
    },
    /** The next visit to the authorization endpoint answers with this OAuth error instead of a code. */
    set error(e) {
      state.error = e;
    },
    /** What a browser that visits `location` (the authorization endpoint) is sent to: the redirect URI with a code. */
    authorize(location) {
      const u = new URL(location);
      if (`${u.origin}${u.pathname}` !== `${issuer}/authorize`) throw new Error(`not the authorization endpoint: ${u.origin}${u.pathname}`);
      const q = u.searchParams;
      if (q.get('client_id') !== clientId || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('scope')?.split(' ').includes('openid')) {
        throw new Error('an authorization request this provider does not take');
      }
      const back = new URL(q.get('redirect_uri'));
      if (state.error) {
        back.searchParams.set('error', state.error);
        state.error = undefined;
      } else {
        const code = randomBytes(16).toString('base64url');
        codes.set(code, { redirectUri: q.get('redirect_uri'), challenge: q.get('code_challenge'), nonce: q.get('nonce'), user: state.user });
        state.issued.push(code);
        back.searchParams.set('code', code);
      }
      back.searchParams.set('state', q.get('state'));
      return back.href;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
  return provider;
}
