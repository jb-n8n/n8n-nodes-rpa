// pw-steps/3 (sign3.ts): portableHash, and how it reads the start host in a step document's texts.
import { createHash } from 'node:crypto';
import { ASCII_MAPPINGS } from './ascii-mappings.js';
import { IGNORED_CODE_POINT_RANGES } from './ignored-code-points.js';
import { canonicalize, documentStart } from './sign.js';
import { PORTABLE_DOMAIN } from './sign3-format.js';
import { isPlainObject } from './sign3-keys.js';
import { isDesktopDocument } from './steps/parse.js';

// ---------------------------------------------------------------------------------------------------------------------
// portableHash

/**
 * Characters after which the start origin cannot go on as a longer host or a port: the WHATWG URL forbidden host code
 * points and the other C0 controls, except `:` and `@` (which continue it into a port or make it userinfo) and tab, LF
 * and CR (which the URL parser removes). `%` is not one either: the parser decodes `%2e` in a host.
 */
const ORIGIN_ENDS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f /?#\\<>[\]^|]/;
/** Characters a host name may hold, before and after it, when looking for the start host as a word (lowercase). */
const HOST_BEFORE = /[a-z0-9._-]/;
const HOST_AFTER = /[a-z0-9_-]/;
/**
 * A token: a run of characters without a host stop. The stops are where the URL parser ends a host, or what no host it
 * accepts can hold without keeping it: the C0 controls, space and DEL, `/ \ ? # @ < > ^ |`, the quotes `" ' \``, and
 * JavaScript's other white space (U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000: the parser
 * refuses a host holding one). U+FEFF is not a stop: JavaScript counts it as white space, but the host parser ignores it.
 */
const TOKEN = /[^\u0000-\u0020\u007f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000/\\?#@<>^|"'`]+/g;
/** After one of these the URL parser may read what follows as a host: the end of `//` or `\\`, userinfo, `scheme:`. */
const HOST_LEADS = /[/\\@:]/;
/** The last label of a host the IPv4 parser takes (WHATWG "ends in a number"): digits, or `0x` and hex digits. */
const ENDS_IN_NUMBER = /(?:^|\.)(?:\d+|0[xX][0-9A-Fa-f]*)\.?$/;
/** Printable ASCII without `%`, `:` and `[`: the parser's host for such a candidate is its lower case, or a refusal. */
const PLAIN_ASCII = /^[\x21-\x24\x26-\x39\x3b-\x5a\x5c-\x7e]+$/;
/** Printable ASCII and space without `%`: a text whose normalised view is itself. */
const PLAIN_TEXT = /^[\x20-\x24\x26-\x7e]*$/;
const DOTTED_IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/** `s` split at each occurrence of `origin` that is followed by the end of `s` or by ORIGIN_ENDS. */
function originSegments(s: string, origin: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let from = 0;
  for (let i = s.indexOf(origin, from); i !== -1; i = s.indexOf(origin, from)) {
    const next = s[i + origin.length];
    if (next === undefined || ORIGIN_ENDS.test(next)) {
      segments.push(s.slice(start, i));
      start = from = i + origin.length;
    } else {
      from = i + 1;
    }
  }
  segments.push(s.slice(start));
  return segments;
}

/** The texts left literal in a form: every segment and key, and apart from them the segments of `host` fields. */
interface Literals {
  texts: string[];
  hostFields: string[];
}

function formOf(value: unknown, origin: string | undefined, host: string | undefined, literals: Literals, key?: string): unknown {
  if (typeof value === 'string') {
    if (host !== undefined && key === 'host' && value === host) return ['h'];
    const segments = origin === undefined ? [value] : originSegments(value, origin);
    (key === 'host' ? literals.hostFields : literals.texts).push(...segments);
    return ['s', ...segments];
  }
  if (typeof value === 'number') return ['n', value];
  if (typeof value === 'boolean') return ['b', value];
  if (value === null) return ['z'];
  if (Array.isArray(value)) return ['a', ...value.map((v) => formOf(v === undefined ? null : v, origin, host, literals))];
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort();
    literals.texts.push(...keys);
    return ['o', ...keys.map((k) => [k, formOf((value as Record<string, unknown>)[k], origin, host, literals, k)])];
  }
  throw new Error('portableForm: not a JSON value');
}

