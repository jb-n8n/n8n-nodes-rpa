// pw-steps/3 (sign3.ts): the statement's fields and its canonical bytes.
import { fitsText, TEXT_LIMITS as LIMITS } from './document-limits.js';
import { canonicalize, MAC_DOMAIN } from './sign.js';
import { StatementError, type StatementErrorCode } from './sign3-errors.js';
import { HEX64, KID, MAX_APPROVAL_DAYS, MAX_SECONDS, MAX_STATEMENT_BYTES, STATEMENT_DOMAIN, type StepsStatement } from './sign3-format.js';
import { isPlainObject } from './sign3-keys.js';

// ---------------------------------------------------------------------------------------------------------------------
// The statement

const MAX_APPROVAL_SECONDS = MAX_APPROVAL_DAYS * 86_400;

// BAD_TEXT and LIMITS (document-limits.ts) are the step parser's too: a document that parses fits name and start.
export const text = fitsText;
const seconds = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_SECONDS;
function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.hasOwn(o, k));
}

/** The first field of `value` that is not what this scheme signs, or undefined when it is a statement. */
function statementProblem(value: unknown): StatementErrorCode | undefined {
  if (!isPlainObject(value)) return 'statement';
  const s = value;
  if (!exactKeys(s, ['d', 'kid', 'name', 'version', 'hash', 'portableHash', 'bind', 'by', 'at', 'exp', 'ai'], ['rebound', 'restoredFrom', 'migratedFrom'])) {
    return 'statement';
  }
  if (s.d !== STATEMENT_DOMAIN) return 'statement';
  if (typeof s.kid !== 'string' || !KID.test(s.kid)) return 'kid';
  if (!text(s.name, 1, LIMITS.name)) return 'name';
  if (!Number.isSafeInteger(s.version) || (s.version as number) < 1) return 'version';
  if (typeof s.hash !== 'string' || !HEX64.test(s.hash)) return 'hash';
  if (typeof s.portableHash !== 'string' || !HEX64.test(s.portableHash)) return 'portableHash';
  const bind = s.bind;
  if (!isPlainObject(bind) || !exactKeys(bind, ['start', 'siteLogin', 'instance'])) return 'statement';
  if (!text(bind.start, 1, LIMITS.start)) return 'bind.start';
  if (!text(bind.siteLogin, 0, LIMITS.siteLogin)) return 'bind.siteLogin';
  if (!text(bind.instance, 0, LIMITS.instance)) return 'bind.instance';
  if (!text(s.by, 1, LIMITS.by)) return 'by';
  if (!seconds(s.at)) return 'at';
  if (!seconds(s.exp) || s.exp <= s.at || s.exp - s.at > MAX_APPROVAL_SECONDS) return 'exp';
  const ai = s.ai;
  if (!isPlainObject(ai) || !exactKeys(ai, ['repair', 'pictures']) || typeof ai.repair !== 'boolean' || typeof ai.pictures !== 'boolean') return 'ai';
  if (Object.hasOwn(s, 'rebound')) {
    const r = s.rebound;
    if (!isPlainObject(r) || !exactKeys(r, ['kid', 'fp', 'by', 'at', 'start', 'siteLogin', 'instance'])) return 'rebound';
    if (typeof r.kid !== 'string' || !KID.test(r.kid)) return 'rebound.kid';
    if (typeof r.fp !== 'string' || !HEX64.test(r.fp)) return 'rebound.fp';
    if (!text(r.by, 1, LIMITS.by)) return 'rebound.by';
    if (!seconds(r.at) || r.at > s.at) return 'rebound.at';
    if (!text(r.start, 1, LIMITS.start)) return 'rebound.start';
    if (!text(r.siteLogin, 0, LIMITS.siteLogin)) return 'rebound.siteLogin';
    if (!text(r.instance, 0, LIMITS.instance)) return 'rebound.instance';
  }
  if (Object.hasOwn(s, 'restoredFrom') && (!Number.isSafeInteger(s.restoredFrom) || (s.restoredFrom as number) < 1 || (s.restoredFrom as number) >= (s.version as number))) {
    return 'restoredFrom';
  }
  if (Object.hasOwn(s, 'migratedFrom') && s.migratedFrom !== MAC_DOMAIN) return 'migratedFrom';
  return undefined;
}

/** The canonical bytes of a valid statement; throws StatementError for an invalid or oversized one. */
export function statementBytes(statement: StepsStatement): Buffer {
  const problem = statementProblem(statement);
  if (problem) throw new StatementError(problem);
  const bytes = Buffer.from(canonicalize(statement), 'utf8');
  // Also covered by the field limits in statementProblem: the largest valid statement is 12,214 bytes.
  if (bytes.length > MAX_STATEMENT_BYTES) throw new StatementError('size');
  return bytes;
}

/** The statement these bytes are the canonical form of, or undefined. */
export function parseStatement(bytes: Buffer): StepsStatement | undefined {
  let value: unknown;
  try {
    // fatal and ignoreBOM are also covered by the byte comparison below: a replaced or dropped byte re-encodes differently.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (statementProblem(value) !== undefined) return undefined;
  return Buffer.from(canonicalize(value), 'utf8').equals(bytes) ? (value as StepsStatement) : undefined;
}
