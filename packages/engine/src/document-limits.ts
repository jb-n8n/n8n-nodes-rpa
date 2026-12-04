// The limits a step document must keep to be signed (pw-steps/3, sign3.ts), applied by the step parser too
// (steps/parse.ts), so a document that parses can be signed: one source for both, with the same sentences. The JSON
// schema (schema/steps.schema.json) states them as maxLength and patterns; test/schema.test.ts keeps it in step.

/** C0 and C1 controls, DEL, and unpaired surrogates (which UTF-8 cannot carry). */
export const BAD_TEXT = /[\u0000-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** The most UTF-16 units each signed text may have. */
export const TEXT_LIMITS = { name: 1024, by: 512, start: 512, siteLogin: 256, instance: 128 } as const;

/** A string of `min` to `max` UTF-16 units with no BAD_TEXT. */
export const fitsText = (v: unknown, min: number, max: number): v is string =>
  typeof v === 'string' && v.length >= min && v.length <= max && !BAD_TEXT.test(v);

export const NO_CONTROLS = 'with no control characters';
/** A document's name that signing refuses, and so the parser. */
export const NAME_LIMIT = `The bot's name must be 1 to 1,024 characters ${NO_CONTROLS} to be signed.`;
/** A start that signing refuses: a browser document's start host, or a desktop step set's `desktop app <exe>`. */
export const START_LIMIT = `The start (the start URL's host, or "desktop app" and the app) must be 1 to 512 characters ${NO_CONTROLS} to be signed.`;

/**
 * How deep objects and lists may nest in a step document, the document itself being level 1. Far more than any real
 * step document needs; checked before anything walks the document, so a deeper one is refused and never overflows the
 * stack. The approval templates' shared snippets (template-src/snippets.js) check the same limit with the same sentence.
 */
export const MAX_DOCUMENT_DEPTH = 64;
export const TOO_DEEP = `A step document may nest objects and lists at most ${MAX_DOCUMENT_DEPTH} levels deep.`;

/** Whether `v` nests objects or lists deeper than MAX_DOCUMENT_DEPTH. Its own recursion stops one level past the limit. */
export function tooDeep(v: unknown, level = 1): boolean {
  if (v === null || typeof v !== 'object') return false;
  if (level > MAX_DOCUMENT_DEPTH) return true;
  return Object.values(v).some((x) => tooDeep(x, level + 1));
}
