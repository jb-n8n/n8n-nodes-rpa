import data from './language-words.json' with { type: 'json' };
import { fold, INVISIBLE } from './fold.js';

// The write and destructive word lists per language, read from language-words.json: the one file the engine, the desktop
// runner and the recorder share. Its `about` text is the full description of the matching rules; this code follows it.
// A control whose name or automation id has one of the words is a write that a person must approve, or a destructive
// control the repair and probe modes refuse. A word that is missing is a write nobody approves: all five languages are
// always read, and the file is checked when this module loads.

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

function strings(file: string, where: string, v: unknown): string[] {
  if (!Array.isArray(v)) throw new Error(`${file}: ${where} must be a list of strings`);
  v.forEach((x, i) => { if (typeof x !== 'string' || x.trim() === '') throw new Error(`${file}: ${where}[${i}] must be a non-empty string`); });
  return v as string[];
}

/** Checks the word file's shape; the message names the file and the key. Exported for its test. */
export function validateWordFile(raw: unknown, file = FILE): Record<Language, LanguageWords> {
  const langs = (raw as { languages?: Record<string, Record<string, unknown>> } | null)?.languages;
  if (!langs || typeof langs !== 'object') throw new Error(`${file}: "languages" is missing`);
  const out = {} as Record<Language, LanguageWords>;
  for (const l of LANGUAGES) {
    const e = langs[l];
    if (!e || typeof e !== 'object') throw new Error(`${file}: languages.${l} is missing`);
    if (e.match !== 'word' && e.match !== 'substring') throw new Error(`${file}: languages.${l}.match must be "word" or "substring"`);
    const list = (k: string, optional = false) => (optional && e[k] === undefined ? [] : strings(file, `languages.${l}.${k}`, e[k]));
    out[l] = {
      match: e.match, write: list('write'), writeWhole: list('writeWhole'), destructive: list('destructive'),
      destructiveWhole: list('destructiveWhole'), contextAfter: list('contextAfter', true),
    };
  }
  return out;
}


// ---- Reading a text ----

const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
/** Characters that end a Japanese word in running text, and that edge a whole-text entry: ASCII punctuation, brackets and space, Latin-1 and general punctuation, CJK punctuation. */
const EDGE = '\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f\\u00a0-\\u00bf\\u2000-\\u206f\\u3000-\\u303f\\u30fb';
const EDGE_CHAR = new RegExp(`[${EDGE}]`);
const EDGE_RUN = new RegExp(`^[${EDGE}]+|[${EDGE}]+$`, 'g');

/** `btnPost` to `btn Post`, `save_as` to `save as`: the words a camel-case or snake-case id is made of. */
const splitWords = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.\-]+/g, ' ');
/** An accelerator mark inside a word (Sa&ve) is removed; curly apostrophes become the plain one. */
const prepare = (s: string): string => s.replace(/&/g, '').replace(/[‘’ʼ]/g, "'");
const ss = (s: string): string => s.replaceAll('ß', 'ss');

/** Latin text, camelCase split (SaVe is `sa ve`): the denylist's fold, lower case, the German sharp s as ss. */
const latinSplit = (s: string, sharpS = true): string => {
  const t = splitWords(prepare(s));
  return (sharpS ? ss : (x: string) => x)(fold(t).chars.join('')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/[_\-‐-―]+/g, ' ').replace(/\s+/g, ' ').toLowerCase());
};
/** Latin text with the case left alone (SaVe is `save`). */
const latinPlain = (s: string): string => ss(fold(prepare(s)).chars.join('').replace(/[_.\-‐-―]+/g, ' ').replace(/\s+/g, ' ').toLowerCase());
/** Single letters spaced or dotted out (`s a v e`) joined. */
const joinSingles = (s: string): string => s.replace(/(?<![a-z0-9])[a-z](?: [a-z])+(?![a-z0-9])/g, (m) => m.replaceAll(' ', ''));
const latinViews = (s: string): string[] => {
  const plain = latinPlain(s);
  // The last view keeps ß as it is: next to a word it is no letter a-z (Saveß), as it was for the old English rule.
  return [latinSplit(s), plain, joinSingles(plain), latinSplit(s, false)];
};
const ACCELERATOR = new RegExp(`[${WS}]*\\([a-z]\\)[${WS}]*$`);
const bareLatin = (s: string): string => s.replace(ACCELERATOR, '').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');

/**
 * Japanese text: invisible characters dropped, NFKC, marks other than the two voicing marks dropped, lower case. Two
 * readings: tight (white space between Japanese characters removed: 削　除) and loose (white space as one space, so
 * where a word ends in running text can be seen: 送信 キャンセル).
 */