/**
 * The tagged form of a JSON value, every value tagged by its kind so that no text can imitate a marking:
 * a string is `["s", seg0, …, segN]`, the text between the N occurrences of `origin` that are followed by the end of
 * the string or by one of `\u0000-\u0008 \u000b \u000c \u000e-\u001f \u007f`, space, `/ ? # \ < > [ ] ^ |`
 * (originSegments; one segment when there is no origin or no such occurrence); a string under the key `host` equal to
 * `host` is `["h"]`; a number `["n", v]`, a boolean `["b", v]`, null `["z"]`, an array `["a", item…]` (an undefined
 * item as null), an object `["o", [key, value]…]` with keys sorted by UTF-16 code unit and undefined values left out
 * (as scriptHash does). The value is recovered from its form by joining each string's segments with the origin, so two
 * values with one form are one value: the form is injective for a given origin and host.
 */
export function portableForm(value: unknown, origin?: string, host?: string): unknown {
  return formOf(value, origin, host, { texts: [], hostFields: [] });
}

/** The start host as the token rule compares it: its names, trailing dot removed, and whether it is an IP address. */
interface StartHost {
  name: string;
  names: ReadonlySet<string>;
  ip: boolean;
  /** An IPv4 start as a number. */
  ipv4?: number;
}

const withoutTrailingDot = (h: string) => (h.endsWith('.') ? h.slice(0, -1) : h);

/**
 * The WHATWG IPv4 parser on a host of plain ASCII that ends in a number: the address as a number, or undefined where
 * the URL parser refuses the host. Up to four parts split at `.` (one trailing empty part dropped), each decimal, octal
 * after a leading `0` or hex after `0x`; every part but the last at most 255, the last less than 256^(5 - parts).
 */
function ipv4Number(host: string): number | undefined {
  const parts = host.split('.');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length > 4) return undefined;
  const numbers: number[] = [];
  for (const part of parts) {
    if (part === '') return undefined;
    let digits = part;
    let valid = /^[0-9]*$/;
    let radix = 10;
    if (/^0[xX]/.test(part)) {
      digits = part.slice(2);
      valid = /^[0-9A-Fa-f]*$/;
      radix = 16;
    } else if (part.length > 1 && part.startsWith('0')) {
      digits = part.slice(1);
      valid = /^[0-7]*$/;
      radix = 8;
    }
    if (!valid.test(digits)) return undefined;
    numbers.push(digits === '' ? 0 : parseInt(digits, radix));
  }
  const last = numbers.pop() as number;
  if (numbers.some((n) => n > 255) || last >= 256 ** (4 - numbers.length)) return undefined;
  return numbers.reduce((sum, n, i) => sum + n * 256 ** (3 - i), last);
}

function startHost(hostname: string): StartHost {
  const name = withoutTrailingDot(hostname);
  const names = new Set([name]);
  const ipv4 = DOTTED_IPV4.test(name) ? ipv4Number(name) : undefined;
  // The IPv4-mapped IPv6 form reaches the same machine on a dual-stack system.
  if (ipv4 !== undefined) names.add(new URL(`http://[::ffff:${name}]/`).hostname);
  return { name, names, ip: ipv4 !== undefined || name.startsWith('['), ipv4 };
}

/**
 * Whether the URL parser reads `candidate` as the start host: the hostname of `new URL('http://' + candidate + '/')`,
 * trailing dot removed, is one of its names; a candidate that does not parse is not. Plain ASCII takes a fast path with
 * the same answer: the parser lower-cases such a host and reads it as an IPv4 address (ipv4Number) exactly when it ends
 * in a number, so one that does not is the start host when the start is a name equal to its lower case, and one that
 * does is the start host when the start is that IPv4 address. `parserOnly` skips the fast path (the tests compare them).
 */
