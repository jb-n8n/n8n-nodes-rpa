/**
 * The parts of an audit event every source shares (the node in event.ts, the key commands in setup/keys.mts): the
 * format's version, how long an action waits for its event, and scrub(), the second guard every string passes. Node
 * built-ins only, so the command line's bundle takes it in without n8n's packages.
 */

/** The version of the event format (`v`). */
export const AUDIT_EVENT_VERSION = 1;
/** How long an action that audit.required covers waits for its event to be accepted. */
export const REQUIRED_WAIT_MS = 5_000;
/** The longest text in an event. */
const MAX_TEXT = 256;

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Control characters and the line and paragraph separators (written as escapes: U+2028 and U+2029). */
const UNSHOWABLE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', 'g');
function bareAddress(text: string): string {
  try {
    const u = new URL(text);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return '[address]';
  }
}

/**
 * A copy with every string cleaned: the secrets the caller names are masked, an address loses its user name, password,
 * query and fragment, control characters go, and a string is cut at MAX_TEXT characters. Objects and lists are walked a
 * few levels deep.
 */
export function scrub(value: unknown, secrets: readonly (string | undefined | null)[] = [], depth = 0): unknown {
  if (typeof value === 'string') {
    let text = value;
    // Longest first, so a secret that holds a shorter one is masked whole. Shorter than 4 characters is ordinary text.
    for (const s of [...secrets].filter((s): s is string => typeof s === 'string' && s.length >= 4).sort((a, b) => b.length - a.length)) text = text.split(s).join('[secret]');
    text = text.replace(URL_IN_TEXT, bareAddress).replace(UNSHOWABLE, ' ');
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
  }
  if (value === null || typeof value !== 'object' || depth > 4) return typeof value === 'object' ? null : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, secrets, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = scrub(v, secrets, depth + 1);
  return out;
}

/**
 * `scheme://host[:port]` of an address, or null: what an event may say about a page or a service (no user name,
 * password, path, query or fragment).
 */
export function originOf(address: string | undefined): string | null {
  if (!address) return null;
  try {
    const u = new URL(address);
    return u.host ? `${u.protocol}//${u.host}` : null;
  } catch {
    return null;
  }
}
