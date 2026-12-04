import data from './language-words.json' with { type: 'json' };
import { fold, INVISIBLE } from './fold.js';

// The write and destructive word lists per language, read from language-words.json: the one file the engine, the desktop
// runner and the recorder share. Its `about` text is the full description of the matching rules; this code follows it.
// A control whose name or automation id has one of the words is a write that a person must approve, or a destructive
// control the repair and probe modes refuse. A word that is missing is a write nobody approves: all five languages are
// always read, and the file is checked when this module loads.
// This logic exists twice, here and in the runner's LanguageWords.cs (the recorder links the runner's files). The shared
// test fixture (test/fixtures/language-words.json), the inventory (language-words-inventory.json), invisible-ranges.json,
// recorded-write-clicks.json and the test that compares the embedded file's bytes keep the two in step.

export const LANGUAGES = ['en', 'de', 'fr', 'es', 'ja'] as const;
export type Language = (typeof LANGUAGES)[number];

export interface LanguageWords {
  match: 'word' | 'substring';
  write: string[];
  writeWhole: string[];
  destructive: string[];
  destructiveWhole: string[];
  contextAfter: string[];
}

const FILE = 'language-words.json';

/** JavaScript's `\s` plus U+0085 (and U+FEFF): the white space both runtimes read, character for character. */
const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
const WS_EDGE = new RegExp(`^[${WS}]|[${WS}]$`);

const TOP_KEYS = ['about', 'settings', 'languages'];
const LANGUAGE_KEYS = ['match', 'write', 'writeWhole', 'destructive', 'destructiveWhole', 'contextAfter'];

export interface WordLimits {
  /** UTF-16 units: a control's name or automation id longer than this is read as a write and as destructive. */
  maxNameLength: number;
  /** The same for a window's title or one static text. */
  maxWindowTextLength: number;
}

function strings(file: string, where: string, v: unknown): string[] {
  if (!Array.isArray(v)) throw new Error(`${file}: ${where} must be a list of strings`);
  v.forEach((x, i) => {
    if (typeof x !== 'string' || x.trim() === '' || WS_EDGE.test(x)) {
      throw new Error(`${file}: ${where}[${i}] must be a non-empty string without white space at its ends`);
    }
  });
  return v as string[];
}

function limit(file: string, settings: Record<string, unknown>, key: keyof WordLimits): number {
  const v = settings[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000) throw new Error(`${file}: settings.${key} must be a whole number from 1 to 1000000`);
  return v;
}

