// `npx n8n-nodes-rpa site-login sheet [--from try-result.json]`: every field of an RPA Site Login, by the name n8n shows,
// with what to fill in, for the person who makes the credential in n8n (an agent cannot make one). With --from, the
// lines a try found the Site Login needs (siteLoginNeeds: pages, sites, forms) are added to their fields; the ones only
// the steps name (labelled declared: a goto, a submit or a download's via the try never saw) are shown apart, to check
// before adding. Offline: the file is only read. Only siteLoginNeeds is read from it, each line checked for its field's format; nothing else in the
// try result reaches the output, and no field shows a secret: the person types those.
import { PlaywrightSiteLoginApi } from '../credentials/PlaywrightSiteLoginApi.credentials.js';
import { failure, isObj, parseJson, readArgs, readTextFile, usageAnswer } from './command.mjs';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { SITE_LOGIN_SHEET_USAGE } from './options.mjs';

const COMMAND = 'site-login sheet';
/** A try result is small: anything larger is not one. */
const MAX_BYTES = 1024 * 1024;
const MAX_LINES = 50;
const MAX_LINE = 300;

type Need = 'pages' | 'sites' | 'forms';
/** Each line of a need, in its field's own format (the try writes them so). */
const FORMAT: Record<Need, RegExp> = {
  pages: /^[A-Za-z0-9.-]+(?::\d{1,5})?\/[^\s]*$/,
  sites: /^[A-Za-z0-9.-]+(?::\d{1,5})?$/,
  forms: /^[A-Z]{3,7} [A-Za-z0-9.-]+(?::\d{1,5})?\/[^\s]*$/,
};

/** What the sheet says of each field, by its name on the credential. */
const FIELDS: Record<string, { typed?: true; secret?: true; need?: Need; how: string }> = {
  loginUrl: { how: 'The page where the sign-in starts, such as https://example.com/login. A run starts there when the steps do not say where.' },
  username: {
    typed: true,
    how: "The account's user name, typed by the person. For one bot with many logins, an expression that reads each login's item with a test account after ??: {{ $json.username ?? '<a test account>' }}.",
  },
  password: { typed: true, secret: true, how: "Typed by the person in n8n, never sent to anyone. For many logins: {{ $json.password ?? '<a test password>' }}." },
  totpSecret: {
    typed: true,
    secret: true,
    how: 'Only when the site asks for an authenticator code: the key behind its QR code (letters A to Z and digits 2 to 7), or the otpauth://totp/ link. Typed by the person. For many logins: {{ $json.totpSecret ?? \'\' }}.',
  },
  navHosts: { need: 'sites', how: 'Every host the browser opens, one per line: the login page\'s host, each host the sign-in redirects to (an identity provider) and the site itself.' },
  subresourceHosts: { how: 'Hosts the site loads scripts, styles or images from, one per line. Empty means only the sites above; a run that is stopped names the host to add.' },
  frameHosts: { how: 'Hosts embedded frames load (a CAPTCHA widget), one per line. Usually empty.' },
  login: {
    need: 'pages',
    how: 'Every address of the sign-in, as host/path, one per line: each page the address bar shows (user name, password, code) and each address a sign-in form posts to. '
      + "Empty allows the Login Page URL's page alone, and a list replaces it: list that page too (a try's lines name it while the field is empty).",
  },
  allowedSubmits: { need: 'forms', how: 'The forms the approved steps submit, as METHOD host/path, one per line (each submit step). Everything else stays read-only.' },
  approversMayAllowRequests: { how: 'Leave it off (the default): a request the approver ticks must then be listed in Forms It May Submit too.' },
  readPosts: { how: 'Only for a site that posts to read data (SAP, for example): those POST requests as POST host/path, one per line. Usually empty.' },
  requireInstancePolicy: {
    how: "The owner's choice: on, the sign-in is used only on an n8n process that runs under the instance policy (RPA_POLICY_FILE). Off (the default) when the instance has none.",
  },
};

