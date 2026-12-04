import type { PortalPolicy } from '../types.js';
import { normalizeForDenylist } from './fold.js';
import { findDestructiveWord, findDestructiveWordBeyondEnglish } from './language-words.js';

export { fold, INVISIBLE, normalizeForDenylist } from './fold.js';

// The destructive-action denylist: the English DENYLIST below, and the German, French, Spanish and Japanese destructive
// words of policy/language-words.json, the desktop's file (isDestructive). The agent's tools refuse controls that match
// it (agent/tools.ts), and agent and prove sessions refuse main-frame navigations whose path or query matches it
// (destructiveNavigation, via checkRequest).

const WORDS = [
  'delete', 'remove', 'acknowledge', 'ack', 'approve', 'reject', 'cancel', 'archive', 'confirm', 'pay', 'payment', 'send', 'transfer',
  'deactivate', 'revoke', 'purge', 'destroy', 'refund', 'unsubscribe',
];
const PHRASES = ['log out', 'log off', 'sign out', 'cancel order', 'submit order'];
/**
 * Destructive controls, tested with letter boundaries. Apply it through `isDestructive`, which normalizes first
 * (homoglyphs, zero-width characters, camelCase, `_`/`-`), so `deleteAll`, `delete_all` and `Dеlete` (Cyrillic е) match too.
 * Whole words only: `Cancelled orders`, `Confirmed`, `Sender` and `Payroll` are not destructive.
 */
export const DENYLIST = new RegExp(`(?<![a-z])((?:${WORDS.join('|')})(?: ?all)?|${PHRASES.map((p) => p.replace(' ', ' ?')).join('|')})(?![a-z])`, 'i');
/**
 * Every text the DENYLIST above matches as a whole after normalization: the words, each with `all` joined or after a
 * space, and the phrases with and without their space. The word file's English destructive list (en.destructive) is a
 * superset of it; both test suites check that against test/fixtures/denylist-alternatives.json, which equals this list.
 */
export const DENYLIST_ALTERNATIVES: readonly string[] = [
  ...WORDS, ...WORDS.map((w) => `${w}all`), ...WORDS.map((w) => `${w} all`), ...PHRASES.flatMap((p) => [p, p.replace(' ', '')]),
];
/**
 * True when the text names a destructive action: the English DENYLIST after normalization, or a German, French, Spanish
 * or Japanese destructive word of policy/language-words.json read with that file's matching rules (Löschen, Supprimer,
 * Eliminar, 削除). The file's English entries beyond the DENYLIST (void, discard and the like) are not read here: `void`
 * is in every `javascript:void(0)` link.
 */
export function isDestructive(s: string): boolean {
  return DENYLIST.test(normalizeForDenylist(s)) || findDestructiveWordBeyondEnglish(s) !== undefined;
}

/**
 * The destructive word a desktop control's name or automation id has (read as words: btnReject is btn Reject), or
 * undefined: the destructive list of policy/language-words.json, in all five languages (delete, Löschen, Supprimer,
 * Eliminar, 削除, discard, log out and the like). The desktop runner's DestructiveWords reads the same file; the matching
 * rules are described in it. The browser's DENYLIST above is a separate English list; isDestructive adds the file's
 * other four languages to it.
 */
export function destructiveWordOf(name: string, automationId: string): { word: string; text: string } | undefined {
  for (const text of [name, automationId]) {
    const word = findDestructiveWord(text);
    if (word) return { word, text };
  }
  return undefined;
}

/** True when a desktop control's name or automation id has a destructive word (destructiveWordOf). */
export function looksDestructive(name: string, automationId: string): boolean {
  return destructiveWordOf(name, automationId) !== undefined;
}

/** One lenient pass: every run of valid `%XX` escapes is decoded (as UTF-8, else byte by byte); malformed `%` is kept. */
function decodeOnce(s: string): string {
  return s.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try { return decodeURIComponent(run); } catch { return run.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))); }
  });
}

/**
 * Percent-decodes up to five times (so `%2563ancel` reads as `cancel`). Lenient, as servers are: a malformed escape
 * (`%ZZ`, a cut UTF-8 sequence) does not stop the decoding of the rest.
 */
function decodeRepeatedly(s: string): string {
  let out = s;
  for (let i = 0; i < 5; i++) {
    const next = decodeOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** True when a URL query (`?a=b&c=d`, `+` read as a space) names a destructive action once decoded. */
function destructiveQuery(search: string): boolean {
  return isDestructive(decodeRepeatedly(search.replace(/\+/g, ' ')));
}

/** True when a parsed URL's decoded path or query names a destructive action. */
function destructivePathOrQuery(u: URL): boolean {
  return isDestructive(decodeRepeatedly(u.pathname)) || destructiveQuery(u.search);
}

/**
 * True when a URL's decoded path or query names a destructive action (`/orders/7?action=cancel`, `/admin/purge`,
 * `?op=%63ancel`). `+` in the query reads as a space. Host and fragment are not checked. Text that is not a URL is
 * checked as it is.
 */
export function isDestructiveUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw, 'http://placeholder.invalid'); } catch { return isDestructive(decodeRepeatedly(raw)); }
  return destructivePathOrQuery(u);
}

/** The last start URL parsed, so a navigation does not parse policy.startUrl again (null: not a URL, nothing exempt). */
let lastStart: { raw: string; url: URL | null } | undefined;
function startUrlOf(raw: string): URL | null {
  if (lastStart?.raw !== raw) lastStart = { raw, url: URL.canParse(raw) ? new URL(raw) : null };
  return lastStart.url;
}

/**
 * Agent and prove sessions (`refuseDestructiveNavigation`, set by noWritePolicy): checkRequest refuses a main-frame
 * navigation whose decoded path or query names a destructive action as a write, which ends the run (policy_violation).
 * A GET can change something on a site, and injected page text can steer the model towards one. The start URL (as
 * typed) is exempt, and so is the path of a declared login page (its query is still checked). Sub-frames and
 * sub-resources are not checked. The violation shows no query.
 *
 * checkRequest calls this only for an http(s) main-frame navigation under such a policy, with the URL it parsed and
 * whether that URL is a declared login page. A redirect hop is checked by the session's redirect guard
 * (browser/redirects.ts), through checkRequest, before the browser sends it: a destructive hop ends the run.
 */
export function destructiveNavigation(policy: PortalPolicy, u: URL, loginPage: boolean): boolean {
  const start = startUrlOf(policy.startUrl);
  if (start && start.host === u.host && start.pathname === u.pathname && start.search === u.search) return false;
  return loginPage ? destructiveQuery(u.search) : destructivePathOrQuery(u);
}
