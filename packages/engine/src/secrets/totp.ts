// RFC 6238 TOTP (SHA-1, 30 s, 6 digits): same defaults as authenticator apps and n8n's TOTP node.
import { createHmac } from 'node:crypto';
import { TOTP_SECRET_NOT_BASE32, TOTP_SECRET_TOO_SHORT } from '../messages.js';

/** The fewest base32 characters of an authenticator key (80 bits): a shorter one was cut when it was copied. */
export const MIN_TOTP_SECRET_LENGTH = 16;

/** `s` without its trailing "=" padding. A loop, not /=+$/, which takes quadratic time on a long run of "=". */
function withoutPadding(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '=') end--;
  return s.slice(0, end);
}

/**
 * What is wrong with a TOTP Secret as a base32 key, or undefined when it can make codes: a character outside A-Z and
 * 2-7 (any case, spaces and trailing "=" ignored), a length no whole key has, or fewer than 16 characters. The message
 * never quotes the value.
 */
export function totpSecretProblem(secret: string): string | undefined {
  const clean = withoutPadding(secret.toUpperCase().replace(/\s/g, ''));
  if (!/^[A-Z2-7]*$/.test(clean) || [1, 3, 6].includes(clean.length % 8)) return TOTP_SECRET_NOT_BASE32;
  if (clean.length < MIN_TOTP_SECRET_LENGTH) return TOTP_SECRET_TOO_SHORT;
  return undefined;
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = withoutPadding(input.toUpperCase()).replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error('invalid base32 character in TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secret: string, timeMs = Date.now(), step = 30, digits = 6): string {
  const counter = Math.floor(timeMs / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 10 ** digits).toString();
  return code.padStart(digits, '0');
}

export function msUntilNextWindow(timeMs = Date.now(), step = 30): number {
  const w = step * 1000;
  return w - (timeMs % w);
}