export interface SheetField {
  /** The field's name as n8n shows it. */
  field: string;
  /** The field's name on the credential. */
  key: string;
  /** The person types it (the user name and the secrets), and the sheet never holds a value for it. */
  typedByPerson: boolean;
  /** A secret: typed by the person, never shared with anyone. */
  secret: boolean;
  /** What to fill in: empty when there is nothing to say yet (never for a field the person types). */
  value?: string | boolean;
  /** Lines the try found the field needs (seen in its run): add them to what it holds. */
  add?: string[];
  /**
   * Lines only the steps name (a goto, a submit or a download's via), never seen in the try's run: the person checks
   * each is right before adding it.
   */
  declared?: string[];
  how: string;
}

const failed = (code: string, message: string, fix: string): Outcome => failure(COMMAND, code, message, fix);
const NOT_A_TRY = failed('NOT_A_TRY_RESULT', 'The --from file is not a try result: it has no envelope, no try data and no siteLoginNeeds.', "Give the try's answer as RPA: Coding agent access returned it: its envelope, or the envelope's data.");

/** The try's result in what the file holds: an item list, an item, { envelope }, the envelope, or its data. */
function tryResultOf(doc: unknown): { result: Record<string, unknown> } | Outcome {
  let v: unknown = Array.isArray(doc) && doc.length === 1 ? doc[0] : doc;
  if (isObj(v) && isObj(v.json)) v = v.json;
  if (isObj(v) && isObj(v.envelope)) v = v.envelope;
  if (isObj(v) && typeof v.ok === 'boolean') {
    if (v.command !== 'try') return NOT_A_TRY;
    if (!v.ok) return failed('TRY_FAILED', 'The try result is a failure: it says what stopped the try, and holds no Site Login changes.', 'Fix what its error says, try again, and give the new result.');
    v = v.data;
  }
  if (!isObj(v) || !('siteLoginNeeds' in v || typeof v.upTo === 'number' || Array.isArray(v.trace))) return NOT_A_TRY;
  return { result: v };
}

/** The lines of one need that fit its field's format, cleaned for a terminal; the rest are counted. */
function linesOf(need: Need, raw: unknown): { lines: string[]; skipped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const lines = [...new Set(list.filter((l): l is string => typeof l === 'string').map((l) => printable(l).trim()).filter((l) => l.length <= MAX_LINE && FORMAT[need].test(l)))].slice(0, MAX_LINES);
  return { lines, skipped: list.length - lines.length };
}

/** What a try found, by field: the lines it saw in its run, and the lines only the steps declare. */
export interface Needs { seen: Partial<Record<Need, string[]>>; declared: Partial<Record<Need, string[]>> }

function readTry(path: string): { needs: Needs; skipped: number } | Outcome {
  const fix = "Give the path of a file that holds the try's answer.";
  const text = readTextFile(path, MAX_BYTES, {
    notFile: failed('FILE_NOT_READ', 'The --from file is not a file.', fix),
    tooLarge: failed('FILE_TOO_LARGE', 'The --from file is too large for a try result (over 1 MB).', "Give the try's answer alone, as RPA: Coding agent access returned it."),
    unreadable: failed('FILE_NOT_READ', 'The --from file could not be read: there is no such file, or this user may not read it.', fix),
  });
  if (typeof text !== 'string') return text;
  const json = parseJson(text);
  if (!json) return failed('NOT_JSON', 'The --from file is not valid JSON.', "Save the try's answer as JSON, as RPA: Coding agent access returned it.");
  const read = tryResultOf(json.value);
  if ('env' in read) return read;
  const raw = isObj(read.result.siteLoginNeeds) ? read.result.siteLoginNeeds : {};
  // A line labelled declared was only named by the steps; any other line (labelled seen, or a try without labels) was seen.
  const labels = isObj(raw.labels) ? raw.labels : {};
  const declaredLines = new Set(Object.entries(labels).filter(([, v]) => v === 'declared').map(([k]) => printable(k).trim()));
  const needs: Needs = { seen: {}, declared: {} };
  let skipped = 0;
  for (const need of ['pages', 'sites', 'forms'] as const) {
    const { lines, skipped: s } = linesOf(need, raw[need]);
    skipped += s;
    const seen = lines.filter((l) => !declaredLines.has(l));
    const declared = lines.filter((l) => declaredLines.has(l));
    if (seen.length) needs.seen[need] = seen;
    if (declared.length) needs.declared[need] = declared;
  }
  return { needs, skipped };
}

