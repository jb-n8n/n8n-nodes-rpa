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
 * (X-CSRF-Token, X-API-Key, x-amz-security-token, X-Auth-Token, a session id header, a client secret, a password or
 * one-time code).
 */
const SECRET_NAME = /cookie|token|api[-_]?key|secret|session|csrf|xsrf|auth|password|passwd|pwd|otp/i;
/** JSON keys whose values (of any type) are removed from every kept text (bodies, events): access_token, csrfToken, clientSecret, sessionKey. */
const SECRET_KEY = /token|secret|session|csrf|xsrf|api[-_]?key|password/i;
const BINARY_NAME = /\.(png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|zip|pdf)$/i;
const REMOVED = '[removed]';
const RAW_HEADER_NAMES = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'api-key']);
/**
 * A hyphenated word anywhere in a line (e.g. inside a snapshot's HTML): letters or digits, joined by '-'. A match is the
 * whole word, and the next search starts after it, so the scan is linear however long the word or its parts are.
 */
const HEADER_WORD = /[a-z0-9]+(?:-[a-z0-9]+)*/gi;
/** The colon after a header name, read right after the word. */
const HEADER_COLON = /[ \t]*:/y;
/** Where a raw header value ends: end of line, '<' or a quote. */
const HEADER_VALUE_END = /[\r\n<"']/g;
/** Cookie, Authorization and hyphenated names with a secret word (X-API-Key, X-Auth-Token). "Author:" or "Session:" in page text is not a header. */
const secretHeader = (name: string) => RAW_HEADER_NAMES.has(name.toLowerCase()) || (name.includes('-') && SECRET_NAME.test(name));
/** A name/value pair whose value is removed: a secret header, a secret JSON key or a sensitive URL parameter name. */
const secretPair = (name: string) => SECRET_NAME.test(name) || SECRET_KEY.test(name) || sensitiveParam(name);
// JSON keys and pair names are matched up to 200 characters, so a quote-heavy text that holds none is passed over in
// linear time.
const RAW_JSON_PAIR = /\{"name":"((?:[^"\\]|\\.){0,200})","value":(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|true|false|null)\}/gi;
/** "key": value in any JSON text that did not parse whole (a value that is a string, number, boolean or null). */
const RAW_JSON_VALUE = /"((?:[^"\\]|\\.){0,200})"(\s*:\s*)(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|true|false|null)/g;
/**
 * The start of a parameter in a URL: in the query, the fragment or the path (Java's ;jsessionid=…), also after an encoded
 * separator (&amp; &#38; %26, or \u0026 in JSON), up to its '='.
 */