function hostIs(candidate: string, start: StartHost, parserOnly = false): boolean {
  // The parser refuses a host that opens a `[` it does not close at its end, without reading further.
  if (candidate === '' || (!parserOnly && candidate.startsWith('[') && !candidate.endsWith(']'))) return false;
  if (!parserOnly && PLAIN_ASCII.test(candidate)) {
    if (!ENDS_IN_NUMBER.test(candidate)) return !start.ip && start.names.has(withoutTrailingDot(candidate.toLowerCase()));
    return start.ipv4 !== undefined && ipv4Number(candidate) === start.ipv4;
  }
  try {
    return start.names.has(withoutTrailingDot(new URL(`http://${candidate}/`).hostname));
  } catch {
    return false;
  }
}

/** Test-only: whether the URL parser reads `candidate` as the host `startHostname` (hostIs). */
export function readsAsHost(candidate: string, startHostname: string, parserOnly = false): boolean {
  return hostIs(candidate, startHost(startHostname), parserOnly);
}

/**
 * The token rule: whether a token of `text` reads as the start host (hostIs). The candidates of a token are the token
 * itself when it holds no `:`; otherwise each `:`-separated piece, and each bracketed part (an IPv6 address) that
 * starts the token or follows a `:`, through the next `]`. A token with a `:` read whole gives the host of its first
 * piece or of its leading bracketed part, so that reading is among them. For an IP start a candidate counts only where
 * the parser could read a number as a host: after `/`, `\`, `@` or `:`, or at the start of a host field's value.
 */
function tokenNamesHost(text: string, start: StartHost, hostField: boolean): boolean {
  for (const m of text.matchAll(TOKEN)) {
    const token = m[0];
    const before = text[m.index - 1];
    const leads = !start.ip || (before === undefined ? hostField : HOST_LEADS.test(before));
    if (!token.includes(':')) {
      if (leads && hostIs(token, start)) return true;
      continue;
    }
    // The next `]` and the next `[` after a piece's start, each found by one scan along the token: `at` only grows.
    let at = 0;
    let close = token.indexOf(']');
    let open = token.indexOf('[', 1);
    for (const piece of token.split(':')) {
      if (close !== -1 && close < at) close = token.indexOf(']', at);
      if (open !== -1 && open <= at) open = token.indexOf('[', at + 1);
      if (at > 0 || leads) {
        if (hostIs(piece, start)) return true;
        // A part with another `[` before its `]` is no IPv6 address: the parser refuses it, and it is not a start name.
        if (piece.startsWith('[') && close !== -1 && (open === -1 || open > close) && hostIs(token.slice(at, close + 1), start)) return true;
      }
      at += piece.length + 1;
    }
  }
  return false;
}

/**
 * Whether `text` names `hostname` (lowercase) as a word: case-insensitive, ignoring backslashes (a pattern's
 * `erp\.example\.com`), not inside a longer host name.
 */
function mentionsHost(text: string, hostname: string): boolean {
  const t = text.toLowerCase().replaceAll('\\', '');
  for (let i = t.indexOf(hostname); i !== -1; i = t.indexOf(hostname, i + 1)) {
    const before = t[i - 1];
    const after = t[i + hostname.length];
    if ((before === undefined || !HOST_BEFORE.test(before)) && (after === undefined || !HOST_AFTER.test(after))) return true;
  }
  return false;
}

/**
 * The code points of the fixed table in ignored-code-points.ts (Unicode's default-ignorable code points and those UTS 46
 * maps to nothing), written out so that what is removed never depends on the runtime's Unicode data.
 */
const IGNORED_CODE_POINTS = new RegExp(
  `[${IGNORED_CODE_POINT_RANGES.map(([a, b]) => (a === b ? `\\u{${a.toString(16)}}` : `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`)).join('')}]`,
  'gu',
);

/**
 * `text` without the code points a host parser may drop (the fixed table). Whether a text names the start host is
 * decided on this, so the answer is the same on every runtime, whichever code points its own URL parser drops.
 */
export function withoutIgnoredCodePoints(text: string): string {
  return text.replace(IGNORED_CODE_POINTS, '');
}

/**
 * The code points of the fixed table in ascii-mappings.ts (those UTS 46 maps to ASCII letters, digits, `.` or `-`),
 * written out like IGNORED_CODE_POINTS, and the text each maps to.
 */