/** Every field of the RPA Site Login, in n8n's order, with what to fill in and the lines the try found it needs. */
export function sheet(needs: Needs = { seen: {}, declared: {} }): SheetField[] {
  return new PlaywrightSiteLoginApi().properties.filter((p) => p.type !== 'notice').map((p) => {
    const what = FIELDS[p.name];
    if (!what) throw new Error(`site-login sheet: nothing says what to fill in ${p.name}`);
    const add = what.need ? needs.seen[what.need] : undefined;
    const declared = what.need ? needs.declared[what.need] : undefined;
    return {
      field: p.displayName,
      key: p.name,
      typedByPerson: what.typed === true,
      secret: what.secret === true,
      ...(what.typed ? {} : { value: p.type === 'boolean' ? p.default === true : '' }),
      ...(add ? { add } : {}),
      ...(declared ? { declared } : {}),
      how: what.how,
    };
  });
}

/** What the sheet says above the lines only the steps name. */
export const DECLARED_NOTE = 'Only the steps name these (a goto, a submit or a download through a form); the try never saw them. Check each is right before you add it.';

function textOf(fields: SheetField[], found: boolean, skipped: number): string {
  const lines = ['RPA Site Login: what to fill in, field by field (in n8n: Credentials → Create credential → RPA Site Login).', ''];
  for (const f of fields) {
    lines.push(f.secret ? `${f.field} (secret: the person types it, never shares it)` : f.typedByPerson ? `${f.field} (typed by the person)`
      : f.add ? `${f.field}: add these lines` : f.declared ? `${f.field}: check these lines before adding them` : f.field);
    for (const l of f.add ?? []) lines.push(`    ${l}`);
    if (f.declared) {
      lines.push(`  ${DECLARED_NOTE}`);
      for (const l of f.declared) lines.push(`    ${l}`);
    }
    lines.push(`  ${f.how}`);
  }
  if (found) lines.push('', 'The lines to add come from the try: keep what the fields hold already.');
  if (skipped) lines.push(`${skipped} line${skipped === 1 ? '' : 's'} of the try result did not fit the field's format and were left out.`);
  return lines.join('\n');
}

/** `site-login sheet` with its arguments (after `site-login sheet`). */
export function siteLoginSheet(argv: string[]): Outcome {
  const args = readArgs(COMMAND, argv, SITE_LOGIN_SHEET_USAGE, { from: { type: 'string' } });
  if ('env' in args) return args;
  const { values, positionals } = args;
  if (values.help) return usageAnswer(COMMAND, SITE_LOGIN_SHEET_USAGE);
  if (positionals.length) return usageError(COMMAND, 'site-login sheet takes no arguments: give the try result with --from.', SITE_LOGIN_SHEET_USAGE);
  let needs: Needs = { seen: {}, declared: {} };
  let skipped = 0;
  if (values.from !== undefined) {
    const read = readTry(values.from);
    if ('env' in read) return read;
    ({ needs, skipped } = read);
  }
  const fields = sheet(needs);
  const found = Object.keys(needs.seen).length + Object.keys(needs.declared).length > 0;
  return { env: { ok: true, command: COMMAND, data: { fields, ...(values.from !== undefined ? { fromTry: { found, skipped } } : {}) } }, text: textOf(fields, found, skipped) };
}
