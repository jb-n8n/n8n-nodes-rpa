import { createHash } from 'node:crypto';
import { FIRST_STEP_GOTO } from './messages.js';
import { isDesktopDocument, parseDesktopScript, parseScript, ScriptShapeError } from './steps/parse.js';

/**
 * The signing domain of the shared-key approvals of release 0.2, which no longer run. Kept as a name only: a key-pair
 * statement that 0.3 re-signed from one of them says so in its `migratedFrom`, and must still verify.
 */
export const MAC_DOMAIN = 'pw-steps/2';

/** Stable JSON: object keys sorted, undefined object values dropped, undefined array items become null. */
export function canonicalize(value: unknown): string {
  if (value === undefined) throw new Error('canonicalize: undefined is not allowed');
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonicalize: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function scriptHash(script: unknown): string {
  return createHash('sha256').update(canonicalize(script)).digest('hex');
}

/**
 * What a desktop step set binds where a browser step set binds its start host: `desktop app <exe>`, the app the run
 * launches, as written in the document. A browser start host is a URL host and never contains a space, so no browser
 * step set's binding can equal a desktop one; `exe` is single-line (parseDesktopScript). The hash already covers
 * `surface` and `app`; this keeps the bound start meaningful for desktop approvals (signed without a startUrl) and
 * names the app in the statement.
 */
export const desktopBinding = (exe: string): string => `desktop app ${exe}`;

/**
 * The start a step document binds, defined once: a desktop step set's desktopBinding, or a
 * browser document's start URL (its own startUrl, else its absolute first goto) with `bound` its host. Throws the
 * parse error, `Error(FIRST_STEP_GOTO)` for a browser document with no start of its own, or a TypeError for a start
 * URL that does not parse.
 */
export function documentStart(raw: unknown): { bound: string; url?: URL } {
  if (isDesktopDocument(raw)) return { bound: desktopBinding(parseDesktopScript(raw).app.exe) };
  let startUrl: string;
  try {
    startUrl = parseScript(raw).startUrl;
  } catch (err) {
    if (err instanceof ScriptShapeError && err.issues.includes(FIRST_STEP_GOTO)) throw new Error(FIRST_STEP_GOTO);
    throw err;
  }
  const url = new URL(startUrl);
  return { bound: url.host, url };
}

/**
 * Host of the steps' start URL as the run opens it; '' when the document does not parse. For a desktop step set
 * (`surface: "desktop"`), its desktopBinding instead.
 */
export function startHostOf(raw: unknown): string {
  try {
    return documentStart(raw).bound;
  } catch {
    return '';
  }
}

/** The document's name and version (a whole number from 1), or null when it has none. */
export function nameAndVersion(raw: unknown): { name: string; version: number } | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { name, version } = raw as { name?: unknown; version?: unknown };
  if (typeof name !== 'string' || name === '' || typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  return { name, version };
}
