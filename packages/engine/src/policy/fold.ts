/**
 * Characters that show nothing and are used to split a word past a filter: every format character (zero-width, joiners,
 * soft hyphen, bidirectional marks, invisible operators, tags), the variation selectors, and the fillers that render blank
 * (U+034F, U+115F, U+1160, U+17B4, U+17B5, U+180E, U+2800, U+3164, U+FFA0). The runner's IsInvisible is the same set
 * (a test compares them over every code point).
 */
export const INVISIBLE = /[\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\uffa0]/u;
/** Cyrillic and Greek letters that render like Latin ones. */
const HOMOGLYPHS: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', ӏ: 'l', һ: 'h', ı: 'i',
  А: 'A', В: 'B', Е: 'E', Ё: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S', Ԁ: 'D', Ӏ: 'I',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ϲ: 'c',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
};

/**
 * Folds text for matching: per code point NFKC, diacritics and invisible characters dropped, homoglyphs mapped to Latin.
 * Case is kept. `owner[j]` is the index (in code points of the input) that produced folded character j.
 */
export function fold(s: string): { chars: string[]; owner: number[] } {
  const chars: string[] = [];
  const owner: number[] = [];
  [...s].forEach((c, i) => {
    if (INVISIBLE.test(c)) return;
    for (const f of c.normalize('NFKC').normalize('NFD').replace(/\p{M}/gu, '')) {
      chars.push(HOMOGLYPHS[f] ?? f);
      owner.push(i);
    }
  });
  return { chars, owner };
}

/** Text as the denylist sees it: folded, camelCase split, `_` and `-` as spaces, whitespace collapsed, lowercase. */
export function normalizeForDenylist(s: string): string {
  return fold(s).chars.join('')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/[_\-‐-―]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

