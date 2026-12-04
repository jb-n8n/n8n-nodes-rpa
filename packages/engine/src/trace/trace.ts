import { strFromU8, strToU8, unzipSync, zipSync, type UnzipFileInfo, type Zippable } from 'fflate';
import type { Session } from '../browser/session.js';
import type { Masker } from '../secrets/mask.js';
import { matchingReadPost } from '../policy/read-posts.js';
import { isLoginPage, sensitiveParam } from '../steps/urls.js';
import type { PortalPolicy } from '../types.js';

export type SaveTrace = 'onFailure' | 'always' | 'never';

/**
 * The most a run's trace may be, as a file and as the text kept from it once unpacked: 32 MiB. The trace is read,
 * unpacked, scrubbed and packed again in memory, on the process that runs every other execution, so it is held to the
 * same order as the 20 MiB of row text a run may hold. A larger trace is not kept (TRACE_TOO_LARGE).
 */
export const MAX_TRACE_BYTES = 32 * 1024 * 1024;
/** What a run says, beside its result, when its trace was larger than MAX_TRACE_BYTES. */
export const TRACE_TOO_LARGE = 'The trace was larger than 32 MiB, so it was not kept.';

/** A trace larger than MAX_TRACE_BYTES, as a file or once unpacked: it is not kept. */
export class TraceTooLargeError extends Error {
  constructor() {
    super(TRACE_TOO_LARGE);
    this.name = 'TraceTooLargeError';
  }
}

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
/** A JSON key whose value is removed: Cookie, Authorization and the like, or a key with a secret word (SECRET_KEY). */
const secretKey = (key: string) => RAW_HEADER_NAMES.has(key.toLowerCase()) || SECRET_KEY.test(key);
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

interface BodyRef { _file?: string; _sha1?: string; text?: unknown }
interface NetworkSnapshot {
  request?: { url?: string; method?: string; postData?: BodyRef & Record<string, unknown> };
  response?: { headers?: { name?: unknown; value?: unknown }[]; content?: BodyRef & Record<string, unknown> };
}

/** What a browser saves as a file rather than shows: an attachment, or a type it does not render as a page. */
const DOWNLOAD_TYPE = /^\s*(text\/csv|application\/(octet-stream|pdf|zip|x-zip[\w-]*|gzip|x-gzip|x-tar|vnd\.[\w.+-]+|msword|x-msdownload|x-ms[\w-]*))\b/i;
function header(snap: NetworkSnapshot, name: string): string {
  const h = (snap.response?.headers ?? []).find((x) => typeof x?.name === 'string' && x.name.toLowerCase() === name);
  return typeof h?.value === 'string' ? h.value : '';
}
function isDownload(snap: NetworkSnapshot): boolean {
  const type = header(snap, 'content-type') || (typeof snap.response?.content?.mimeType === 'string' ? snap.response.content.mimeType : '');
  return /^\s*attachment\b/i.test(header(snap, 'content-disposition')) || DOWNLOAD_TYPE.test(type);
}
/**
 * A write whose answer is dropped: any write but a POST the policy lists as read-only (readPosts), which is a read and
 * keeps its body as the page it feeds does.
 */
function writeAnswerDropped(req: NonNullable<NetworkSnapshot['request']>, policy: PortalPolicy): boolean {
  return isWrite(req.method) && !(req.url && typeof req.method === 'string' && matchingReadPost(policy, req.url, req.method));
}

/** An address without its fragment: how a download event and the request it saved are matched. */
const withoutFragment = (url: string): string => {
  const at = url.indexOf('#');
  return at < 0 ? url : url.slice(0, at);
};
/** The address of a Playwright download event in a trace (page.on('download'): `"method":"download"`), or undefined. */
function downloadEventUrl(event: unknown): string | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const e = event as { type?: unknown; method?: unknown; params?: { url?: unknown } };
  return e.type === 'event' && e.method === 'download' && typeof e.params?.url === 'string' ? withoutFragment(e.params.url) : undefined;
}

/**
 * A try's trace (asTry): the response bodies it keeps none of, as a try delivers nothing. A download (the run's file
 * rule: names and sizes only): one the headers or type mark, or one Playwright saw downloaded (`downloads`: a link's
 * download attribute saves a text or JSON answer too). And any write (writeAnswerDropped): one the try blocked or
 * learned, and the sign-in's.
 */