/** Checks the word file's shape; the message names the file and the key. Exported for its test. */
export function validateWordFile(raw: unknown, file = FILE): { lists: Record<Language, LanguageWords>; limits: WordLimits } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: "languages" is missing`);
  const top = raw as Record<string, unknown>;
  for (const k of Object.keys(top)) if (!TOP_KEYS.includes(k)) throw new Error(`${file}: "${k}" is not a known key`);
  const langs = top.languages as Record<string, Record<string, unknown>> | undefined;
  if (!langs || typeof langs !== 'object') throw new Error(`${file}: "languages" is missing`);
  const settings = top.settings as Record<string, unknown> | undefined;
  if (!settings || typeof settings !== 'object') throw new Error(`${file}: "settings" is missing`);
  for (const k of Object.keys(settings)) if (k !== 'maxNameLength' && k !== 'maxWindowTextLength') throw new Error(`${file}: settings.${k} is not a known key`);
  const limits = { maxNameLength: limit(file, settings, 'maxNameLength'), maxWindowTextLength: limit(file, settings, 'maxWindowTextLength') };
  for (const k of Object.keys(langs)) if (!(LANGUAGES as readonly string[]).includes(k)) throw new Error(`${file}: languages.${k} is not a known language`);
  const out = {} as Record<Language, LanguageWords>;
  for (const l of LANGUAGES) {
    const e = langs[l];
    if (!e || typeof e !== 'object') throw new Error(`${file}: languages.${l} is missing`);
    for (const k of Object.keys(e)) if (!LANGUAGE_KEYS.includes(k)) throw new Error(`${file}: languages.${l}.${k} is not a known key`);
    if (e.match !== 'word' && e.match !== 'substring') throw new Error(`${file}: languages.${l}.match must be "word" or "substring"`);
    if (e.match === 'substring' && e.contextAfter === undefined) throw new Error(`${file}: languages.${l}.contextAfter is required for "substring"`);
    const list = (k: string, optional = false) => (optional && e[k] === undefined ? [] : strings(file, `languages.${l}.${k}`, e[k]));
    out[l] = {
      match: e.match, write: list('write'), writeWhole: list('writeWhole'), destructive: list('destructive'),
      destructiveWhole: list('destructiveWhole'), contextAfter: list('contextAfter', true),
    };
  }
  return { lists: out, limits };
}

// ---- Reading a text ----

/** What a refusal names when a text has a character that cannot be read safely (unassigned, or a bidirectional override). */
export const UNREADABLE_CHARACTER = 'a character that cannot be read';
/** What a refusal names when a text is too long to be a label. */
export const TOO_LONG = 'its name is too long to read';

const NARROW = /[  -   ]/g;
const WS_RUN = new RegExp(`[${WS}]+`, 'g');
const BETWEEN_JAPANESE = new RegExp(`(?<=[^\\x00-\\x7f])[${WS}]+(?=[^\\x00-\\x7f])`, 'g');
const HYPHEN_BETWEEN_KATAKANA = /(?<=[゠-ヿ])[-‐−－](?=[゠-ヿ])/g;
const LOWER_UPPER = /(\p{Ll})(\p{Lu})/gu;
const UPPER_UPPER_LOWER = /(\p{Lu})(\p{Lu}\p{Ll})/gu;
const DASHES = /[_\-‐-―]+/g;
const PLAIN_SEPARATORS = /[_.\-‐-―]+/g;
const SINGLES = /(?<![a-z0-9])[a-z](?: [a-z])+(?![a-z0-9])/g;
const NOT_READABLE = /[\p{Cn}‭‮]/u;
const NOT_EDGE = /[\p{L}\p{N}\p{M}]/u;
/** The longest whole-text entry reading: a longer text is no answer word. */
const WHOLE_MAX = 64;

/** Whether the code point at `i` ends a word: anything that is not a letter, a digit or a mark. */
const edgeAt = (s: string, i: number): boolean => !NOT_EDGE.test(String.fromCodePoint(s.codePointAt(i)!));

/** `btnPost` to `btn Post`, `save_as` to `save as`: the words a camel-case or snake-case id is made of. */
const splitWords = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.\-]+/g, ' ');
/** An accelerator mark inside a word (Sa&ve) is removed; the curly and other apostrophes become the plain one. */
const prepare = (s: string): string => s.replace(/&/g, '').replace(/[‘’ʼ´′＇]/g, "'");
const ss = (s: string): string => s.replaceAll('ß', 'ss');

/** Latin text, camelCase split (SaVe is `sa ve`): the denylist's fold, lower case, the German sharp s as ss. */
const latinSplit = (s: string, sharpS = true): string => {
  const t = splitWords(prepare(s));
  const f = fold(t).chars.join('').replace(LOWER_UPPER, '$1 $2').replace(UPPER_UPPER_LOWER, '$1 $2')
    .replace(DASHES, ' ').replace(WS_RUN, ' ').toLowerCase();
  return sharpS ? ss(f) : f;
};
/** Latin text with the case left alone (SaVe is `save`). */
const latinPlain = (s: string): string => ss(fold(prepare(s)).chars.join('').replace(PLAIN_SEPARATORS, ' ').replace(WS_RUN, ' ').toLowerCase());
/** Single letters spaced or dotted out (`s a v e`) joined. */
const joinSingles = (s: string): string => s.replace(SINGLES, (m) => m.replaceAll(' ', ''));
const latinViews = (s: string): string[] => {
  const plain = latinPlain(s);
  // The fourth view keeps ß as it is: next to a word it is no letter a-z (Saveß).
  const views = [latinSplit(s), plain, joinSingles(plain), latinSplit(s, false)];
  // A narrow space inside a word (Sa ve with U+00A0) is read as no space at all; this only adds matches.
  const narrow = s.replace(NARROW, '');
  if (narrow !== s) views.push(latinSplit(narrow), latinPlain(narrow));
  return views;
};

/** Removes a trailing accelerator such as ` (Y)` (with the white space around it). A loop, not a pattern, so a long text costs linear time. */
function stripAccelerator(s: string): string {
  const isWs = (c: string) => WS_EDGE.test(c);
  let e = s.length;
  while (e > 0 && isWs(s[e - 1]!)) e--;
  if (e >= 3 && s[e - 1] === ')' && /[a-z]/.test(s[e - 2]!) && s[e - 3] === '(') {
    e -= 3;
    while (e > 0 && isWs(s[e - 1]!)) e--;
    return s.slice(0, e);
  }
  return s;
}
/** Cuts the characters at both ends that `isEdge` accepts (one pass from each end). */
function trimEdges(s: string, isEdge: (c: string) => boolean): string {
  const a = [...s];
  let i = 0;
  let j = a.length;
  while (i < j && isEdge(a[i]!)) i++;
  while (j > i && isEdge(a[j - 1]!)) j--;
  return a.slice(i, j).join('');
}
const bareLatin = (s: string): string => trimEdges(stripAccelerator(s), (c) => !/[a-z0-9]/.test(c));
const bareKana = (s: string): string => trimEdges(stripAccelerator(s), (c) => !NOT_EDGE.test(c));
/** The whole-text readings of a text: itself, and what stands before its first comma (`Ja, fortfahren`). */
function wholeCandidates(v: string, bare: (s: string) => string): string[] {
  const out = [bare(v)];
  const comma = v.search(/[,、]/);
  if (comma > 0) out.push(bare(v.slice(0, comma)));
  return out.filter((c) => c.length > 0 && c.length <= WHOLE_MAX);
}

/**
 * Japanese text: invisible characters dropped, NFKC, marks other than the two voicing marks dropped, lower case. Two
 * readings: tight (white space between Japanese characters removed: 削　除) and loose (white space as one space, so
 * where a word ends in running text can be seen: 送信 キャンセル). A hyphen between two katakana is the long vowel mark
 * (セ-ブ), and the result is composed again (テ and a spacing voiced mark are デ).
 */
const kanaViews = (s: string): string[] => {
  const kept = [...s.replace(/&/g, '')].filter((c) => !INVISIBLE.test(c)).join('').normalize('NFKC')
    .replace(/\p{M}/gu, (m) => (m === '゙' || m === '゚' ? m : ''));
  const finish = (x: string) => x.replace(HYPHEN_BETWEEN_KATAKANA, 'ー').normalize('NFC').toLowerCase();
  const loose = finish(kept.replace(WS_RUN, ' '));
  const tight = finish(kept.replace(BETWEEN_JAPANESE, '').replace(WS_RUN, ' '));
  return tight === loose ? [tight] : [tight, loose];
};
const kanaView = (s: string): string => kanaViews(s)[0]!;

const transliterate = (s: string): string => s.replaceAll('ä', 'ae').replaceAll('ö', 'oe').replaceAll('ü', 'ue').replaceAll('Ä', 'Ae').replaceAll('Ö', 'Oe').replaceAll('Ü', 'Ue').replaceAll('ß', 'ss');
/** An entry as it is matched, plus its ae/oe/ue spelling when it has an umlaut. */
const entryForms = (entry: string, latin: boolean): string[] => {
  if (!latin) return [kanaView(entry)];
  const forms = [latinSplit(entry)];
  if (/[äöüÄÖÜß]/.test(entry)) forms.push(latinSplit(transliterate(entry)));
  return forms;
};

// ---- The compiled lists ----

type Kind = 'write' | 'destructive';
interface Compiled {
  latin: RegExp | null;
  /** The folded forms of the word entries, to the entry as the file spells it (what a message shows). */
  shown: Map<string, string>;
  latinWhole: Map<string, string>;
  kana: string[];
  kanaWhole: Map<string, string>;
  after: string[];
}

function compile(kind: Kind, lists: Record<Language, LanguageWords>, file: string, languages: readonly Language[] = LANGUAGES): Compiled {
  const shown = new Map<string, string>();
  const latinWords = new Set<string>();
  const latinWhole = new Map<string, string>();
  const kana: string[] = [];
  const kanaWhole = new Map<string, string>();
  const after: string[] = [];
  for (const l of languages) {
    const e = lists[l];
    const latin = e.match === 'word';
    const where = (k: string) => `${file}: languages.${l}.${k}`;
    const add = (entry: string, key: string, whole: boolean) => {
      for (const f of entryForms(entry, latin)) {
        if (f === '') throw new Error(`${where(key)}: ${JSON.stringify(entry)} is empty after folding`);
        if (latin && !/^[a-z0-9' ]+$/.test(f)) throw new Error(`${where(key)}: ${JSON.stringify(entry)} has a character that does not fold to a-z, 0-9 or an apostrophe`);
        if (!/[\p{L}\p{N}]/u.test(f)) throw new Error(`${where(key)}: ${JSON.stringify(entry)} has no letter or digit`);
        if (whole) (latin ? latinWhole : kanaWhole).set(f, entry);
        else if (latin) { latinWords.add(f); if (!shown.has(f)) shown.set(f, entry); } else { kana.push(f); shown.set(f, entry); }
      }
    };
    (kind === 'write' ? e.write : e.destructive).forEach((w) => add(w, kind, false));
    (kind === 'write' ? e.writeWhole : e.destructiveWhole).forEach((w) => add(w, `${kind}Whole`, true));
    if (!latin) e.contextAfter.forEach((c) => { const f = kanaView(c); if (f === '') throw new Error(`${where('contextAfter')}: ${JSON.stringify(c)} is empty after folding`); after.push(f); });
  }
  // A letter a-z next to a word is a miss; a digit is not (btnSave2: form designers number their controls).
  const alt = [...latinWords].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return { latin: alt ? new RegExp(`(?<![a-z])(${alt})(?![a-z])`) : null, shown, latinWhole, kana, kanaWhole, after };
}

function build(raw: unknown, file: string) {
  const { lists, limits } = validateWordFile(raw, file);
  return { lists, limits, tables: { write: compile('write', lists, file), destructive: compile('destructive', lists, file) } as Record<Kind, Compiled> };
}

/** Checks a word file as it is read at load: its shape, and that every entry folds to something the matcher can use. Throws an Error naming the file and the key. */
export function checkWordFile(raw: unknown, file = FILE): void {
  build(raw, file);
}

const { lists: LISTS, limits: LIMITS, tables: TABLES } = build(data, FILE);
/** The destructive words of the languages other than English, for the browser agent (BEYOND_ENGLISH). */
const BEYOND_ENGLISH_TABLE = compile('destructive', LISTS, FILE, ['de', 'fr', 'es', 'ja']);

/** The length limits the file sets, for tests and tools. */
export function wordLimits(): WordLimits {
  return { ...LIMITS };
}

function actionAfter(kana: string, end: number, after: string[]): boolean {
  return end >= kana.length || edgeAt(kana, end) || after.some((c) => kana.startsWith(c, end));
}

function find(text: string | undefined, kind: Kind, running: boolean): string | undefined {
  if (!text) return undefined;
  // Fail closed, on the raw text before anything reads it: too long to be a label, a character nobody can read safely.
  if (text.length > (running ? LIMITS.maxWindowTextLength : LIMITS.maxNameLength)) return TOO_LONG;
  if (NOT_READABLE.test(text)) return UNREADABLE_CHARACTER;
  return match(text, TABLES[kind], running);
}

/** The entry of `c` that `text` has, read as the file's `about` describes, or undefined. */
function match(text: string, c: Compiled, running: boolean): string | undefined {
  const views = latinViews(text);
  if (c.latin) for (const v of views) { const m = c.latin.exec(v); if (m) return c.shown.get(m[1]!); }
  for (const v of views) for (const b of wholeCandidates(v, bareLatin)) { const w = c.latinWhole.get(b); if (w) return w; }
  for (const kana of kanaViews(text)) {
    for (const w of c.kana) {
      for (let i = kana.indexOf(w); i >= 0; i = kana.indexOf(w, i + 1)) {
        if (!running || actionAfter(kana, i + w.length, c.after)) return c.shown.get(w);
      }
    }
    for (const b of wholeCandidates(kana, bareKana)) { const whole = c.kanaWhole.get(b); if (whole) return whole; }
  }
  return undefined;
}

/**
 * The write word a control's text has (the entry as the file spells it), or undefined. `running`: the text is a window's
 * title or static text, where a Japanese word counts only used as an action (see the file's `about`).
 */
export function findWriteWord(text: string | undefined, running = false): string | undefined {
  return find(text, 'write', running);
}

/** The destructive word a control's text has, or undefined. */
export function findDestructiveWord(text: string | undefined): string | undefined {
  return find(text, 'destructive', false);
}

/**
 * The German, French, Spanish or Japanese destructive word a text has (Löschen, Supprimer, Eliminar, 削除), read with
 * the same matching rules, or undefined. The browser agent's isDestructive (policy/destructive.ts) adds it to its English
 * DENYLIST. Without the desktop's fail-closed rules: a long text or an unknown code point is read like any other, as the
 * DENYLIST reads it, because the browser reads page texts and addresses, not only controls' names.
 */
export function findDestructiveWordBeyondEnglish(text: string): string | undefined {
  return text ? match(text, BEYOND_ENGLISH_TABLE, false) : undefined;
}

/** `("buchen" in "Beleg buchen")`: what a refusal shows, the text cut to a safe length and without control characters. A text that was too long is not quoted. */
export function quoteHit(word: string, text: string): string {
  if (word === TOO_LONG) return `(${word} (${text.length} characters))`;
  const clean = [...text].filter((c) => !INVISIBLE.test(c) && !/\p{Cc}/u.test(c)).join('').replace(/"/g, "'");
  const cut = [...clean];
  return `("${word}" in "${cut.length > 40 ? `${cut.slice(0, 40).join('')}…` : clean}")`;
}

/** The lists as the file holds them, for tests and tools. */
export function wordLists(): ({ language: Language } & LanguageWords)[] {
  return LANGUAGES.map((language) => ({ language, ...LISTS[language] }));
}
