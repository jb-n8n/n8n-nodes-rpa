import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { Session } from '../browser/session.js';
import type { Masker } from '../secrets/mask.js';
import { isLoginPage, sensitiveParam } from '../steps/urls.js';
import type { PortalPolicy } from '../types.js';

export type SaveTrace = 'onFailure' | 'always' | 'never';

/** Whether a run that ended with `ok` keeps its trace under this mode (default 'onFailure'). */
export function wantTrace(mode: SaveTrace | undefined, ok: boolean): boolean {
  const m = mode ?? 'onFailure';
  return m === 'always' || (m === 'onFailure' && !ok);
}

/**
 * Header (and name/value pair) names whose values are removed: cookies, Authorization, and any custom auth header
 * (X-CSRF-Token, X-API-Key, x-amz-security-token, X-Auth-Token, a session id header, a client secret).
 */
const SECRET_NAME = /cookie|token|api[-_]?key|secret|session|csrf|xsrf|auth/i;
/** JSON keys whose string values are removed from every kept text (bodies, events): access_token, csrfToken, clientSecret, sessionKey. */
const SECRET_KEY = /token|secret|session|csrf|xsrf|api[-_]?key|password/i;
const BINARY_NAME = /\.(png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|zip|pdf)$/i;
const REMOVED = '[removed]';
const RAW_HEADER_NAMES = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);
// Header text anywhere in a line (e.g. inside a snapshot's HTML), up to end of line, '<' or a quote: Cookie, Authorization,
// and hyphenated header names with a secret word in them (X-API-Key, Set-Cookie, X-Auth-Token). A word such as "Author:"
// or "Session:" in page text is not a header.
const WORD = '(?:cookie|token|api[-_]?key|secret|session|csrf|xsrf|auth)';
const RAW_HEADER_LINE = new RegExp(
  `\\b((?:[a-z0-9]+-)+[a-z0-9]*${WORD}[a-z0-9]*(?:-[a-z0-9]+)*|[a-z0-9]*${WORD}[a-z0-9]*(?:-[a-z0-9]+)+|api-key|cookie|authorization)\\s*:[^\\r\\n<"']*`,
  'gi',
);
const RAW_JSON_PAIR = /\{"name":"((?:[^"\\]|\\.)*)","value":"(?:[^"\\]|\\.)*"\}/gi;
/** "key":"value" in any JSON text: a body the trace keeps, or an event line that did not parse. */
const RAW_JSON_STRING = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"(?:[^"\\]|\\.)*"/g;
/**
 * A parameter in a URL: in the query, the fragment or the path (Java's ;jsessionid=…). The value of a sensitive one
 * (token, code, session, sid, key, secret and the like: steps/urls.ts) is removed.
 */
