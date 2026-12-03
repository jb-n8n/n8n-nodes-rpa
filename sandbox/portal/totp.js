// RFC 6238 TOTP (SHA-1, 30 s, 6 digits) — same defaults as authenticator apps and n8n's TOTP node.
import { createHmac } from 'node:crypto';

export function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error('invalid base32 character');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function totp(secret, timeMs = Date.now(), step = 30, digits = 6) {
  const counter = Math.floor(timeMs / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 10 ** digits).toString();
  return code.padStart(digits, '0');
}

// Accept the current code and one step either side for clock drift.
export function verifyTotp(secret, code, timeMs = Date.now()) {
  return codeStep(secret, code, timeMs) !== null;
}

// The 30-second time step whose code this is (the current one or one either side), or null when it matches none.
export function codeStep(secret, code, timeMs = Date.now()) {
  const now = Math.floor(timeMs / 30000);
  for (const step of [now - 1, now, now + 1]) if (totp(secret, step * 30000) === String(code).trim()) return step;
  return null;
}
