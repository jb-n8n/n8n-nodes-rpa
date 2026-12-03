// The console's protection against cross-site requests. Every request that may change something (any method but GET,
// HEAD and OPTIONS, which never change anything in the console) must carry the session's CSRF token, as the form field
// `csrf` or the header X-CSRF-Token. The token is derived from the session's own secret (an HMAC with a fixed label),
// so it is never stored, is the same for the whole session, and changes with every sign-in; the session secret cannot
// be worked back from it. Besides the token, a request a browser marks as coming from another site (Sec-Fetch-Site:
// cross-site, or an Origin that is not the console's) is refused, whatever it carries. `Origin: null` is refused too:
// a sandboxed frame, a data: or file: page and a redirect across origins all send it, so it says nothing about where
// the request came from. The console's pages send Referrer-Policy: same-origin, under which a browser sends the real
// origin with a form (under no-referrer it would send null).
import { createHmac, timingSafeEqual } from 'node:crypto';

/** The methods that never change anything in the console. */
export const SAFE_METHODS = Object.freeze(['GET', 'HEAD', 'OPTIONS']);

const LABEL = 'rpa-console csrf v1';

/** The CSRF token of a session: base64url of HMAC-SHA256(session secret, label), 43 characters. */
export function csrfToken(sessionSecret) {
  return createHmac('sha256', sessionSecret).update(LABEL).digest('base64url');
}

/** Whether `presented` is the session's CSRF token, compared in constant time. */
export function csrfMatches(sessionSecret, presented) {
  if (typeof presented !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(presented)) return false;
  return timingSafeEqual(Buffer.from(csrfToken(sessionSecret)), Buffer.from(presented));
}

/** The one value of a header (undefined when absent or sent more than once). */
function single(req, name) {
  let found;
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) {
      count++;
      found = req.rawHeaders[i + 1];
    }
  }
  return count === 1 ? found : undefined;
}

/**
 * Whether a state-changing request may go on: it does not come from another site by what the browser says, and it
 * carries the session's token (form field `csrf`, or the X-CSRF-Token header).
 * @param {import('node:http').IncomingMessage} req
 * @param {URLSearchParams | undefined} form the request's form body
 * @param {string} sessionSecret
 * @param {string} consoleOrigin the console's origin (RPA_CONTROL_CONSOLE_URL)
 */
export function csrfAllowed(req, form, sessionSecret, consoleOrigin) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== consoleOrigin) return false;
  const fromForm = form?.getAll('csrf') ?? [];
  const header = single(req, 'x-csrf-token');
  const presented = fromForm.length === 1 ? fromForm[0] : fromForm.length === 0 ? header : undefined;
  return csrfMatches(sessionSecret, presented);
}