function tryDropsResponse(snap: NetworkSnapshot, policy: PortalPolicy, downloads: ReadonlySet<string>): boolean {
  const req = snap.request;
  if (!req) return false;
  return isDownload(snap) || (typeof req.url === 'string' && downloads.has(withoutFragment(req.url))) || writeAnswerDropped(req, policy);
}

/**
 * Every trace drops the answer of a login page and of every write (writeAnswerDropped): an OAuth token endpoint's
 * access_token, a saved record.
 */
function dropsAnswer(snap: NetworkSnapshot, policy: PortalPolicy): boolean {
  const req = snap.request;
  if (!req) return false;
  return (!!req.url && isLoginPage(policy, req.url)) || writeAnswerDropped(req, policy);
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
    if ((pair && k === 'value') || secretKey(k)) { out[key] = REMOVED; continue; }
    out[key] = scrubValue(val);
  }
  return out;
}

function scrubRaw(text: string): string {
  return scrubUrlParams(scrubHeaderText(text)
    .replace(RAW_JSON_PAIR, (m, name: string) => (secretPair(name) ? `{"name":"${name}","value":"${REMOVED}"}` : m))
    .replace(RAW_JSON_VALUE, (m, key: string, colon: string) => (secretKey(key) ? `"${key}"${colon}"${REMOVED}"` : m)));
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

/** asTry with the addresses Playwright saw downloaded; undefined for any other trace. */
type TryDrops = ReadonlySet<string> | undefined;

function scrubEventLine(line: string, policy: PortalPolicy, tryDownloads: TryDrops): string {
  if (!line.trim()) return line;
  const event = parse(line);
  if (event === undefined) return scrubRaw(line);
  const snap = (event as { snapshot?: NetworkSnapshot }).snapshot;
  const req = snap?.request;
  if (req?.url && isLoginPage(policy, req.url) && req.postData) req.postData = { text: REMOVED };
  else if (req && isWrite(req.method) && req.postData !== undefined) delete req.postData;
  // A write's answer (an OAuth token endpoint's access_token, a saved record) is dropped like a login page's.
  if (snap && dropsAnswer(snap, policy) && snap.response?.content && 'text' in snap.response.content) snap.response.content.text = REMOVED;
  // A try keeps the response's size and type, never its body (inline or by reference).
  if (tryDownloads && snap?.response?.content && tryDropsResponse(snap, policy, tryDownloads)) {
    const { mimeType, size } = snap.response.content;
    snap.response.content = { ...(mimeType !== undefined ? { mimeType } : {}), ...(size !== undefined ? { size } : {}) };
  }
  return JSON.stringify(scrubValue(event));
}

/** Playwright's event files: the network log and the action log. */
const isEvents = (name: string) => name.endsWith('.network') || name.endsWith('.trace');

/**
 * The entries of a trace zip that `keep` accepts, unpacked; no other entry is (unzipSync's filter). Throws
 * TraceTooLargeError, before it unpacks any of them, when together they would come to more than `room` bytes unpacked.
 */
function unzipKept(zip: Uint8Array, entries: readonly UnzipFileInfo[], keep: (name: string) => boolean, room: number): Record<string, Uint8Array> {
  let size = 0;
  // A stored entry is copied as it is (its size); a deflated one is unpacked into its original size, never more.
  for (const e of entries) if (keep(e.name)) size += e.compression === 0 ? e.size : e.originalSize;
  if (size > room) throw new TraceTooLargeError();
  return unzipSync(zip, { filter: (entry) => keep(entry.name) });
}

/**
 * Removes credentials, cookies, auth headers (custom ones too), login bodies, the request bodies of all writes and the
 * response bodies of all writes but read-only POSTs (dropsAnswer), values under token, secret and session keys in JSON,
 * the values of sensitive URL parameters (query, fragment, ;jsessionid=) and binary entries from a Playwright trace zip,
 * and masks the rest. `asTry` (a try's trace, import/try.ts): also the response bodies a try delivers none of
 * (tryDropsResponse): downloads, keeping only their type and size. A download is one the headers or type mark, or one
 * whose address a Playwright download event in the same trace names, whatever its type. A trace larger than
 * MAX_TRACE_BYTES, as a file or as the text it keeps once unpacked, throws TraceTooLargeError: only its directory and,
 * when they fit, its event files are read first, and no binary or dropped entry is ever unpacked.
 */
export function scrubTrace(raw: Buffer | Uint8Array, opts: { masker: Masker; policy: PortalPolicy; asTry?: boolean }): Buffer {
  const asTry = opts.asTry === true;
  if (raw.length > MAX_TRACE_BYTES) throw new TraceTooLargeError();
  const zip = new Uint8Array(raw);
  // The zip's directory first: no entry is unpacked yet. An entry stored in a way unzipSync cannot read fails the whole
  // trace, as unpacking every entry did.
  const entries: UnzipFileInfo[] = [];
  unzipSync(zip, { filter: (entry) => { entries.push(entry); return false; } });
  for (const e of entries) if (e.compression !== 0 && e.compression !== 8) throw new Error(`the trace has an entry it cannot unpack (compression ${e.compression})`);
  const events = unzipKept(zip, entries, isEvents, MAX_TRACE_BYTES);
  // One pass over the events: the network snapshots, and in a try the addresses Playwright saw downloaded (a download
  // event may come after the snapshot of its request, or in another file).
  const snaps: NetworkSnapshot[] = [];
  const downloads = new Set<string>();
  for (const [name, bytes] of Object.entries(events)) {
    if (!isEvents(name)) continue;
    for (const line of strFromU8(bytes).split('\n')) {
      const event = parse(line);
      const snap = (event as { snapshot?: NetworkSnapshot } | undefined)?.snapshot;
      if (snap?.request) snaps.push(snap);
      const saved = asTry ? downloadEventUrl(event) : undefined;
      if (saved !== undefined) downloads.add(saved);
    }
  }
  const tryDownloads: TryDrops = asTry ? downloads : undefined;
  // Login pages and every other write lose their request body; their answers go too (dropsAnswer), and in a try, downloads.
  const drop = new Set<string>();
  for (const snap of snaps) {
    const req = snap.request as NonNullable<NetworkSnapshot['request']>;
    const login = !!req.url && isLoginPage(opts.policy, req.url);
    const refs = login || isWrite(req.method) ? [req.postData] : [];
    if (dropsAnswer(snap, opts.policy) || (tryDownloads && tryDropsResponse(snap, opts.policy, tryDownloads))) refs.push(snap.response?.content);
    for (const ref of refs) {
      if (ref?._file) drop.add(ref._file);
      if (ref?._sha1) drop.add(`resources/${ref._sha1}`);
    }
  }
  // The other entries the scrub keeps: binary ones and dropped ones are never unpacked.
  const kept = (name: string) => !isEvents(name) && !drop.has(name) && !BINARY_NAME.test(name);
  const eventBytes = Object.values(events).reduce((n, bytes) => n + bytes.length, 0);
  const rest = unzipKept(zip, entries, kept, MAX_TRACE_BYTES - eventBytes);
  // In the zip's order, as unpacking every entry gave them.
  const files: Record<string, Uint8Array> = {};
  for (const { name } of entries) {
    const from = isEvents(name) ? events : rest;
    if (Object.hasOwn(from, name)) files[name] = from[name];
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const out: Zippable = {};
  for (const [name, bytes] of Object.entries(files)) {
    if (drop.has(name) || BINARY_NAME.test(name)) continue;
    let text: string;
    try { text = decoder.decode(bytes); } catch { continue; } // binary: dropped
    text = isEvents(name) ? text.split('\n').map((l) => scrubEventLine(l, opts.policy, tryDownloads)).join('\n') : scrubFile(text);
    out[name] = strToU8(opts.masker.mask(text));
  }
  return Buffer.from(zipSync(out));
}

/**
 * Stops (or collects the saved) trace of a session and returns it scrubbed; undefined when tracing was off or the browser
 * is gone. Throws TraceTooLargeError for a trace larger than MAX_TRACE_BYTES.
 */
export async function stopTrace(session: Session, opts: { masker: Masker; policy: PortalPolicy }): Promise<Buffer | undefined> {
  const raw = await session.takeTrace();
  return raw ? scrubTrace(raw, opts) : undefined;
}

/** What a run's result gets for its trace: the scrubbed trace, or why it was not kept. */
export type KeptTrace = { trace: Buffer } | { traceNote: string };

/**
 * The fields a stopTrace call leaves on a run's result: `trace`, or `traceNote` (TRACE_TOO_LARGE) for a trace larger
 * than MAX_TRACE_BYTES; nothing when tracing was off, the browser is gone or the trace could not be read.
 */
export async function keptTrace(stopped: Promise<Buffer | undefined>): Promise<KeptTrace | undefined> {
  try {
    const trace = await stopped;
    return trace ? { trace } : undefined;
  } catch (err) {
    return err instanceof TraceTooLargeError ? { traceNote: TRACE_TOO_LARGE } : undefined;
  }
}