const ASCII_MAPPED = new RegExp(`[${ASCII_MAPPINGS.map(([cp]) => `\\u{${cp.toString(16)}}`).join('')}]`, 'gu');
const ASCII_MAPPING = new Map(ASCII_MAPPINGS.map(([cp, to]) => [String.fromCodePoint(cp), to]));

/** `text` with each code point of the ascii-mappings table replaced by the text UTS 46 maps it to. */
function asciiMapped(text: string): string {
  return text.replace(ASCII_MAPPED, (c) => ASCII_MAPPING.get(c) as string);
}

/** Percent-decoded: each run of `%XX` as UTF-8, else each ASCII `%XX` alone; a malformed sequence stays as written. */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

/**
 * The normalised view of a text: tab, CR and LF removed, percent-decoded, the code points UTS 46 maps to ASCII replaced
 * by the fixed table (asciiMapped, before NFKC and again after it), NFKC (full-width letters; U+FF0E becomes `.` and
 * U+FF61 U+3002), U+3002 as `.`, and the ignored code points removed (withoutIgnoredCodePoints, after decoding and NFKC,
 * which can produce them). The table comes first, so a code point it holds never reaches the runtime's NFKC. Not
 * lower-cased: mentionsHost and the URL parser lower-case. Exported for the tests.
 */
export function hostView(text: string): string {
  return withoutIgnoredCodePoints(
    asciiMapped(asciiMapped(percentDecoded(text.replace(/[\t\n\r]/g, ''))).normalize('NFKC')).replace(/\u3002/g, '.'),
  );
}

/**
 * Whether a literal (a text left after the start origin is marked) still refers to the start host. A doubt resolves to
 * "refers", which only makes the document bound.
 */
function refersToHost(written: string, start: StartHost, hostField: boolean): boolean {
  // The ignored code points go first, by the fixed table: the runtime's parser then never decides about them.
  const text = withoutIgnoredCodePoints(written);
  const view = hostView(text);
  // The host as a word, beside the token rule: it catches what a token keeps attached (`host,` in a sentence, a
  // pattern's `host\.example\.com`, in the view a full-width host or U+3002 stops next to a comma or a malformed
  // percent sequence) and an IP start written out in full anywhere.
  if (mentionsHost(text, start.name) || (view !== text && mentionsHost(view, start.name))) return true;
  const flat = text.replace(/[\t\n\r]/g, '');
  // A shortcut with the same answer: in printable ASCII without `%` the view is the text itself, and every candidate
  // takes hostIs's fast path, so for a name start a candidate matches only where the lower-cased text holds the name.
  if (!start.ip && PLAIN_TEXT.test(flat) && !flat.toLowerCase().includes(start.name)) return false;
  // The token rule, on the text with tab, CR and LF removed and on its view. The first half is also covered by the view
  // half for every input tried; it stays so that the rule reads the text as written too.
  return tokenNamesHost(flat, start, hostField) || (view !== flat && tokenNamesHost(view, start, hostField));
}

const portableDigest = (form: unknown) => createHash('sha256').update(PORTABLE_DOMAIN).update(canonicalize(form)).digest('hex');

export function portableHashWith(raw: unknown, start: { url?: URL }): string {
  if (!start.url) return portableDigest(['d', portableForm(raw)]);
  const { origin, protocol, host, hostname } = start.url;
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('the start URL is not http(s)');
  const literals: Literals = { texts: [], hostFields: [] };
  const form = formOf(raw, origin, host, literals);
  const named = startHost(hostname);
  // A start host holding a token stop (a quote the parser keeps) is never a whole token: such a document is bound.
  const stopInHost = named.name.replace(TOKEN, '') !== '';
  if (stopInHost || literals.texts.some((t) => refersToHost(t, named, false)) || literals.hostFields.some((t) => refersToHost(t, named, true))) {
    return portableDigest(['u', origin, portableForm(raw)]);
  }
  return portableDigest(['p', protocol, form]);
}

