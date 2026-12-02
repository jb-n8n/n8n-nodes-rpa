// Text a peer sent (a desktop runner, or RPA Control and the machines behind it) on its way into an error message. A
// peer can send anything: line breaks that forge a second line in a log, terminal escapes, characters that reverse the
// direction of what follows, invisible ones, or a megabyte. What reaches a message is cut and holds none of them.

/**
 * C0 and C1 controls and the invisible and direction characters: the list rpa-control/1 refuses in a bot name
 * (CONTROL_BOT_NAME_REFUSED in control-protocol.ts; test/desktop-control.test.ts keeps the two the same).
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
/** A UTF-16 surrogate without its other half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` without the characters above and lone surrogates, cut to at most `max` characters (never half a pair). */
export function peerText(text: string, max: number): string {
  const clean = String(text).replace(UNSAFE, '').replace(LONE_SURROGATE, '');
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
