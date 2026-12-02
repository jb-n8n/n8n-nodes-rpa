// Text a peer sent (a desktop runner, or RPA Control and the machines behind it) on its way into an error message. A
// peer can send anything: line breaks that forge a second line in a log, terminal escapes, characters that reverse the
// direction of what follows, invisible ones (format characters, the tag block that spells hidden ASCII, variation
// selectors, fillers that render as nothing), private or unassigned code points, or a megabyte. What reaches a message
// is cut and holds none of them.

/**
 * Every character removed: the controls (Cc), format characters (Cf), private use (Co), unassigned code points (Cn),
 * lone surrogates (Cs), the line and paragraph separators, the tag block U+E0000 to U+E007F, the variation selectors
 * U+FE00 to U+FE0F and U+E0100 to U+E01EF, U+034F, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the blank
 * braille pattern U+2800 and the interlinear annotation characters U+FFF9 to U+FFFB. It holds every range rpa-control/1
 * refuses in a bot name (CONTROL_BOT_NAME_REFUSED in control-protocol.ts), which test/desktop-control.test.ts checks.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu;
/** Removed characters that separate words: tab, line breaks, the C0 information separators, NEL, U+2028 and U+2029. */
const SEPARATOR = /[\t-\r\x1c-\x1f\x85\u2028\u2029]/;

/**
 * `text` without the characters above, cut to at most `max` characters (never half a pair). A removed run that holds
 * a separator, between two visible characters, becomes one space ("amount<tab>120.00" reads "amount 120.00").
 */
export function peerText(text: string, max: number): string {
  const s = String(text);
  const clean = s.replace(UNSAFE, (run: string, at: number) => {
    const before = s[at - 1];
    const after = s[at + run.length];
    const between = before !== undefined && after !== undefined && !/\s/.test(before) && !/\s/.test(after);
    return between && SEPARATOR.test(run) ? ' ' : '';
  });
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