/**
 * The document's hash without what ties it to one instance's address, so that the same steps on a test and a
 * production instance have the same portableHash and any other change gives another. This comment defines the format.
 *
 * portableHash = SHA-256, as lowercase hex, of the UTF-8 bytes of `pw-steps/3 portable\n` followed by canonicalize(F),
 * where canonicalize is the one in sign.ts (JSON with object keys sorted by UTF-16 code unit and no white space) and F:
 * - a desktop step set (`surface: "desktop"`): `["d", portableForm(document)]`.
 * - a browser document, whose start S is `new URL(startUrl)`, or of the first absolute goto when there is no startUrl
 *   (S.protocol must be `http:` or `https:`). Let T be the texts portableForm(document, S.origin, S.host) leaves
 *   literal: every segment and every object key (a `host` field's segments apart, see below). Then F is
 *   - `["u", S.origin, portableForm(document)]` (bound) when some text of T refers to the start host;
 *   - `["p", S.protocol, portableForm(document, S.origin, S.host)]` (portable) otherwise. S.protocol keeps its colon
 *     (`"https:"`), so steps approved on https do not match the same steps on http. S.host is the hostname with
 *     `:port` when the start URL has a port (`erp.example.com:8443`), and only a `host` field equal to it is `["h"]`.
 *
 * A text t refers to the start host, whose name N is S.hostname with a trailing dot removed, when, with the code
 * points of the fixed table in ignored-code-points.ts (Unicode 18.0.0's default-ignorable code points and those UTS 46
 * maps to nothing) removed from t first,
 * - t, or its normalised view (t with tab, CR and LF removed, percent-decoded with each run of `%XX` as UTF-8 or else
 *   each ASCII `%XX` alone, each code point of the fixed table in ascii-mappings.ts (Unicode 18.0.0's code points that
 *   UTS 46 maps to ASCII letters, digits, `.` or `-`) replaced by its mapping, NFKC, the same replacement again, U+3002
 *   as `.`, the ignored table's code points removed again), names N as a word:
 *   case-insensitive, backslashes removed, not preceded by `[a-z0-9._-]` nor followed by `[a-z0-9_-]`; or
 * - a token of t (tab, CR and LF removed) or of its view reads as the start host. Tokens are the runs between the
 *   stops: U+0000 to U+0020, U+007F, `/ \ ? # @ < > ^ |`, `" ' \``, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029,
 *   U+202F, U+205F, U+3000. A token's candidates are the token when it holds no `:`, else each `:`-separated piece and
 *   each part from a `[` that starts the token or follows a `:` through the next `]`, when no other `[` comes before
 *   that `]` (the parser refuses such a part, and no start name holds one). A candidate c reads as the start
 *   host when `new URL("http://" + c + "/").hostname`, a trailing dot removed, is N, or for an IPv4 start its
 *   IPv4-mapped IPv6 form (`[::ffff:a00:5]`); a c that does not parse does not. For an IP start (IPv4 or IPv6) a
 *   candidate counts only after `/`, `\`, `@` or `:`, or at the start of a `host` field's value: a bare number
 *   elsewhere (`10.5`, `2026.12`) is a relative path or plain text to the parser, while the address written out in
 *   full still binds as a word.
 * - or always, when N itself holds a stop (a quote, which the parser accepts in a host): the token rule could never
 *   see N whole, so such a document is bound whatever it holds. plainStart refuses such a start URL; this is a second
 *   guard.
 * So `//host/…`, `\\host\…`, `HTTPS://HOST/…`, `user@host`, `host:443`, `ho%73t`, a code point the parser ignores
 * inside the host, full-width letters or stops, the Unicode form of an IDN start, a numeric form of an IP start and the
 * host in a sentence all bind: every doubt resolves to bound, and a bound document never matches one on another origin.
 * Moving a document by replacing its start origin, and its `host` fields equal to S.host, keeps its portableHash.
 * Throws for a document with no start of its own (FIRST_STEP_GOTO), that does not parse, or whose start URL, its own
 * startUrl or else its first goto as written in the document, is not in the form a URL parser reads as written
 * (plainStart: no space or control character at either end, no tab or line break, no backslash before the query,
 * `scheme://` and a non-empty authority, no code point of the ignored table in it, and a host of ASCII letters, digits,
 * `.` and `-` or a bracketed IPv6 address).
 *
 * What does not depend on the runtime: the ignored and ASCII-mapped code points of Unicode 18.0.0 are decided by the
 * two fixed tables, and the start URL is checked as written. What does: NFKC is the runtime's, and a candidate outside
 * plain ASCII is read by the runtime's URL parser. Where two runtimes disagree, their portableHashes differ, so a
 * signature made on one does not verify on the other; it never verifies for another site.
 *
 * A host taken from a variable (`https://{{var.host}}/admin`) is portable by design, since the variable is filled in
 * only at run time: what stops it reaching another host is the goto handler's check against the Site Login's sites
 * after the variables are filled in, so portableHash is not the only gate.
 *
 * The format is final once released: a stored approval carries this value, so any change to what is hashed (the
 * marking, the tags, the bound rule, the domain) makes every stored approval that relies on it stop matching. The
 * golden vectors in test/sign3.test.ts pin it.
 */
