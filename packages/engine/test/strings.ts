// Strings for comparing a scanner with the regular expression it replaces: every string up to a length over a small
// alphabet, and generated strings made of tokens.

/** Every string of at most `maxLength` characters over `alphabet`, the empty string included. */
export function everyString(alphabet: readonly string[], maxLength: number): string[] {
  const out = [''];
  let last = [''];
  for (let n = 1; n <= maxLength; n++) {
    last = last.flatMap((s) => alphabet.map((c) => s + c));
    out.push(...last);
  }
  return out;
}

/**
 * Every code point `\s` matches (and `trim` removes): the 25 the scanners must treat as whitespace. Built from numbers so
 * that none is lost in an editor.
 */
export const SPACES = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]
  .map((c) => String.fromCharCode(c));

/**
 * `count` strings, the same on every run, each made of one to four pieces: a little noise (braces, letters, whitespace),
 * then something shaped like a template: an opening (`{{`, `{{{` or a lone `{`), whitespace, one of `bodies`,
 * whitespace and a closing (`}}`, `}}}`, a lone `}` or none). So most strings hold templates, some several, and many hold
 * a `{{` that is none. The generator is a linear congruential one modulo 2^32 in exact 32-bit arithmetic (Math.imul);
 * only its high bits are used, because its low bits repeat after a few steps.
 */
export function generatedStrings(bodies: readonly string[], count: number, seed = 7): string[] {
  let state = seed >>> 0;
  const next = (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * below);
  };
  const pick = <T>(list: readonly T[]) => list[next(list.length)];
  const some = (list: readonly string[], most: number) => Array.from({ length: next(most + 1) }, () => pick(list)).join('');
  const noise = ['{', '}', 'a', '$', ...SPACES];
  const piece = () => some(noise, 2) + pick(['{{', '{{', '{{', '{{{', '{']) + some(SPACES, 2) + pick(bodies) + some(SPACES, 2) + pick(['}}', '}}', '}}', '}}}', '}', '']);
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(4) }, piece).join(''));
}