const URL_PARAM = /(&amp;|&#0*38;|&#x0*26;|%26|\\u0026|[?&#;])([^=&#?;/\s"'<>\\]{1,100})=/gi;
/**
 * A sensitive parameter's value, read from its '=': it runs through JSON and JS escapes (\/ \u002f) and ends at the next
 * separator (& # %26 \u0026), a space, a quote or '<'. Its first characters decide each step, so it is linear.
 */
const URL_VALUE = /(?:[^&#%\s"'<>\\]|%(?!26)|\\(?!u0026)[^\s"])*/y;

/** Removes the value after every secret header name in raw text; other words are passed over, their text kept. */
function scrubHeaderText(text: string): string {
  let out = '';
  let last = 0;
  HEADER_WORD.lastIndex = 0;
  for (let m = HEADER_WORD.exec(text); m; m = HEADER_WORD.exec(text)) {
    HEADER_COLON.lastIndex = HEADER_WORD.lastIndex;
    if (!HEADER_COLON.test(text) || !secretHeader(m[0])) continue;
    HEADER_VALUE_END.lastIndex = HEADER_COLON.lastIndex;
    const end = HEADER_VALUE_END.exec(text)?.index ?? text.length;
    out += `${text.slice(last, m.index)}${m[0]}: ${REMOVED}`;
    last = end;
    HEADER_WORD.lastIndex = end;
  }
  return out + text.slice(last);
}

/**
 * Removes the value of every sensitive URL parameter (token, code, session, sid, key, secret and the like:
 * steps/urls.ts) to the end of the value. A path parameter (;jsessionid=…) ends at the next '/' or '?', which stays.
 * After a parameter that is not sensitive, the search goes on inside its value, so a parameter it hides is still found.
 */
function scrubUrlParams(text: string): string {
  let out = '';
  let last = 0;
  URL_PARAM.lastIndex = 0;
  for (let m = URL_PARAM.exec(text); m; m = URL_PARAM.exec(text)) {
    // Not sensitive: the search goes on after its '=', so a parameter inside its value is still found.
    if (!sensitiveParam(m[2])) continue;
    const valueAt = URL_PARAM.lastIndex;
    URL_VALUE.lastIndex = valueAt;
    const value = URL_VALUE.exec(text)?.[0] ?? '';
    const cut = m[1] === ';' ? value.search(/[/?]/) : -1;
    const end = valueAt + (cut >= 0 ? cut : value.length);
    out += `${text.slice(last, valueAt)}${REMOVED}`;
    last = end;
    URL_PARAM.lastIndex = end;
  }
  return out + text.slice(last);
}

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

/** Blanks secret headers, name/value pairs and JSON values (of any type), empties cookie lists and drops stored browser state anywhere in a parsed value. */
function scrubValue(v: unknown): unknown {
  if (typeof v === 'string') return scrubRaw(v);
  if (Array.isArray(v)) return v.map(scrubValue);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  // A null-prototype object: a "__proto__" key (JSON.parse makes it an own key) stays an ordinary key, scrubbed like any.
  const out = Object.create(null) as Record<string, unknown>;
  const pair = typeof o.name === 'string' && 'value' in o && secretPair(o.name);
  for (const [k, val] of Object.entries(o)) {
    // Keys are text too: a URL or a header line used as a key loses its secret like a value does.
    const key = scrubRaw(k);
    if (k === 'storageState') continue;
    if (k === 'cookies' && Array.isArray(val)) { out[key] = []; continue; }
    if ((pair && k === 'value') || RAW_HEADER_NAMES.has(k.toLowerCase()) || SECRET_KEY.test(k)) { out[key] = REMOVED; continue; }
    out[key] = scrubValue(val);
  }
  return out;
}

function scrubRaw(text: string): string {
  return scrubUrlParams(scrubHeaderText(text)
    .replace(RAW_JSON_PAIR, (m, name: string) => (secretPair(name) ? `{"name":"${name}","value":"${REMOVED}"}` : m))
    .replace(RAW_JSON_VALUE, (m, key: string, colon: string) => (RAW_HEADER_NAMES.has(key.toLowerCase()) || SECRET_KEY.test(key) ? `"${key}"${colon}"${REMOVED}"` : m)));
}

/** A kept file that is JSON as a whole (an API answer) is scrubbed as parsed JSON, so values of every type are reached. */
function scrubFile(text: string): string {
  const head = text.trimStart()[0];
  if (head === '{' || head === '[') {
    const parsed = parse(text);
    if (parsed !== undefined) return JSON.stringify(scrubValue(parsed));
  }
  return scrubRaw(text);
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
    text = isEvents(name) ? text.split('\n').map((l) => scrubEventLine(l, opts.policy)).join('\n') : scrubFile(text);
    out[name] = strToU8(opts.masker.mask(text));
  }
  return Buffer.from(zipSync(out));
}

/** Stops (or collects the saved) trace of a session and returns it scrubbed; undefined when tracing was off or the browser is gone. */
export async function stopTrace(session: Session, opts: { masker: Masker; policy: PortalPolicy }): Promise<Buffer | undefined> {
  const raw = await session.takeTrace();
  return raw ? scrubTrace(raw, opts) : undefined;
}