export function portableHash(raw: unknown): string {
  return portableHashWith(raw, startOf(raw));
}

const START_NOT_PLAIN =
  'Write its start URL plainly, as https://host/…: no space or control character at either end, no tab or line break ' +
  'anywhere, no backslash before its query, no invisible character (such as a soft hyphen or a zero-width space) ' +
  'before its path, and a host of ASCII letters, digits, dots and hyphens or a bracketed IPv6 address. Write a name ' +
  'with other letters in its xn-- form.';

/**
 * Whether a start URL is written in the form a URL parser reads as written: no C0 control or space at either end (the
 * parser strips them), no tab, LF or CR anywhere (the parser removes them), no backslash before the first `?` or `#`,
 * `scheme://` with two forward slashes followed by a non-empty authority (userinfo, host and port, up to the first `/`,
 * `?` or `#`), none of the ignored table's code points in it, and a host (after the authority's last `@`) of ASCII
 * letters, digits, `.` and `-` or a bracketed IPv6 address, with an optional port of digits.
 * Whether a URL outside this form parses, and to which host, depends on the runtime's Unicode or IDNA data or on a
 * rewriting the text does not show, so no runtime signs or verifies one. A host with other letters is written in its
 * `xn--` form, which every runtime reads the same way.
 */
function plainStart(written: string): boolean {
  if (/^[\u0000-\u0020]|[\u0000-\u0020]$|[\t\n\r]/.test(written)) return false;
  // A backslash before the query is a `/` to the parser (http and https), a rewriting the text does not show.
  if (written.split(/[?#]/)[0].includes('\\')) return false;
  // The authority must not be empty: after `scheme://` the parser skips more slashes and reads a host further right.
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/\\?#]+)/.exec(written)?.[1];
  if (authority === undefined || withoutIgnoredCodePoints(authority) !== authority) return false;
  // The host as the parser takes it, after the last `@`: no `%` and nothing outside ASCII, so no runtime data decides it.
  return /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]*)?$/.test(authority.slice(authority.lastIndexOf('@') + 1));
}

/**
 * The start URL as written in a browser document: its own startUrl when it has one, else its first goto when the parser
 * takes that as the start: an http or https URL (the scheme is ASCII once leading C0 controls and spaces and every tab,
 * LF and CR are removed, as the parser removes them) without a template. Undefined otherwise.
 */
function writtenStart(raw: unknown): string | undefined {
  if (!isPlainObject(raw) || isDesktopDocument(raw)) return undefined;
  if (raw.startUrl !== undefined) return typeof raw.startUrl === 'string' ? raw.startUrl : undefined;
  const first: unknown = Array.isArray(raw.steps) ? raw.steps[0] : undefined;
  const goto = typeof first === 'object' && first !== null && !Array.isArray(first) ? (first as Record<string, unknown>).goto : undefined;
  if (typeof goto !== 'string' || goto.includes('{{')) return undefined;
  return /^https?:/i.test(goto.replace(/^[\u0000-\u0020]+/, '').replace(/[\t\n\r]/g, '')) ? goto : undefined;
}

/**
 * documentStart, refusing a start URL that is not plainStart. The start URL is checked as it is written in the document,
 * its own startUrl or its first goto, before it is parsed, so the refusal is the same on every runtime.
 */
export function startOf(raw: unknown): ReturnType<typeof documentStart> {
  const written = writtenStart(raw);
  if (written !== undefined && !plainStart(written)) throw new Error(START_NOT_PLAIN);
  return documentStart(raw);
}
