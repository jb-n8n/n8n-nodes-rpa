import data from './language-words.json' with { type: 'json' };
import { normalizeForDenylist } from './destructive.js';

// The write and destructive word lists per language (language-words.json, which the desktop runner embeds too, so the
// two sides read one file). A control whose name or automation id has one of these words is a write that a person must
// approve, or a destructive control the repair and probe modes refuse. A word that is missing here is a write nobody
// approves, so an unknown or missing language setting never narrows the check: English is always on, and with no setting
// every language is.

export const LANGUAGES = ['en', 'de', 'fr', 'es', 'ja'] as const;
export type Language = (typeof LANGUAGES)[number];

interface LanguageEntry {
  match: 'word' | 'substring';
  write: string[];
  writeWhole: string[];
  destructive: string[];
  destructiveWhole: string[];
}
const LISTS = data.languages as Record<Language, LanguageEntry>;

/**
 * The languages a setting turns on. No setting (undefined, null, not a list), an empty list, or a list with a code that is
 * not a language here: all of them, so a typo or a wrong value never narrows the check. A list of known codes turns on
 * those; English is always on, so a setting can add to today's English check but never remove it. A code is compared in
 * lower case and by its first part (`de-DE` is `de`). The runner's policy file refuses an unknown code outright.
 */
export function resolveLanguages(setting?: unknown): Language[] {
  if (!Array.isArray(setting) || setting.length === 0) return [...LANGUAGES];
  const on = new Set<Language>(['en']);
  for (const code of setting) {
    const base = typeof code === 'string' ? code.trim().toLowerCase().split(/[-_]/)[0] : '';
    const lang = LANGUAGES.find((l) => l === base);
    if (!lang) return [...LANGUAGES];
    on.add(lang);
  }
  return LANGUAGES.filter((l) => on.has(l));
}

/** `btnPost` to `btn Post`, `save_as` to `save as`: the words a camel-case or snake-case id is made of. */
const splitWords = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.\-]+/g, ' ');
const INVISIBLE_CHARS = /[­​-‍⁠﻿]/gu;
const TRANSLITERABLE = /[äöüÄÖÜß]/;

/** Latin text as the lists see it: the denylist's fold (case, accents, look-alikes), and the German sharp s as ss. */
const latinView = (s: string): string => normalizeForDenylist(splitWords(s)).replaceAll('ß', 'ss');
/** Japanese text as the lists see it: invisible characters dropped, NFKC (full-width Latin and half-width katakana). Kana keep their voicing marks. */
const kanaView = (s: string): string => splitWords(s).replace(INVISIBLE_CHARS, '').normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

const transliterate = (s: string): string => s.replaceAll('ä', 'ae').replaceAll('ö', 'oe').replaceAll('ü', 'ue').replaceAll('Ä', 'Ae').replaceAll('Ö', 'Oe').replaceAll('Ü', 'Ue').replaceAll('ß', 'ss');
/** An entry as it is matched, plus its ae/oe/ue spelling when it has an umlaut. */
const entryForms = (entry: string, latin: boolean): string[] => {
  if (!latin) return [kanaView(entry)];
  const forms = [latinView(entry)];
  if (TRANSLITERABLE.test(entry)) forms.push(latinView(transliterate(entry)));
  return forms;
};

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A whole-text entry is compared without an accelerator such as `(Y)` and without punctuation around it. */
const bare = (s: string): string => s.replace(/\s*\(\s*[a-z]\s*\)\s*$/u, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

type Kind = 'write' | 'destructive';
interface Compiled {
  latin: RegExp | null;
  latinWhole: Set<string>;
  kana: string[];
  kanaWhole: Set<string>;
}
const compiled = new Map<string, Compiled>();

function compile(languages: readonly Language[], kind: Kind): Compiled {
  const key = `${kind}:${languages.join(',')}`;
  let c = compiled.get(key);
  if (c) return c;
  const latinWords = new Set<string>();
  const latinWhole = new Set<string>();
  const kana: string[] = [];
  const kanaWhole = new Set<string>();
  for (const l of languages) {
    const e = LISTS[l];
    const latin = e.match === 'word';
    const words = kind === 'write' ? e.write : e.destructive;
    const whole = kind === 'write' ? e.writeWhole : e.destructiveWhole;
    for (const w of words) for (const f of entryForms(w, latin)) { if (latin) latinWords.add(f); else kana.push(f); }
    for (const w of whole) for (const f of entryForms(w, latin)) (latin ? latinWhole : kanaWhole).add(f);
  }
  const alt = [...latinWords].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  c = {
    latin: alt ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'u') : null,
    latinWhole,
    kana,
    kanaWhole,
  };
  compiled.set(key, c);
  return c;
}

function matches(text: string, kind: Kind, languages: readonly Language[]): boolean {
  if (!text) return false;
  const c = compile(languages, kind);
  const latin = latinView(text);
  if (c.latin?.test(latin) || c.latinWhole.has(bare(latin))) return true;
  const kana = kanaView(text);
  return c.kana.some((w) => kana.includes(w)) || c.kanaWhole.has(bare(kana));
}

/** Whether a text, read as words, has a write word of the languages (default: all). */
export function hasWriteWordIn(text: string, languages: readonly Language[] = LANGUAGES): boolean {
  return matches(text, 'write', languages);
}

/** Whether a text, read as words, has a destructive word of the languages (default: all). */
export function hasDestructiveWordIn(text: string, languages: readonly Language[] = LANGUAGES): boolean {
  return matches(text, 'destructive', languages);
}

/** The lists, for tests and tools: `[language, kind, words]`. */
export function wordLists(): { language: Language; match: 'word' | 'substring'; write: string[]; writeWhole: string[]; destructive: string[]; destructiveWhole: string[] }[] {
  return LANGUAGES.map((language) => ({ language, ...LISTS[language] }));
}
