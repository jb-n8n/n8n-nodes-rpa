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

/** The whitespace the scanners must treat as `\s` does, beyond the space: tab, line breaks, no-break space, BOM. */
export const SPACES = [' ', '\t', '\n', '\r', '\u00a0', '\ufeff', '\u2028'];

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