const URL_PARAM = /([?&#;])([^=&#?;/\s"'<>\\]+)=([^&#?;\s"'<>\\]*)/g;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface BodyRef { _file?: string; _sha1?: string }
interface NetworkSnapshot {
  request?: { url?: string; method?: string; postData?: BodyRef & Record<string, unknown> };
  response?: { content?: BodyRef };
}

/** Any method other than GET/HEAD/OPTIONS, or a missing one (the bodies of all writes are removed). */
function isWrite(method: unknown): boolean {
  return !SAFE_METHODS.has(typeof method === 'string' ? method.toUpperCase() : '');
}

function parse(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Blanks secret headers, name/value pairs and JSON values, empties cookie lists and drops stored browser state anywhere in a parsed trace event. */
function scrubValue(v: unknown): unknown {
  if (typeof v === 'string') return scrubRaw(v);
  if (Array.isArray(v)) return v.map(scrubValue);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  if (typeof o.name === 'string' && 'value' in o && SECRET_NAME.test(o.name)) return { ...o, value: REMOVED };
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(o)) {
    if (k === 'storageState') continue;
    if (k === 'cookies' && Array.isArray(val)) { out[k] = []; continue; }
    if (typeof val === 'string' && (RAW_HEADER_NAMES.has(k.toLowerCase()) || SECRET_KEY.test(k))) { out[k] = REMOVED; continue; }
    out[k] = scrubValue(val);
  }
  return out;
}

function scrubRaw(text: string): string {
  return text
    .replace(RAW_HEADER_LINE, (_m, header: string) => `${header}: ${REMOVED}`)
    .replace(RAW_JSON_PAIR, (m, name: string) => (SECRET_NAME.test(name) ? `{"name":"${name}","value":"${REMOVED}"}` : m))
    .replace(RAW_JSON_STRING, (m, key: string, colon: string) => (RAW_HEADER_NAMES.has(key.toLowerCase()) || SECRET_KEY.test(key) ? `"${key}"${colon}"${REMOVED}"` : m))
    .replace(URL_PARAM, (m, sep: string, name: string, value: string) => {
      if (!sensitiveParam(name)) return m;
      // A query value may hold "/" (base64); a path parameter ends at the next path segment, which stays.
      const rest = sep === ';' && value.includes('/') ? value.slice(value.indexOf('/')) : '';
      return `${sep}${name}=${REMOVED}${rest}`;
    });
}

function scrubEventLine(line: string, policy: PortalPolicy): string {
  if (!line.trim()) return line;
  const event = parse(line);
  if (event === undefined) return scrubRaw(line);
  const req = (event as { snapshot?: NetworkSnapshot }).snapshot?.request;
  if (req?.url && isLoginPage(policy, req.url) && req.postData) req.postData = { text: REMOVED };
  else if (req && isWrite(req.method) && req.postData !== undefined) delete req.postData;
  // A write's answer (an OAuth token endpoint's access_token, a saved record) is dropped like a login page's.
  const content = (event as { snapshot?: NetworkSnapshot }).snapshot?.response?.content as (BodyRef & { text?: unknown }) | undefined;
  if (req && content && 'text' in content && (isWrite(req.method) || (req.url && isLoginPage(policy, req.url)))) content.text = REMOVED;
  return JSON.stringify(scrubValue(event));
}

/**
 * Removes credentials, cookies, auth headers (custom ones too), login bodies, the request and response bodies of all
 * writes, string values under token, secret and session keys in JSON, the values of sensitive URL parameters (query,
 * fragment, ;jsessionid=) and binary entries from a Playwright trace zip, and masks the rest.
 */
export function scrubTrace(raw: Buffer | Uint8Array, opts: { masker: Masker; policy: PortalPolicy }): Buffer {
  const files = unzipSync(new Uint8Array(raw));
  const isEvents = (name: string) => name.endsWith('.network') || name.endsWith('.trace');
  // Login pages and every other write lose their request and response bodies.
  const drop = new Set<string>();
  for (const [name, bytes] of Object.entries(files)) {
    if (!isEvents(name)) continue;
    for (const line of strFromU8(bytes).split('\n')) {
      const snap = (parse(line) as { snapshot?: NetworkSnapshot } | undefined)?.snapshot;
      const req = snap?.request;
      if (!req) continue;
      const login = !!req.url && isLoginPage(opts.policy, req.url);
      const refs = login || isWrite(req.method) ? [req.postData, snap?.response?.content] : [];
      for (const ref of refs) {
        if (ref?._file) drop.add(ref._file);
        if (ref?._sha1) drop.add(`resources/${ref._sha1}`);
      }
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const out: Zippable = {};
  for (const [name, bytes] of Object.entries(files)) {
    if (drop.has(name) || BINARY_NAME.test(name)) continue;
    let text: string;
    try { text = decoder.decode(bytes); } catch { continue; } // binary: dropped
    text = isEvents(name) ? text.split('\n').map((l) => scrubEventLine(l, opts.policy)).join('\n') : scrubRaw(text);
    out[name] = strToU8(opts.masker.mask(text));
  }
  return Buffer.from(zipSync(out));
}

/** Stops (or collects the saved) trace of a session and returns it scrubbed; undefined when tracing was off or the browser is gone. */
export async function stopTrace(session: Session, opts: { masker: Masker; policy: PortalPolicy }): Promise<Buffer | undefined> {
  const raw = await session.takeTrace();
  return raw ? scrubTrace(raw, opts) : undefined;
}