const kanaViews = (s: string): string[] => {
  const kept = [...s.replace(/&/g, '')].filter((c) => !INVISIBLE.test(c)).join('').normalize('NFKC')
    .replace(/\p{M}/gu, (m) => (m === '\u3099' || m === '\u309a' ? m : ''));
  const loose = kept.replace(new RegExp(`[${WS}]+`, 'g'), ' ').toLowerCase();
  const tight = kept.replace(new RegExp(`(?<=[^\\x00-\\x7f])[${WS}]+(?=[^\\x00-\\x7f])`, 'g'), '').replace(new RegExp(`[${WS}]+`, 'g'), ' ').toLowerCase();
  return tight === loose ? [tight] : [tight, loose];
};
const kanaView = (s: string): string => kanaViews(s)[0]!;
const bareKana = (s: string): string => s.replace(ACCELERATOR, '').replace(EDGE_RUN, '');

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

function compile(kind: Kind, lists: Record<Language, LanguageWords>, file: string): Compiled {
  const shown = new Map<string, string>();
  const latinWords = new Set<string>();
  const latinWhole = new Map<string, string>();
  const kana: string[] = [];
  const kanaWhole = new Map<string, string>();
  const after: string[] = [];
  for (const l of LANGUAGES) {
    const e = lists[l];
    const latin = e.match === 'word';
    const where = (k: string) => `${file}: languages.${l}.${k}`;
    const add = (entry: string, key: string, whole: boolean) => {
      for (const f of entryForms(entry, latin)) {
        if (f === '') throw new Error(`${where(key)}: ${JSON.stringify(entry)} is empty after folding`);
        if (latin && !/^[a-z0-9' ]+$/.test(f)) throw new Error(`${where(key)}: ${JSON.stringify(entry)} has a character that does not fold to a-z, 0-9 or an apostrophe`);
        if (whole) (latin ? latinWhole : kanaWhole).set(f, entry);
        else if (latin) { latinWords.add(f); if (!shown.has(f)) shown.set(f, entry); } else { kana.push(f); shown.set(f, entry); }
      }
    };
    (kind === 'write' ? e.write : e.destructive).forEach((w) => add(w, kind, false));
    (kind === 'write' ? e.writeWhole : e.destructiveWhole).forEach((w) => add(w, `${kind}Whole`, true));
    if (!latin) e.contextAfter.forEach((c) => { const f = kanaView(c); if (f === '') throw new Error(`${where('contextAfter')}: ${JSON.stringify(c)} is empty after folding`); after.push(f); });
  }
  // A digit next to a destructive word does not stop it (btnDelete2), as the browser's list reads it; next to a write word it does.
  const edge = kind === 'write' ? 'a-z0-9' : 'a-z';
  const alt = [...latinWords].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return { latin: alt ? new RegExp(`(?<![${edge}])(${alt})(?![${edge}])`) : null, shown, latinWhole, kana, kanaWhole, after };
}

function build(raw: unknown, file: string) {
  const lists = validateWordFile(raw, file);
  return { lists, tables: { write: compile('write', lists, file), destructive: compile('destructive', lists, file) } as Record<Kind, Compiled> };
}

/** Checks a word file as it is read at load: its shape, and that every entry folds to something the matcher can use. Throws an Error naming the file and the key. */
export function checkWordFile(raw: unknown, file = FILE): void {
  build(raw, file);
}

const { lists: LISTS, tables: TABLES } = build(data, FILE);

function actionAfter(kana: string, end: number, after: string[]): boolean {
  return end >= kana.length || EDGE_CHAR.test(kana[end]!) || after.some((c) => kana.startsWith(c, end));
}

function find(text: string | undefined, kind: Kind, running: boolean): string | undefined {
  if (!text) return undefined;
  const c = TABLES[kind];
  const views = latinViews(text);
  if (c.latin) for (const v of views) { const m = c.latin.exec(v); if (m) return c.shown.get(m[1]!); }
  for (const v of [views[0]!, views[1]!]) { const w = c.latinWhole.get(bareLatin(v)); if (w) return w; }
  for (const kana of kanaViews(text)) {
    for (const w of c.kana) {
      for (let i = kana.indexOf(w); i >= 0; i = kana.indexOf(w, i + 1)) {
        if (!running || actionAfter(kana, i + w.length, c.after)) return c.shown.get(w);
      }
    }
    const whole = c.kanaWhole.get(bareKana(kana));
    if (whole) return whole;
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

/** `("buchen" in "Beleg buchen")`: what a refusal shows, the text cut to a safe length and without control characters. */
export function quoteHit(word: string, text: string): string {
  const clean = [...text].filter((c) => !INVISIBLE.test(c) && !/\p{Cc}/u.test(c)).join('').replace(/"/g, "'");
  const cut = [...clean];
  return `("${word}" in "${cut.length > 40 ? `${cut.slice(0, 40).join('')}…` : clean}")`;
}

/** The lists as the file holds them, for tests and tools. */
export function wordLists(): ({ language: Language } & LanguageWords)[] {
  return LANGUAGES.map((language) => ({ language, ...LISTS[language] }));
}
