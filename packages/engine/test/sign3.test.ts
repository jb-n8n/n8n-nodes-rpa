import nodeCrypto, { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { canonicalize, MAC_DOMAIN, scriptHash, signScript, verifyScript } from '../src/sign.js';
import {
  CLOCK_SKEW_SECONDS, curveValidationCount, ed25519Sign, ed25519Verify, ENVELOPE_PREFIX, KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS,
  MAX_CANDIDATE_KEYS, MAX_ENVELOPE_LENGTH, MAX_KID, MAX_SECONDS, MAX_STATEMENT_BYTES, MAX_TRUSTED_KEYS, portableForm, portableHash, readsAsHost, signStatement,
  STATEMENT_DOMAIN, StatementError, statementFor, verifySignedSteps, verifyStatement, type StatementFields, type StepsStatement, type TrustedKeys,
} from '../src/sign3.js';

// ---------------------------------------------------------------------------------------------------------------------
// Keys and helpers

// PEM text is built at run time, so that no file holds a key block: the secret scan reads every literal.
const DASHES = '-'.repeat(5);
const PUBLIC_LABEL = ['PUBLIC', 'KEY'].join(' ');
const PRIVATE_LABEL = ['PRIVATE', 'KEY'].join(' ');
const begin = (label: string) => `${DASHES}BEGIN ${label}${DASHES}`;
const end = (label: string) => `${DASHES}END ${label}${DASHES}`;
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateFromSeed = (seedHex: string) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
const spkiOfRaw = (rawHex: string) => Buffer.concat([SPKI_PREFIX, Buffer.from(rawHex, 'hex')]);
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const derOf = (k: KeyObject) => k.export({ format: 'der', type: 'spki' });

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey, pem: publicKey.export({ format: 'pem', type: 'spki' }) as string, fp: sha256(derOf(publicKey)) };
};
const A = pair();
const B = pair();
const C = pair();
const SMALL = spkiOfRaw('0100000000000000000000000000000000000000000000000000000000000000');

const NOW = new Date('2026-12-02T12:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const AT = NOW_S - 60;
const EXP = AT + 30 * 86_400;
const DAY = 86_400;

const doc = (origin = 'https://erp-test.example.com') => ({
  name: 'orders-export',
  version: 3,
  startUrl: `${origin}/login`,
  steps: [
    { intent: 'Open orders', goto: `${origin}/orders?status=open` },
    { intent: 'Save the order', submit: { button: { role: 'button', name: 'Save' }, path: '/orders/save', host: new URL(origin).host }, allow: [{ method: 'POST', host: new URL(origin).host, path: '/orders/save' }] },
    { intent: 'Look up the rate', goto: 'https://rates.example.org/today' },
  ],
});
const desktopDoc = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Open the order', click: { uia: { path: [{ controlType: 'DataItem', automationId: 'row1' }] } } }] };

const fields = (over: Partial<StatementFields> = {}): StatementFields => ({
  kid: 'key-a', siteLogin: 'cred-7', instance: 'inst-test', by: 'approver@example.com', at: AT, exp: EXP, ai: { repair: true, pictures: false }, ...over,
});
const statement = (over: Partial<StatementFields> = {}, raw: unknown = doc()) => statementFor(raw, fields(over));
const REBOUND = { kid: 'key-src', fp: 'a'.repeat(64), by: 'source@example.com', at: AT - 600, start: 'erp-test.example.com', siteLogin: 'cred-src', instance: 'inst-src' };
const full = (): StepsStatement => statement({ rebound: { ...REBOUND }, restoredFrom: 2, migratedFrom: 'pw-steps/2' });

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
/** An envelope over arbitrary statement bytes, signed exactly as the scheme says: Ed25519 over `pw-steps/3\n` + bytes. */
const envelopeOver = (bytes: Buffer | string, key: KeyObject = A.privateKey, kid = 'key-a', domain = 'pw-steps/3\n') =>
  `pw3.${kid}.${b64u(bytes)}.${b64u(sign(null, Buffer.concat([Buffer.from(domain), Buffer.from(bytes)]), key))}`;
const json = (s: unknown) => canonicalize(s);

type Opt = { keys?: unknown[]; trusted?: TrustedKeys; now?: unknown };
const check = (env: unknown, o: Opt = {}) =>
  verifyStatement(env as string, { keys: (o.keys ?? [A.publicKey]) as never, trusted: o.trusted ?? [A.fp], now: ('now' in o ? o.now : NOW) as Date });
const reason = (env: unknown, o: Opt = {}) => {
  const r = check(env, o);
  return r.ok ? 'ok' : r.reason;
};
const steps = (raw: unknown, env: string, o: Opt & { siteLogin?: unknown; instance?: unknown } = {}) =>
  verifySignedSteps(raw, env, {
    keys: (o.keys ?? [A.publicKey]) as never, trusted: o.trusted ?? [A.fp], now: ('now' in o ? o.now : NOW) as Date,
    siteLogin: ('siteLogin' in o ? o.siteLogin : 'cred-7') as string, instance: ('instance' in o ? o.instance : 'inst-test') as string,
  });
const stepsReason = (raw: unknown, env: string, o: Parameters<typeof steps>[2] = {}) => {
  const r = steps(raw, env, o);
  return r.ok ? 'ok' : r.reason;
};
const statementError = (f: () => unknown) => {
  try {
    f();
  } catch (err) {
    return err;
  }
  throw new Error('did not throw');
};

// ---------------------------------------------------------------------------------------------------------------------

describe('RFC 8032 Ed25519 test vectors', () => {
  // RFC 8032 §7.1: TEST 1, TEST 2, TEST 3 and TEST SHA(abc).
  const VECTORS: Array<[string, string, string, string]> = [
    ['9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', '',
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'],
    ['4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb', '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c', '72',
      '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00'],
    ['c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7', 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025', 'af82',
      '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a'],
    ['833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42', 'ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf',
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
      'dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704'],
  ];
  it.each(VECTORS)('seed %s: public key, signature and verification match', (seed, pub, msg, sig) => {
    const priv = privateFromSeed(seed);
    const m = Buffer.from(msg, 'hex');
    expect(createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')).toBe(pub);
    expect(ed25519Sign(priv, m).toString('hex')).toBe(sig);
    expect(ed25519Verify(spkiOfRaw(pub), m, Buffer.from(sig, 'hex'))).toBe(true);
    const flipped = Buffer.from(sig, 'hex');
    flipped[10] ^= 1;
    expect(ed25519Verify(spkiOfRaw(pub), m, flipped)).toBe(false);
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.concat([m, Buffer.from([0])]), Buffer.from(sig, 'hex'))).toBe(false);
  });
  it('refuses a malleable signature (S + L) and a signature of the wrong length', () => {
    const [, pub, msg, sig] = VECTORS[0];
    const L = (1n << 252n) + 27742317777372353535851937790883648493n;
    const s = Buffer.from(sig, 'hex');
    let S = 0n;
    for (let i = 31; i >= 0; i--) S = (S << 8n) | BigInt(s[32 + i]);
    let t = S + L;
    for (let i = 0; i < 32; i++, t >>= 8n) s[32 + i] = Number(t & 0xffn);
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.from(msg, 'hex'), s)).toBe(false);
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.from(msg, 'hex'), Buffer.from(sig, 'hex').subarray(0, 63))).toBe(false);
  });
});

describe('edge-case signatures (ed25519-speccheck)', () => {
  // The twelve vectors of "Taming the many EdDSAs" (Chalkias, Garillot, Nikolaenko, SSR 2020), from
  // https://github.com/novifinancial/ed25519-speccheck/blob/main/cases.json: [message, public key, signature].
  const CASES: Array<[number, string, string, string, boolean, string]> = [
    [0, '8c93255d71dcab10e8f379c26200f3c7bd5f09d9bc3068d3ef4edeb4853022b6', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a0000000000000000000000000000000000000000000000000000000000000000', false, 'small-order A and R, S = 0'],
    [1, '9bd9f44f4dcc75bd531b56b2cd280b0bb38fc1cd6d1230e14861d861de092e79', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
      'f7badec5b8abeaf699583992219b7b223f1df3fbbea919844e3f7c554a43dd43a5bb704786be79fc476f91d3f3f89b03984d8068dcf1bb7dfc6637b45450ac04', false, 'small-order A'],
    [2, 'aebf3f2601a0c8c5d39cc7d8911642f740b78168218da8471772b35f9d35b9ab', 'f7badec5b8abeaf699583992219b7b223f1df3fbbea919844e3f7c554a43dd43',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa8c4bd45aecaca5b24fb97bc10ac27ac8751a7dfe1baff8b953ec9f5833ca260e', false, 'small-order R'],
    [3, '9bd9f44f4dcc75bd531b56b2cd280b0bb38fc1cd6d1230e14861d861de092e79', 'cdb267ce40c5cd45306fa5d2f29731459387dbf9eb933b7bd5aed9a765b88d4d',
      '9046a64750444938de19f227bb80485e92b83fdb4b6506c160484c016cc1852f87909e14428a7a1d62e9f22f3d3ad7802db02eb2e688b6c52fcd6648a98bd009', true, 'mixed-order A and R, valid either way'],
    [4, 'e47d62c63f830dc7a6851a0b1f33ae4bb2f507fb6cffec4011eaccd55b53f56c', 'cdb267ce40c5cd45306fa5d2f29731459387dbf9eb933b7bd5aed9a765b88d4d',
      '160a1cb0dc9c0258cd0a7d23e94d8fa878bcb1925f2c64246b2dee1796bed5125ec6bc982a269b723e0668e540911a9a6a58921d6925e434ab10aa7940551a09', false, 'valid only cofactored'],
    [5, 'e47d62c63f830dc7a6851a0b1f33ae4bb2f507fb6cffec4011eaccd55b53f56c', 'cdb267ce40c5cd45306fa5d2f29731459387dbf9eb933b7bd5aed9a765b88d4d',
      '21122a84e0b5fca4052f5b1235c80a537878b38f3142356b2c2384ebad4668b7e40bc836dac0f71076f9abe3a53f9c03c1ceeeddb658d0030494ace586687405', false, 'pre-reduced scalar'],
    [6, '85e241a07d148b41e47d62c63f830dc7a6851a0b1f33ae4bb2f507fb6cffec40', '442aad9f089ad9e14647b1ef9099a1ff4798d78589e66f28eca69c11f582a623',
      'e96f66be976d82e60150baecff9906684aebb1ef181f67a7189ac78ea23b6c0e547f7690a0e2ddcd04d87dbc3490dc19b3b3052f7ff0538cb68afb369ba3a514', false, 'S > L'],
    [7, '85e241a07d148b41e47d62c63f830dc7a6851a0b1f33ae4bb2f507fb6cffec40', '442aad9f089ad9e14647b1ef9099a1ff4798d78589e66f28eca69c11f582a623',
      '8ce5b96c8f26d0ab6c47958c9e68b937104cd36e13c33566acd2fe8d38aa19427e71f98a473474f2f13f06f97c20d58cc3f54b8bd0d272f42b695dd7e89a8c22', false, 'S >> L'],
    [8, '9bedc267423725d473888631ebf45988bad3db83851ee85c85e241a07d148b41', 'f7badec5b8abeaf699583992219b7b223f1df3fbbea919844e3f7c554a43dd43',
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff03be9678ac102edcd92b0210bb34d7428d12ffc5df5f37e359941266a4e35f0f', false, 'non-canonical R, reduced for hash'],
    [9, '9bedc267423725d473888631ebf45988bad3db83851ee85c85e241a07d148b41', 'f7badec5b8abeaf699583992219b7b223f1df3fbbea919844e3f7c554a43dd43',
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffca8c5b64cd208982aa38d4936621a4775aa233aa0505711d8fdcfdaa943d4908', false, 'non-canonical R, not reduced for hash'],
    [10, 'e96b7021eb39c1a163b6da4e3093dcd3f21387da4cc4572be588fafae23c155b', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      'a9d55260f765261eb9b84e106f665e00b867287a761990d7135963ee0a7d59dca5bb704786be79fc476f91d3f3f89b03984d8068dcf1bb7dfc6637b45450ac04', false, 'non-canonical A, reduced for hash'],
    [11, '39a591f5321bbe07fd5a23dc2f39d025d74526615746727ceefd6e82ae65c06f', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      'a9d55260f765261eb9b84e106f665e00b867287a761990d7135963ee0a7d59dca5bb704786be79fc476f91d3f3f89b03984d8068dcf1bb7dfc6637b45450ac04', false, 'non-canonical A, not reduced for hash'],
  ];
  it.each(CASES)('case %i', (_i, msg, pub, sig, expected) => {
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.from(msg, 'hex'), Buffer.from(sig, 'hex'))).toBe(expected);
  });
  it('refuses the small-order and non-canonical public keys (cases 0, 1, 10, 11) as keys', () => {
    for (const pub of ['c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff']) {
      expect((statementError(() => keyFingerprintOf(spkiOfRaw(pub))) as KeyInputError).code).toBe('public_key_unusable');
    }
  });
});

describe('the signature guards hold even if the library verified everything', () => {
  it('refuses S ≥ L, a 65-byte signature, a small-order R and a non-canonical R', () => {
    const msg = Buffer.from('x');
    const good = ed25519Sign(A.privateKey, msg);
    const spy = vi.spyOn(nodeCrypto, 'verify').mockReturnValue(true as never);
    try {
      const withS = (sHex: string) => Buffer.concat([good.subarray(0, 32), Buffer.from(sHex, 'hex')]);
      // The mock answers true: a signature with valid R and S passes, so each refusal below is this module's own.
      expect(ed25519Verify(A.publicKey, msg, withS('01'.padEnd(64, '0')))).toBe(true);
      // S = L (little-endian) and S = 2^256 - 1.
      expect(ed25519Verify(A.publicKey, msg, withS('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010'))).toBe(false);
      expect(ed25519Verify(A.publicKey, msg, withS('ff'.repeat(32)))).toBe(false);
      expect(ed25519Verify(A.publicKey, msg, Buffer.concat([good, Buffer.from([0])]))).toBe(false);
      expect(ed25519Verify(A.publicKey, msg, good.subarray(0, 63))).toBe(false);
      for (const r of ['0100000000000000000000000000000000000000000000000000000000000000', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
        'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'f0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff']) {
        expect(ed25519Verify(A.publicKey, msg, Buffer.concat([Buffer.from(r, 'hex'), good.subarray(32)])), r).toBe(false);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('keyFingerprintOf', () => {
  it('is the lowercase hex SHA-256 of the SubjectPublicKeyInfo DER, as openssl prints it', () => {
    expect(keyFingerprintOf(A.publicKey)).toBe(A.fp);
    // RFC 8032 TEST 1's key, from `openssl pkey -pubin -in key.pem -outform DER | openssl dgst -sha256` (OpenSSL 3.6).
    expect(keyFingerprintOf(`${begin(PUBLIC_LABEL)}\nMCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=\n${end(PUBLIC_LABEL)}\n`))
      .toBe('06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9');
  });
  it('is the same for the PEM, DER, JWK and KeyObject forms of one key', () => {
    expect(keyFingerprintOf(A.pem)).toBe(A.fp);
    expect(keyFingerprintOf(derOf(A.publicKey))).toBe(A.fp);
    expect(keyFingerprintOf(new Uint8Array(derOf(A.publicKey)))).toBe(A.fp);
    expect(keyFingerprintOf(A.publicKey.export({ format: 'jwk' }))).toBe(A.fp);
    expect(keyFingerprintOf(B.publicKey)).not.toBe(A.fp);
  });
  it('accepts the PEM forms a credential field produces', () => {
    const body = A.pem.split('\n')[1];
    for (const form of [
      `${begin(PUBLIC_LABEL)}${body}${end(PUBLIC_LABEL)}`,
      `${begin(PUBLIC_LABEL)} ${body} ${end(PUBLIC_LABEL)}`,
      `${begin(PUBLIC_LABEL)}\\n${body}\\n${end(PUBLIC_LABEL)}\\n`,
      `${begin(PUBLIC_LABEL)}\r${body}\r${end(PUBLIC_LABEL)}\r`,
      `${begin(PUBLIC_LABEL)}\r\n${body}\r\n${end(PUBLIC_LABEL)}\r\n`,
      `${begin(PUBLIC_LABEL)}   \n${body.slice(0, 20)}\n${body.slice(20)}  \n${end(PUBLIC_LABEL)}`,
      `\n  ${A.pem}  \n`,
    ]) {
      expect(keyFingerprintOf(form), JSON.stringify(form)).toBe(A.fp);
    }
  });
  it('refuses anything but exactly one canonical PEM block', () => {
    const body = A.pem.split('\n')[1];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    // 44 bytes take 59 characters and one '=': the last character carries 2 unused bits.
    const lastData = body[body.length - 2];
    const twin = alphabet[alphabet.indexOf(lastData) ^ 1];
    expect(Buffer.from(`${body.slice(0, -2)}${twin}=`, 'base64')).toEqual(Buffer.from(body, 'base64'));
    for (const bad of [
      `text before\n${A.pem}`,
      `${A.pem}text after`,
      `${A.pem}${A.pem}`,
      `${A.pem}${B.pem}`,
      `${A.pem}${A.privateKey.export({ format: 'pem', type: 'pkcs8' })}`,
      `${begin(PUBLIC_LABEL)}\n${body.slice(0, -2)}${twin}=\n${end(PUBLIC_LABEL)}`,
      `${begin(PUBLIC_LABEL)}\n${body.replace('=', '')}\n${end(PUBLIC_LABEL)}`,
      `${begin(PUBLIC_LABEL)}${end(PUBLIC_LABEL)}`,
      `${begin(PUBLIC_LABEL)}\n${body}\n${end(PRIVATE_LABEL)}`,
      A.pem.replace('PUBLIC', 'RSA PUBLIC'),
    ]) {
      expect(() => keyFingerprintOf(bad), JSON.stringify(bad)).toThrow(KeyInputError);
    }
  });
  it('refuses a JWK that is a class instance, not a plain object', () => {
    const jwk = A.publicKey.export({ format: 'jwk' });
    class Jwk {
      kty = jwk.kty;
      crv = jwk.crv;
      x = jwk.x;
    }
    expect(keyFingerprintOf({ ...jwk })).toBe(A.fp);
    expect(() => keyFingerprintOf(new Jwk() as never)).toThrow(KeyInputError);
  });
  it('refuses private keys, other key types and malformed input with a fixed message', () => {
    const fixed = new KeyInputError('public_key_invalid').message;
    for (const bad of [
      A.privateKey, A.privateKey.export({ format: 'pem', type: 'pkcs8' }), A.privateKey.export({ format: 'der', type: 'pkcs8' }), A.privateKey.export({ format: 'jwk' }),
      generateKeyPairSync('x25519').publicKey, generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey,
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'pem', type: 'spki' }),
      Buffer.concat([derOf(A.publicKey), Buffer.from([0])]), derOf(A.publicKey).subarray(12), '', 'not a key', 'x'.repeat(1_000_000),
      `${begin(PUBLIC_LABEL)}\nAAAA\n${end(PUBLIC_LABEL)}`, { kty: 'OKP', crv: 'Ed25519' }, { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' },
      { kty: 'OKP', crv: 'X25519', x: b64u(derOf(A.publicKey).subarray(12)) }, null, 42, [],
    ]) {
      const err = statementError(() => keyFingerprintOf(bad as never)) as KeyInputError;
      expect(err).toBeInstanceOf(KeyInputError);
      expect(err.code).toBe('public_key_invalid');
      expect(err.message).toBe(fixed);
    }
  });
  it('refuses every small-order point, with either sign bit, and non-canonical or off-curve encodings', () => {
    const SMALL_ORDER = [
      '0000000000000000000000000000000000000000000000000000000000000000', // y = 0, order 4
      '0100000000000000000000000000000000000000000000000000000000000000', // y = 1, the identity
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', // order 8
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', // order 8
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p - 1, order 2
      'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p (non-canonical 0)
      'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p + 1 (non-canonical 1)
    ];
    for (const hex of SMALL_ORDER) {
      const signed = Buffer.from(hex, 'hex');
      signed[31] |= 0x80;
      expect(() => keyFingerprintOf(spkiOfRaw(hex)), hex).toThrow(KeyInputError);
      expect(() => keyFingerprintOf(Buffer.concat([SPKI_PREFIX, signed])), `${hex} with the sign bit`).toThrow(KeyInputError);
      expect(() => keyFingerprintOf({ kty: 'OKP', crv: 'Ed25519', x: b64u(Buffer.from(hex, 'hex')) }), hex).toThrow(KeyInputError);
    }
    expect(() => keyFingerprintOf(spkiOfRaw('efffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'))).toThrow(KeyInputError);
    expect(() => keyFingerprintOf(spkiOfRaw('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'))).toThrow(KeyInputError);
    // A y that is not on the curve: y = 2.
    expect(() => keyFingerprintOf(spkiOfRaw('0200000000000000000000000000000000000000000000000000000000000000'))).toThrow(KeyInputError);
    expect(keyFingerprintOf(spkiOfRaw('fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025'))).toMatch(/^[0-9a-f]{64}$/);
  });
  it('refuses a bad private key with a fixed message, never the library\'s', () => {
    const fixed = new KeyInputError('private_key_invalid').message;
    for (const bad of [A.publicKey, A.pem, 'shared-hmac-secret', `${begin(PRIVATE_LABEL)}\nAAAA\n${end(PRIVATE_LABEL)}`, Buffer.from('junk'),
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, { kty: 'OKP', crv: 'Ed25519', d: 'AAAA', x: 'AAAA' }]) {
      const err = statementError(() => signStatement(statement(), bad as never)) as KeyInputError;
      expect(err).toBeInstanceOf(KeyInputError);
      expect(err.message).toBe(fixed);
    }
    const body = (A.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string).split('\n')[1];
    expect(signStatement(statement(), `${begin(PRIVATE_LABEL)}\\n${body}\\n${end(PRIVATE_LABEL)}`)).toBe(signStatement(statement(), A.privateKey));
  });
});

describe('statementFor', () => {
  it('takes name, version, hash, portableHash and the start host from the document', () => {
    expect(statement()).toEqual({
      d: 'pw-steps/3', kid: 'key-a', name: 'orders-export', version: 3, hash: scriptHash(doc()), portableHash: portableHash(doc()),
      bind: { start: 'erp-test.example.com', siteLogin: 'cred-7', instance: 'inst-test' }, by: 'approver@example.com', at: AT, exp: EXP, ai: { repair: true, pictures: false },
    });
    expect(statementFor(doc(), { ...fields(), siteLogin: undefined }).bind.siteLogin).toBe('');
    expect(statement({ instance: '' }).bind.instance).toBe('');
  });
  it('binds a desktop step set to its app', () => {
    expect(statement({}, desktopDoc).bind.start).toBe('desktop app ErpDemo.exe');
  });
  it('takes the start from the first absolute goto when there is no startUrl', () => {
    const { startUrl: _drop, ...rest } = doc();
    expect(statement({}, rest).bind.start).toBe('erp-test.example.com');
  });
  it('refuses a document without a name, a version or a start of its own, with a typed error', () => {
    for (const bad of [{ ...doc(), name: undefined }, { ...doc(), version: 0 }, [{ intent: 'Open', goto: 'https://a.example.com/' }], 'a string',
      { name: 'x', version: 1, steps: [{ intent: 'Open', click: { role: 'link', name: 'X' } }] }]) {
      expect((statementError(() => statement({}, bad)) as StatementError).code).toBe('document');
    }
  });

  // The step parser refuses the same (document-limits.ts): the name is checked before the parse, so its error keeps the field.
  describe('a document whose name or app signing refuses fails with a sentence that states the limit', () => {
    it.each<[string, unknown, string, string]>([
      ['a name over 1,024 characters', { ...doc(), name: 'n'.repeat(1025) }, 'name', "The bot's name must be 1 to 1,024 characters with no control characters to be signed."],
      ['1,024 emoji (2,048 UTF-16 units)', { ...doc(), name: '\u{1F600}'.repeat(1024) }, 'name', "The bot's name must be 1 to 1,024 characters with no control characters to be signed."],
      ['a name with a tab', { ...doc(), name: 'orders\texport' }, 'name', "The bot's name must be 1 to 1,024 characters with no control characters to be signed."],
      ['a name with a newline', { ...doc(), name: 'orders\nexport' }, 'name', "The bot's name must be 1 to 1,024 characters with no control characters to be signed."],
      ['an app with a tab', { ...desktopDoc, app: { exe: 'Erp\tDemo.exe' } }, 'document',
        'Only a step document with a name, a version and a start of its own can be signed. invalid steps: app.exe must be a file name or path of 1 to 260 characters with no control characters, without templates'],
      ['a start host over 512 characters', { name: 'long-host', version: 1, steps: [{ intent: 'Open', goto: `https://${'a'.repeat(509)}.com/` }] }, 'document',
        'Only a step document with a name, a version and a start of its own can be signed. invalid steps: The start (the start URL\'s host, or "desktop app" and the app) must be 1 to 512 characters with no control characters to be signed.'],
    ])('%s', (_name, raw, code, sentence) => {
      const err = statementError(() => statement({}, raw)) as StatementError;
      expect(err).toBeInstanceOf(StatementError);
      expect(err.code).toBe(code);
      expect(err.message).toBe(sentence);
    });
  });

  it.each<[string, Partial<StatementFields>, string]>([
    ['a kid with a dot', { kid: 'has.dot' }, 'kid'],
    ['an empty kid', { kid: '' }, 'kid'],
    ['a kid over MAX_KID', { kid: 'k'.repeat(MAX_KID + 1) }, 'kid'],
    ['an empty approver', { by: '' }, 'by'],
    ['an approver with a newline', { by: 'a\nb' }, 'by'],
    ['a long approver', { by: 'x'.repeat(100_000) }, 'by'],
    ['a long instance', { instance: 'i'.repeat(129) }, 'bind.instance'],
    ['an instance with a control', { instance: 'inst\u0007' }, 'bind.instance'],
    ['a long Site Login', { siteLogin: 's'.repeat(257) }, 'bind.siteLogin'],
    ['exp equal to at', { exp: AT }, 'exp'],
    ['a fractional at', { at: 1.5 }, 'at'],
    ['a negative at', { at: -1, exp: 10 }, 'at'],
    ['at in milliseconds (Date.now())', { at: NOW.getTime(), exp: NOW.getTime() + 30 * DAY * 1000 }, 'at'],
    ['exp in milliseconds', { exp: NOW.getTime() }, 'exp'],
    ['restoredFrom equal to the version', { restoredFrom: 3 }, 'restoredFrom'],
    ['restoredFrom 0', { restoredFrom: 0 }, 'restoredFrom'],
    ['restoredFrom -1', { restoredFrom: -1 }, 'restoredFrom'],
    ['restoredFrom 1.5', { restoredFrom: 1.5 }, 'restoredFrom'],
    ['another migratedFrom', { migratedFrom: 'pw-steps/1' as never }, 'migratedFrom'],
    ['a rebound after the approval', { rebound: { ...REBOUND, at: AT + 1 } }, 'rebound.at'],
    ['a rebound fingerprint that is not hex', { rebound: { ...REBOUND, fp: 'g'.repeat(64) } }, 'rebound.fp'],
    ['a rebound kid with a dot', { rebound: { ...REBOUND, kid: 'a.b' } }, 'rebound.kid'],
    ['a rebound without an instance', { rebound: { ...REBOUND, instance: undefined as never } }, 'rebound.instance'],
    ['an ai choice that is not a boolean', { ai: { repair: 1 as never, pictures: false } }, 'ai'],
  ])('refuses %s', (_name, over, code) => {
    const err = statementError(() => statement(over)) as StatementError;
    expect(err).toBeInstanceOf(StatementError);
    expect(err.code).toBe(code);
  });

  it('keeps times within bounds: seconds up to MAX_SECONDS, at most MAX_APPROVAL_DAYS long', () => {
    expect(MAX_SECONDS).toBe(9_999_999_999);
    expect(MAX_APPROVAL_DAYS).toBe(3660);
    expect(statement({ at: MAX_SECONDS - 1, exp: MAX_SECONDS }).exp).toBe(MAX_SECONDS);
    expect((statementError(() => statement({ at: MAX_SECONDS - 1, exp: MAX_SECONDS + 1 })) as StatementError).code).toBe('exp');
    expect((statementError(() => statement({ at: MAX_SECONDS + 1, exp: MAX_SECONDS + 2 })) as StatementError).code).toBe('at');
    expect(statement({ exp: AT + MAX_APPROVAL_DAYS * DAY }).exp).toBe(AT + MAX_APPROVAL_DAYS * DAY);
    expect((statementError(() => statement({ exp: AT + MAX_APPROVAL_DAYS * DAY + 1 })) as StatementError).code).toBe('exp');
    expect(statement({ at: 0, exp: 1 }).at).toBe(0);
  });

  it('fits the largest statement whose fields are valid in MAX_STATEMENT_BYTES', () => {
    const t = (n: number) => '€'.repeat(n); // 3 bytes in UTF-8, the most per UTF-16 unit
    const at = MAX_SECONDS - MAX_APPROVAL_DAYS * DAY;
    const largest: StepsStatement = {
      d: 'pw-steps/3', kid: 'k'.repeat(MAX_KID), name: t(1024), version: Number.MAX_SAFE_INTEGER, hash: 'a'.repeat(64), portableHash: 'b'.repeat(64),
      bind: { start: t(512), siteLogin: t(256), instance: t(128) }, by: t(512), at, exp: MAX_SECONDS, ai: { repair: false, pictures: false },
      rebound: { kid: 'k'.repeat(MAX_KID), fp: 'c'.repeat(64), by: t(512), at, start: t(512), siteLogin: t(256), instance: t(128) },
      restoredFrom: Number.MAX_SAFE_INTEGER - 1, migratedFrom: 'pw-steps/2',
    };
    const bytes = Buffer.byteLength(json(largest));
    expect(bytes).toBe(12_214);
    expect(bytes).toBeLessThanOrEqual(MAX_STATEMENT_BYTES);
    const env = signStatement(largest, A.privateKey);
    expect(env.length).toBeLessThanOrEqual(MAX_ENVELOPE_LENGTH);
    expect(check(env, { now: new Date((at + 1) * 1000) })).toMatchObject({ ok: true });
  });
});

describe('signStatement and verifyStatement', () => {
  it('round-trips: pw3.<kid>.<statement>.<signature> over `pw-steps/3\\n` + the canonical JSON', () => {
    expect(STATEMENT_DOMAIN).toBe('pw-steps/3');
    expect(ENVELOPE_PREFIX).toBe('pw3.');
    const s = full();
    const env = signStatement(s, A.privateKey);
    const [prefix, kid, body, sig] = env.split('.');
    expect(prefix).toBe('pw3');
    expect(kid).toBe('key-a');
    expect(Buffer.from(body, 'base64url').toString('utf8')).toBe(json(s));
    expect(Buffer.from(sig, 'base64url')).toHaveLength(64);
    expect(env).toBe(envelopeOver(json(s)));
    expect(check(env)).toEqual({ ok: true, statement: s, fingerprint: A.fp, unusableKeys: 0 });
  });
  it('a fixed envelope verifies forever', () => {
    // RFC 8032 TEST 1's key signs a fixed statement. If this changes, every stored approval stops verifying.
    const key = privateFromSeed('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const fixed: StepsStatement = {
      d: 'pw-steps/3', kid: 'rfc8032-test1', name: 'orders-export', version: 3, hash: '1'.repeat(64), portableHash: '2'.repeat(64),
      bind: { start: 'erp.example.com', siteLogin: 'cred-7', instance: 'inst-prod' }, by: 'approver@example.com', at: 1_800_000_000, exp: 1_800_000_000 + 365 * DAY,
      ai: { repair: true, pictures: false },
    };
    const ENVELOPE =
      'pw3.rfc8032-test1.eyJhaSI6eyJwaWN0dXJlcyI6ZmFsc2UsInJlcGFpciI6dHJ1ZX0sImF0IjoxODAwMDAwMDAwLCJiaW5kIj' +
      'p7Imluc3RhbmNlIjoiaW5zdC1wcm9kIiwic2l0ZUxvZ2luIjoiY3JlZC03Iiwic3RhcnQiOiJlcnAuZXhhbXBsZS5jb20ifSwiYnkiOiJhcHByb3ZlckBleG' +
      'FtcGxlLmNvbSIsImQiOiJwdy1zdGVwcy8zIiwiZXhwIjoxODMxNTM2MDAwLCJoYXNoIjoiMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMT' +
      'ExMTExMTExMTExMTExMTExMTExMTExMTExMSIsImtpZCI6InJmYzgwMzItdGVzdDEiLCJuYW1lIjoib3JkZXJzLWV4cG9ydCIsInBvcnRhYmxlSGFzaCI6Ij' +
      'IyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIiLCJ2ZXJzaW9uIjozfQ.DOeWTx-0mLLCmkcx2ZDCp1H5XU9uo-fnj8hBCpKof8UEaxogrTlPvBaOUnA2jnCQdqdcMjemKkZQJI7sLsdSDQ';
    expect(signStatement(fixed, key)).toBe(ENVELOPE);
    expect(verifyStatement(ENVELOPE, { keys: [createPublicKey(key)], trusted: ['06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9'], now: new Date(1_800_000_100_000) }))
      .toEqual({ ok: true, statement: fixed, fingerprint: '06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9', unusableKeys: 0 });
  });
  it('signs with a PKCS#8 PEM, DER or JWK private key, the same bytes each time', () => {
    const s = statement();
    const env = signStatement(s, A.privateKey);
    expect(signStatement(s, A.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)).toBe(env);
    expect(signStatement(s, A.privateKey.export({ format: 'der', type: 'pkcs8' }))).toBe(env);
    expect(signStatement(s, A.privateKey.export({ format: 'jwk' }))).toBe(env);
  });
  it('refuses to sign an invalid statement', () => {
    expect((statementError(() => signStatement({ ...statement(), extra: 1 } as never, A.privateKey)) as StatementError).code).toBe('statement');
    expect((statementError(() => signStatement({ ...statement(), d: 'pw-steps/2' } as never, A.privateKey)) as StatementError).code).toBe('statement');
    expect((statementError(() => signStatement({ ...statement(), bind: { start: 'x', siteLogin: '' } } as never, A.privateKey)) as StatementError).code).toBe('statement');
    expect((statementError(() => signStatement({ ...statement(), name: 'x'.repeat(MAX_STATEMENT_BYTES) }, A.privateKey)) as StatementError).code).toBe('name');
  });
  it('verifies with any key form of the signer', () => {
    const env = signStatement(statement(), A.privateKey);
    for (const k of [A.publicKey, A.pem, derOf(A.publicKey), A.publicKey.export({ format: 'jwk' })]) {
      expect(reason(env, { keys: [k] })).toBe('ok');
    }
  });

  describe('each field changed alone refuses', () => {
    const s = full();
    const env = signStatement(s, A.privateKey);
    const [, kid, , sig] = env.split('.');
    const withStatement = (changed: unknown) => `pw3.${kid}.${b64u(json(changed))}.${sig}`;
    const variants: Array<[string, (x: Record<string, any>) => void]> = [
      ['kid', (x) => { x.kid = 'key-b'; }],
      ['name', (x) => { x.name = 'orders-exporT'; }],
      ['version', (x) => { x.version = 4; }],
      ['hash', (x) => { x.hash = `${x.hash.slice(0, 63)}${x.hash.endsWith('0') ? '1' : '0'}`; }],
      ['portableHash', (x) => { x.portableHash = `${x.portableHash.slice(0, 63)}${x.portableHash.endsWith('0') ? '1' : '0'}`; }],
      ['bind.start', (x) => { x.bind.start = 'erp.example.com'; }],
      ['bind.siteLogin', (x) => { x.bind.siteLogin = 'cred-8'; }],
      ['bind.siteLogin emptied', (x) => { x.bind.siteLogin = ''; }],
      ['bind.instance', (x) => { x.bind.instance = 'inst-prod'; }],
      ['bind.instance emptied', (x) => { x.bind.instance = ''; }],
      ['by', (x) => { x.by = 'someone@example.com'; }],
      ['at', (x) => { x.at += 1; }],
      ['exp', (x) => { x.exp += DAY; }],
      ['ai.repair', (x) => { x.ai.repair = false; }],
      ['ai.pictures', (x) => { x.ai.pictures = true; }],
      ['rebound.kid', (x) => { x.rebound.kid = 'key-other'; }],
      ['rebound.fp', (x) => { x.rebound.fp = 'b'.repeat(64); }],
      ['rebound.by', (x) => { x.rebound.by = 'other@example.com'; }],
      ['rebound.at', (x) => { x.rebound.at -= 1; }],
      ['rebound.start', (x) => { x.rebound.start = 'erp.example.com'; }],
      ['rebound.siteLogin', (x) => { x.rebound.siteLogin = 'cred-other'; }],
      ['rebound.instance', (x) => { x.rebound.instance = 'inst-other'; }],
      ['rebound removed', (x) => { delete x.rebound; }],
      ['restoredFrom', (x) => { x.restoredFrom = 1; }],
      ['restoredFrom removed', (x) => { delete x.restoredFrom; }],
      ['migratedFrom removed', (x) => { delete x.migratedFrom; }],
    ];
    it.each(variants)('%s', (_name, change) => {
      const changed = structuredClone(s) as Record<string, any>;
      change(changed);
      expect(json(changed)).not.toBe(json(s));
      expect(reason(withStatement(changed))).not.toBe('ok');
    });
    it('and the unchanged statement still verifies', () => {
      expect(reason(withStatement(s))).toBe('ok');
    });
    it('an optional field added to a plain statement refuses', () => {
      const plain = statement();
      const plainSig = signStatement(plain, A.privateKey).split('.')[3];
      for (const extra of [{ restoredFrom: 1 }, { migratedFrom: 'pw-steps/2' }, { rebound: s.rebound }]) {
        expect(reason(`pw3.key-a.${b64u(json({ ...plain, ...extra }))}.${plainSig}`)).toBe('signature_invalid');
      }
    });
  });

  describe('the envelope', () => {
    const env = signStatement(statement(), A.privateKey);
    const [p, kid, body, sig] = env.split('.');
    it.each([
      ['empty', ''],
      ['the prefix only', 'pw3.'],
      ['truncated by one character', env.slice(0, -1)],
      ['truncated to three parts', `${p}.${kid}.${body}`],
      ['without the signature', `${p}.${kid}.${body}.`],
      ['without the statement', `${p}.${kid}..${sig}`],
      ['without the kid', `${p}..${body}.${sig}`],
      ['statement and signature swapped', `${p}.${kid}.${sig}.${body}`],
      ['kid moved to the end', `${p}.${body}.${sig}.${kid}`],
      ['an extra part', `${env}.x`],
      ['a trailing dot', `${env}.`],
      ['a leading dot', `.${env}`],
      ['a doubled dot', `${p}.${kid}..${body}.${sig}`],
      ['another prefix', `pw2.${kid}.${body}.${sig}`],
      ['an upper-case prefix', `PW3.${kid}.${body}.${sig}`],
      ['leading space', ` ${env}`],
      ['trailing newline', `${env}\n`],
      ['padding on the signature', `${env}==`],
      ['standard base64 in the signature', `${p}.${kid}.${body}.${Buffer.from(sig, 'base64url').toString('base64')}`],
      ['a signature with one byte more', `${p}.${kid}.${body}.${b64u(Buffer.concat([Buffer.from(sig, 'base64url'), Buffer.from([0])]))}`],
      ['a signature with one byte less', `${p}.${kid}.${body}.${b64u(Buffer.from(sig, 'base64url').subarray(0, 63))}`],
    ])('refuses %s', (_name, bad) => {
      expect(reason(bad)).toBe('envelope_malformed');
    });
    it('refuses non-canonical base64url: the same bytes with other unused bits', () => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const i = alphabet.indexOf(sig[sig.length - 1]);
      const twin = alphabet[(i & 0b110000) | ((i + 1) & 0b001111)];
      const altered = `${p}.${kid}.${body}.${sig.slice(0, -1)}${twin}`;
      expect(Buffer.from(altered.split('.')[3], 'base64url')).toEqual(Buffer.from(sig, 'base64url'));
      expect(reason(altered)).toBe('envelope_malformed');
      const bytes = Buffer.from(body, 'base64url');
      if (bytes.length % 3 !== 0) {
        const j = alphabet.indexOf(body[body.length - 1]);
        const spare = bytes.length % 3 === 1 ? 0b001111 : 0b000011;
        const alteredB = `${p}.${kid}.${body.slice(0, -1)}${alphabet[(j & ~spare) | ((j + 1) & spare)]}.${sig}`;
        expect(Buffer.from(alteredB.split('.')[2], 'base64url')).toEqual(bytes);
        expect(reason(alteredB)).toBe('envelope_malformed');
      }
    });
    it('refuses a kid that differs from the signed one, or does not fit the kid format', () => {
      expect(reason(`${p}.key-b.${body}.${sig}`)).toBe('statement_invalid');
      expect(reason(`${p}.key a.${body}.${sig}`)).toBe('envelope_malformed');
      expect(reason(`${p}.${'k'.repeat(MAX_KID + 1)}.${body}.${sig}`)).toBe('envelope_malformed');
    });
    it('refuses whatever is not a string', () => {
      for (const bad of [undefined, null, 42, {}, [], Buffer.from(env), new String(env)]) expect(reason(bad)).toBe('envelope_malformed');
    });
    it('refuses a statement over MAX_STATEMENT_BYTES even when the envelope fits', () => {
      // A one-character kid leaves room in MAX_ENVELOPE_LENGTH for a few bytes more than MAX_STATEMENT_BYTES.
      const bytes = Buffer.from(json({ ...statement(), kid: 'a', name: 'n'.repeat(MAX_STATEMENT_BYTES + 40 - json({ ...statement(), kid: 'a', name: '' }).length) }));
      expect(bytes.length).toBe(MAX_STATEMENT_BYTES + 40);
      const big = envelopeOver(bytes, A.privateKey, 'a');
      expect(big.length).toBeLessThanOrEqual(MAX_ENVELOPE_LENGTH);
      expect(reason(big)).toBe('envelope_malformed');
    });
    it('refuses very large input without decoding it', () => {
      expect(MAX_ENVELOPE_LENGTH).toBe(4 + MAX_KID + 1 + Math.ceil((MAX_STATEMENT_BYTES * 4) / 3) + 1 + 86);
      const huge = `pw3.key-a.${'A'.repeat(MAX_ENVELOPE_LENGTH)}.${sig}`;
      const spy = vi.spyOn(Buffer, 'from');
      try {
        expect(reason(huge)).toBe('envelope_malformed');
        expect(spy.mock.calls.every(([arg]) => typeof arg !== 'string' || arg.length < 1000)).toBe(true);
      } finally {
        spy.mockRestore();
      }
      const big = Buffer.from(json({ ...statement(), name: 'n'.repeat(MAX_STATEMENT_BYTES) }));
      expect(reason(envelopeOver(big))).toBe('envelope_malformed');
    });
  });

  describe('the statement inside a valid signature', () => {
    const s = statement();
    const canon = json(s);
    const r = full().rebound!;
    it('verifies when the bytes are canonical', () => {
      expect(reason(envelopeOver(canon))).toBe('ok');
    });
    const BAD_TEXTS = ['\u0007', '\u007f', '\u0085', '\ud800', '\udc00'];
    const textCases = BAD_TEXTS.flatMap((bad) => [
      [`name with ${escape(bad)}`, json({ ...s, name: `a${bad}b` })],
      [`bind.start with ${escape(bad)}`, json({ ...s, bind: { ...s.bind, start: `a${bad}b` } })],
      [`bind.siteLogin with ${escape(bad)}`, json({ ...s, bind: { ...s.bind, siteLogin: `a${bad}b` } })],
      [`bind.instance with ${escape(bad)}`, json({ ...s, bind: { ...s.bind, instance: `a${bad}b` } })],
      [`by with ${escape(bad)}`, json({ ...s, by: `a${bad}b` })],
      ...(['by', 'start', 'siteLogin', 'instance'] as const).map((f) => [`rebound.${f} with ${escape(bad)}`, json({ ...s, rebound: { ...r, [f]: `a${bad}b` } })]),
    ]) as Array<[string, string]>;
    it.each([
      ['a duplicate key (last wins in JSON.parse)', canon.replace('"by":', '"by":"attacker@example.com","by":')],
      ['a duplicate key (first wins elsewhere)', canon.replace(/}$/, ',"by":"attacker@example.com"}')],
      ['whitespace', JSON.stringify(JSON.parse(canon), null, 1)],
      ['keys out of order', JSON.stringify({ name: s.name, ...JSON.parse(canon) })],
      ['a number written as 3.0', canon.replace('"version":3', '"version":3.0')],
      ['a number in exponent form', canon.replace('"version":3', '"version":3e0')],
      ['an escaped character that need not be', canon.replace('"orders-export"', '"\\u006frders-export"')],
      ['a byte order mark', `﻿${canon}`],
      ['a trailing newline', `${canon}\n`],
      ['an unknown top-level field', json({ ...s, approved: true })],
      ['an unknown field in bind', json({ ...s, bind: { ...s.bind, origin: 'https://x' } })],
      ['bind without instance', json({ ...s, bind: { start: s.bind.start, siteLogin: s.bind.siteLogin } })],
      ['an unknown field in ai', json({ ...s, ai: { ...s.ai, model: 'x' } })],
      ['an unknown field in rebound', json({ ...s, rebound: { ...r, note: 'x' } })],
      ['rebound without instance', json({ ...s, rebound: { ...r, instance: undefined } })],
      ['a rebound after the approval', json({ ...s, rebound: { ...r, at: s.at + 1 } })],
      ['a rebound fingerprint that is not hex', json({ ...s, rebound: { ...r, fp: 'z'.repeat(64) } })],
      ['a rebound kid with a dot', json({ ...s, rebound: { ...r, kid: 'a.b' } })],
      ['a __proto__ field', canon.replace(/}$/, ',"__proto__":{"admin":true}}')],
      ['a missing field', json({ ...s, ai: undefined })],
      ['another domain', json({ ...s, d: 'pw-steps/2' })],
      ['a version of 0', json({ ...s, version: 0 })],
      ['a fractional version', json({ ...s, version: 3.5 })],
      ['a version as a string', json({ ...s, version: '3' })],
      ['an upper-case hash', json({ ...s, hash: s.hash.toUpperCase() })],
      ['a short hash', json({ ...s, hash: s.hash.slice(2) })],
      ['a negative at', json({ ...s, at: -1 })],
      ['at in milliseconds', json({ ...s, at: NOW.getTime() - 1000, exp: NOW.getTime() + 1000 })],
      ['exp not after at', json({ ...s, exp: s.at })],
      ['exp more than MAX_APPROVAL_DAYS after at', json({ ...s, exp: s.at + MAX_APPROVAL_DAYS * DAY + 1 })],
      ['restoredFrom not below version', json({ ...s, restoredFrom: 3 })],
      ['restoredFrom 0', json({ ...s, restoredFrom: 0 })],
      ['restoredFrom -1', json({ ...s, restoredFrom: -1 })],
      ['restoredFrom 1.5', json({ ...s, restoredFrom: 1.5 })],
      ['migratedFrom of another scheme', json({ ...s, migratedFrom: 'pw-steps/1' })],
      ['a boolean as a number', json({ ...s, ai: { repair: 1, pictures: false } })],
      ['an array statement', json([s])],
      ['null', 'null'],
      ...textCases,
    ])('refuses %s', (_name, bytes) => {
      expect(bytes).not.toBe(canon);
      expect(reason(envelopeOver(bytes))).toBe('statement_invalid');
    });
    it('accepts exp exactly MAX_APPROVAL_DAYS after at', () => {
      expect(reason(envelopeOver(json({ ...s, exp: s.at + MAX_APPROVAL_DAYS * DAY })))).toBe('ok');
    });
    it('refuses bytes that are not UTF-8', () => {
      const bytes = Buffer.concat([Buffer.from(canon.slice(0, -2)), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
      expect(reason(envelopeOver(bytes))).toBe('statement_invalid');
    });
    it('refuses a statement whose kid is not the envelope kid, even signed', () => {
      expect(reason(envelopeOver(canon, A.privateKey, 'key-b'))).toBe('statement_invalid');
    });
  });

  describe('trust is decided by fingerprint, not by the kid or the candidate list', () => {
    it('refuses a signature from a key that is not a candidate', () => {
      const env = signStatement(statement(), C.privateKey);
      expect(reason(env, { keys: [A.publicKey, B.publicKey], trusted: [A.fp, B.fp, C.fp] })).toBe('signature_invalid');
      expect(reason(env, { keys: [], trusted: [C.fp] })).toBe('signature_invalid');
    });
    it('refuses a fresh key that copies a trusted key\'s kid, even when it is a candidate: key_untrusted', () => {
      const env = signStatement(statement({ kid: 'key-a' }), C.privateKey);
      expect(check(env, { keys: [A.publicKey, C.publicKey], trusted: [A.fp] })).toEqual({ ok: false, reason: 'key_untrusted', unusableKeys: 0 });
      expect(reason(env, { keys: [A.publicKey, C.publicKey], trusted: [] })).toBe('key_untrusted');
    });
    it('accepts a trusted candidate, whatever kid it was signed under; the fingerprint is the signer\'s', () => {
      const env = signStatement(statement({ kid: 'key-b' }), C.privateKey);
      expect(reason(env, { keys: [B.publicKey], trusted: [B.fp, C.fp] })).toBe('signature_invalid');
      const r = check(env, { keys: [B.publicKey, A.publicKey, C.publicKey], trusted: new Set([A.fp, B.fp, C.fp]) });
      expect(r).toMatchObject({ ok: true, fingerprint: C.fp });
      expect(r.ok && r.statement.kid).toBe('key-b');
    });
    it('accepts every candidate with \'any-candidate\'', () => {
      const env = signStatement(statement(), C.privateKey);
      expect(check(env, { keys: [A.publicKey, C.publicKey], trusted: 'any-candidate' })).toMatchObject({ ok: true, fingerprint: C.fp });
    });
    it('counts the candidates that are not usable keys', () => {
      const env = signStatement(statement(), A.privateKey);
      expect(check(env, { keys: ['garbage', SMALL, A.privateKey, A.publicKey], trusted: 'any-candidate' })).toMatchObject({ ok: true, unusableKeys: 3 });
      // Untrusted candidates are checked only when no trusted one verified.
      expect(check(env, { keys: ['garbage', SMALL, A.publicKey], trusted: [A.fp] })).toMatchObject({ ok: true, unusableKeys: 1 });
      expect(check(env, { keys: ['garbage', SMALL, B.publicKey], trusted: [A.fp] })).toEqual({ ok: false, reason: 'signature_invalid', unusableKeys: 2 });
      expect(check(env, { keys: ['garbage', SMALL], trusted: 'any-candidate' })).toEqual({ ok: false, reason: 'signature_invalid', unusableKeys: 2 });
    });
    it('bounds the number of candidate keys', () => {
      const env = signStatement(statement(), A.privateKey);
      expect(reason(env, { keys: [...Array(MAX_CANDIDATE_KEYS - 1).fill(B.publicKey), A.publicKey] })).toBe('ok');
      expect(reason(env, { keys: [...Array(MAX_CANDIDATE_KEYS).fill(B.publicKey), A.publicKey] })).toBe('too_many_keys');
    });
  });

  describe('never throws, whatever the options are', () => {
    const env = signStatement(statement(), A.privateKey);
    const throwing = () => {
      throw new Error('boom');
    };
    it.each<[string, unknown]>([
      ['no options', undefined],
      ['null options', null],
      ['a number for now', { keys: [A.publicKey], trusted: [A.fp], now: Date.now() }],
      ['an invalid Date', { keys: [A.publicKey], trusted: [A.fp], now: new Date(Number.NaN) }],
      ['a string for now', { keys: [A.publicKey], trusted: [A.fp], now: NOW.toISOString() }],
      ['keys that are not an array', { keys: A.publicKey, trusted: [A.fp] }],
      ['keys whose length throws', { keys: new Proxy([A.publicKey], { get: (t, k) => (k === 'length' ? throwing() : Reflect.get(t, k)) }), trusted: [A.fp] }],
      ['keys whose items throw', { keys: new Proxy([A.publicKey], { get: (t, k) => (k === '0' ? throwing() : Reflect.get(t, k)) }), trusted: [A.fp] }],
      ['a getter for keys that throws', { get keys() { return throwing(); }, trusted: [A.fp] }],
      ['no trusted', { keys: [A.publicKey] }],
      ['trusted as a string', { keys: [A.publicKey], trusted: A.fp }],
      ['trusted as another word', { keys: [A.publicKey], trusted: 'any' }],
      ['an upper-case fingerprint', { keys: [A.publicKey], trusted: [A.fp.toUpperCase()] }],
      ['a fingerprint with colons', { keys: [A.publicKey], trusted: [A.fp.match(/../g)!.join(':')] }],
      ['trusted whose iterator throws', { keys: [A.publicKey], trusted: { [Symbol.iterator]: throwing } }],
      ['more trusted keys than MAX_TRUSTED_KEYS', { keys: [A.publicKey], trusted: Array.from({ length: MAX_TRUSTED_KEYS + 1 }, (_, i) => sha256(String(i))) }],
    ])('refuses %s as invalid_argument', (_name, opts) => {
      expect(verifyStatement(env, opts as never)).toEqual({ ok: false, reason: 'invalid_argument', unusableKeys: 0 });
    });
    it('stops reading a trusted list without end at MAX_TRUSTED_KEYS', () => {
      // The generator fails instead of running forever, so a missing limit fails this test rather than hanging it.
      let read = 0;
      const endless = (function* () {
        for (;;) {
          if (++read > MAX_TRUSTED_KEYS + 5) throw new Error('read past the limit');
          yield A.fp;
        }
      })();
      expect(verifyStatement(env, { keys: [A.publicKey], trusted: endless, now: NOW })).toEqual({ ok: false, reason: 'invalid_argument', unusableKeys: 0 });
      expect(read).toBe(MAX_TRUSTED_KEYS + 1);
    });
    it('copies the key list without its species constructor', () => {
      const keys = [A.publicKey];
      class Huge extends Array {
        constructor() {
          super();
          return new Proxy(this, { get: (t, k) => (k === 'length' ? 1e9 : Reflect.get(t, k)) });
        }
      }
      (keys as unknown as { constructor: unknown }).constructor = { [Symbol.species]: Huge };
      expect(check(env, { keys })).toEqual({ ok: true, statement: statement(), fingerprint: A.fp, unusableKeys: 0 });
    });
    it('reads keys without their iterator, and candidates that throw are unusable', () => {
      const keys = [A.publicKey];
      Object.defineProperty(keys, Symbol.iterator, { value: () => { throw new Error('boom'); } });
      expect(reason(env, { keys })).toBe('ok');
      const hostile = new Proxy({}, { get: () => { throw new Error('boom'); }, getPrototypeOf: () => { throw new Error('boom'); } });
      expect(check(env, { keys: [hostile, A.publicKey] })).toMatchObject({ ok: true, unusableKeys: 1 });
    });
    it('verifySignedSteps refuses a Site Login or instance that is not a string', () => {
      expect(stepsReason(doc(), env, { siteLogin: undefined })).toBe('invalid_argument');
      expect(stepsReason(doc(), env, { instance: null })).toBe('invalid_argument');
      expect(stepsReason(doc(), env, { now: 0 })).toBe('invalid_argument');
      expect(verifySignedSteps(doc(), env, null as never)).toEqual({ ok: false, reason: 'invalid_argument', unusableKeys: 0 });
    });
  });

  describe('time', () => {
    const env = signStatement(statement(), A.privateKey);
    it('refuses an expired statement', () => {
      expect(reason(env, { now: new Date(EXP * 1000 - 1000) })).toBe('ok');
      expect(reason(env, { now: new Date(EXP * 1000) })).toBe('statement_expired');
      expect(reason(env, { now: new Date(EXP * 1000 + 1) })).toBe('statement_expired');
    });
    it('refuses a statement approved more than CLOCK_SKEW_SECONDS in the future', () => {
      expect(CLOCK_SKEW_SECONDS).toBe(300);
      expect(reason(env, { now: new Date((AT - CLOCK_SKEW_SECONDS) * 1000) })).toBe('ok');
      expect(reason(env, { now: new Date((AT - CLOCK_SKEW_SECONDS - 1) * 1000) })).toBe('statement_not_yet_valid');
    });
    it('reads now.getTime() once: a Date that answers a finite time first and NaN after is read at the first answer', () => {
      let calls = 0;
      class Flaky extends Date {
        override getTime() {
          calls += 1;
          return calls === 1 ? NOW.getTime() : Number.NaN;
        }
      }
      expect(reason(env, { now: new Flaky() })).toBe('ok');
      expect(calls).toBe(1);
      calls = 0;
      expect(stepsReason(doc(), env, { now: new Flaky() })).toBe('ok');
      expect(calls).toBe(1);
    });
    it('uses the current time when now is absent', () => {
      const current = Math.floor(Date.now() / 1000);
      const live = signStatement(statement({ at: current - 10, exp: current + 3600 }), A.privateKey);
      expect(verifyStatement(live, { keys: [A.publicKey], trusted: [A.fp] }).ok).toBe(true);
    });
  });

  describe('speed: each key goes through the curve arithmetic once', () => {
    it('keeps at most 256 keys: the oldest is validated again', () => {
      const first = pair();
      const env = signStatement(statement(), first.privateKey);
      expect(reason(env, { keys: [first.publicKey], trusted: [first.fp] })).toBe('ok');
      const before = curveValidationCount();
      expect(reason(env, { keys: [first.publicKey], trusted: [first.fp] })).toBe('ok');
      expect(curveValidationCount()).toBe(before);
      for (let i = 0; i < 256; i++) keyFingerprintOf(pair().publicKey);
      const after = curveValidationCount();
      expect(reason(env, { keys: [first.publicKey], trusted: [first.fp] })).toBe('ok');
      expect(curveValidationCount()).toBe(after + 1);
    });
    it('validates trusted candidates once, untrusted ones not at all on success', () => {
      const fresh = Array.from({ length: 5 }, pair);
      const env = signStatement(statement(), fresh[4].privateKey);
      const keys = fresh.map((k) => k.publicKey);
      const before = curveValidationCount();
      expect(reason(env, { keys, trusted: fresh.map((k) => k.fp) })).toBe('ok');
      expect(curveValidationCount() - before).toBe(5);
      for (let i = 0; i < 500; i++) expect(reason(env, { keys: fresh.map((k) => k.pem), trusted: fresh.map((k) => k.fp) })).toBe('ok');
      expect(curveValidationCount() - before).toBe(5);
      const others = Array.from({ length: 5 }, pair);
      const env2 = signStatement(statement(), others[0].privateKey);
      const before2 = curveValidationCount();
      expect(reason(env2, { keys: others.map((k) => k.publicKey), trusted: [others[0].fp] })).toBe('ok');
      expect(curveValidationCount() - before2).toBe(1);
    });
  });
});

describe('pw-steps/2 and pw-steps/3 never verify as each other', () => {
  const HMAC_KEY = 'a-legacy-hmac-key-of-at-least-32-chars';
  it('a pw-steps/2 MAC is not a pw-steps/3 envelope', () => {
    const { signature } = signScript(doc(), HMAC_KEY, { approvedBy: 'approver@example.com', siteLoginId: 'cred-7' });
    expect(MAC_DOMAIN).toBe('pw-steps/2');
    expect(reason(signature)).toBe('envelope_malformed');
    expect(reason(`pw3.key-a.${signature}`)).toBe('envelope_malformed');
  });
  it('a pw-steps/3 envelope is not a pw-steps/2 MAC, whatever key the MAC is given', () => {
    const env = signStatement(statement(), A.privateKey);
    for (const key of [HMAC_KEY, A.pem, env]) {
      expect(verifyScript(doc(), key, { approvedBy: 'approver@example.com', siteLoginId: 'cred-7', signature: env })).toBe(false);
      for (const part of env.split('.')) {
        expect(verifyScript(doc(), key, { approvedBy: 'approver@example.com', siteLoginId: 'cred-7', signature: part })).toBe(false);
      }
    }
  });
  it('an Ed25519 signature over the statement under the pw-steps/2 domain, or none, refuses', () => {
    const canon = json(statement());
    expect(reason(envelopeOver(canon, A.privateKey, 'key-a', 'pw-steps/2\n'))).toBe('signature_invalid');
    expect(reason(envelopeOver(canon, A.privateKey, 'key-a', ''))).toBe('signature_invalid');
    expect(reason(envelopeOver(canon, A.privateKey, 'key-a', 'pw-steps/3'))).toBe('signature_invalid');
    const d2 = json({ ...statement(), d: 'pw-steps/2' });
    expect(reason(envelopeOver(d2, A.privateKey, 'key-a', 'pw-steps/2\n'))).not.toBe('ok');
  });
  it('the pw-steps/2 MAC input cannot be fed to pw-steps/3 as a statement', () => {
    const hash = scriptHash(doc());
    const macInput = ['pw-steps/2', hash, 'orders-export', '3', 'erp-test.example.com', 'cred-7', 'approver@example.com'].join('\n');
    expect(createHmac('sha256', HMAC_KEY).update(macInput).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
    expect(reason(envelopeOver(macInput))).toBe('statement_invalid');
  });
});

describe('portableHash', () => {
  it('is equal for the same steps on two instances on one scheme, and differs across schemes', () => {
    expect(portableHash(doc('https://erp-test.example.com'))).toBe(portableHash(doc('https://erp.example.com')));
    expect(portableHash(doc('http://127.0.0.1:8080'))).toBe(portableHash(doc('http://erp.example.com')));
    expect(portableHash(doc('https://erp.example.com'))).not.toBe(portableHash(doc('http://erp.example.com')));
    expect(scriptHash(doc('https://erp-test.example.com'))).not.toBe(scriptHash(doc('https://erp.example.com')));
  });
  it('has a fixed value for a fixed document', () => {
    expect(portableHash(doc())).toBe('b2610b8c6682f99f501f2c9d798a33eb5d7d367ed20527b3fa6394f203c63902');
    expect(portableHash(desktopDoc)).toBe('a0efa5691805f6d199e2efaa3b58bf035a0dcd557c7e786b833216859eb1e3b5');
  });
  it('is not the document hash', () => {
    expect(portableHash(doc())).not.toBe(scriptHash(doc()));
    expect(portableHash(desktopDoc)).not.toBe(scriptHash(desktopDoc));
  });
  it('is the same with or without a startUrl only when the documents are the same', () => {
    const { startUrl: _drop, ...rest } = doc();
    expect(portableHash(rest)).not.toBe(portableHash(doc()));
  });

  describe('the sample documents, moved from a test origin to production by replacing the origin', () => {
    const SAMPLES = ['sandbox-email-code', 'sandbox-line-items', 'sandbox-rows'];
    it.each(SAMPLES)('%s', (name) => {
      const source = readFileSync(new URL(`../../../docs/samples/${name}.steps.json`, import.meta.url), 'utf8');
      expect(source).toContain('http://sandbox:8080');
      // split/join: a literal replacement that no reader mistakes for a URL pattern.
      const moved = JSON.parse(source.split('http://sandbox:8080').join('http://erp.example.com'));
      expect(portableHash(moved)).toBe(portableHash(JSON.parse(source)));
      expect(scriptHash(moved)).not.toBe(scriptHash(JSON.parse(source)));
      // To https: the scheme is part of what was approved.
      const toHttps = JSON.parse(source.split('http://sandbox:8080').join('https://erp.example.com'));
      expect(portableHash(toHttps)).not.toBe(portableHash(JSON.parse(source)));
    });
  });

  const base = portableHash(doc());
  it.each<[string, (d: any) => void]>([
    ['the name', (d) => { d.name = 'orders-export-2'; }],
    ['the version', (d) => { d.version = 4; }],
    ['an intent', (d) => { d.steps[0].intent = 'Open orders.'; }],
    ['a path on the start origin', (d) => { d.steps[0].goto = d.steps[0].goto.replace('/orders', '/order'); }],
    ['a query on the start origin', (d) => { d.steps[0].goto = d.steps[0].goto.replace('open', 'closed'); }],
    ['the start path', (d) => { d.startUrl = d.startUrl.replace('/login', '/signin'); }],
    ['a URL on another origin', (d) => { d.steps[2].goto = 'https://rates.example.net/today'; }],
    ['one goto moved to another origin', (d) => { d.steps[0].goto = 'https://erp.example.com/orders?status=open'; }],
    ['a look-alike origin', (d) => { d.steps[0].goto = 'https://erp-test.example.com.evil.example/orders?status=open'; }],
    ['userinfo before the host', (d) => { d.steps[0].goto = 'https://erp-test.example.com@evil.example/orders?status=open'; }],
    ['an explicit port', (d) => { d.steps[0].goto = 'https://erp-test.example.com:443/orders?status=open'; }],
    ['a host field to another host', (d) => { d.steps[1].allow[0].host = 'api.example.com'; }],
    ['the submit host removed', (d) => { delete d.steps[1].submit.host; }],
    ['an allowed method', (d) => { d.steps[1].allow[0].method = 'PUT'; }],
    ['a step removed', (d) => { d.steps.pop(); }],
    ['steps swapped', (d) => { d.steps.reverse(); }],
    ['a field added', (d) => { d.steps[0].checkpoint = true; }],
  ])('differs when %s changes', (_name, change) => {
    const d = structuredClone(doc());
    change(d);
    expect(portableHash(d)).not.toBe(base);
  });

  it('marks the start origin inside a longer string, where the origin ends', () => {
    const withIntent = (origin: string, intent: (o: string) => string) => {
      const d = structuredClone(doc(origin));
      d.steps[0].intent = intent(origin);
      return portableHash(d);
    };
    for (const intent of [(o: string) => `Open ${o}/orders now`, (o: string) => `${o} and ${o}/x`, (o: string) => `(${o}|${o}#a)`, (o: string) => `${o} ${o}?q`]) {
      expect(withIntent('https://erp-test.example.com', intent), intent('O')).toBe(withIntent('https://erp.example.com', intent));
    }
  });

  it('a document that still names the source host is not portable', () => {
    // Each pair: the same steps moved by replacing the origin, with one reference to the host in another form that
    // the replacement leaves behind. After the move the run would still go to (or name) the source host.
    const FORMS: Array<[string, (h: string) => string]> = [
      ['protocol-relative', (h) => `//${h}/x`],
      ['upper case', (h) => `HTTPS://${h.toUpperCase()}/x`],
      ['userinfo', (h) => `https://user@${h}/x`],
      ['an explicit default port', (h) => `https://${h}:443/x`],
      ['another scheme', (h) => `http://${h}/x`],
      ['the bare host in a sentence', (h) => `Sign in at ${h} first`],
      ['the host as a word in a pattern', (h) => `^(www\\.)?${h.replaceAll('.', '\\.')}$`],
      ['the origin followed by a character that continues it', (h) => `https://${h}$`],
    ];
    for (const [form, f] of FORMS) {
      const atTest = structuredClone(doc('https://erp-test.example.com'));
      atTest.steps[2].intent = f('erp-test.example.com');
      // Moved: every marked reference now names production; the one in another form still names the test host.
      const moved = structuredClone(doc('https://erp.example.com'));
      moved.steps[2].intent = f('erp-test.example.com');
      expect(portableHash(moved), form).not.toBe(portableHash(atTest));
      const atProd = structuredClone(doc('https://erp.example.com'));
      atProd.steps[2].intent = f('erp.example.com');
      expect(portableHash(atProd), form).not.toBe(portableHash(atTest));
    }
    // A name that only begins like the host is not the host.
    const d = structuredClone(doc('http://sandbox:8080'));
    d.name = 'sandbox-orders';
    expect(portableHash(d)).toBe(portableHash({ ...structuredClone(doc('http://erp.example.com')), name: 'sandbox-orders' }));
  });

  describe('every spelling the URL parser reads as the start host binds the document', () => {
    const bound = (d: unknown, origin: string) => portableHash(d) === sha256(`pw-steps/3 portable\n${canonicalize(['u', origin, portableForm(d)])}`);
    const mk = (origin: string, goto: string, intent = 'Admin') => ({
      name: 'orders', version: 1, startUrl: `${origin}/login`, steps: [{ intent: 'Open', goto: `${origin}/orders` }, { intent, goto }],
    });
    const moveTo = (to: string, from: string, goto: string, intent?: string) => mk(to, goto.startsWith(from) ? to + goto.slice(from.length) : goto, intent);
    const X = 'https://erp-test.example.com';
    const XI = 'http://10.0.0.5:8080';
    const X6 = 'http://[::1]:8080';
    const XN = 'https://xn--bcher-kva.example';
    const XD = 'https://erp-test.example.com.';
    const Y = 'https://erp.example.com';
    const YH = 'http://erp.example.com';
    it.each<[string, string, string, string]>([
      ['percent-encoded letter', X, Y, 'https://erp-te%73t.example.com/admin'],
      ['tab inside the host', X, Y, 'https://erp-te\tst.example.com/admin'],
      ['newline inside the host', X, Y, 'https://erp-te\nst.example.com/admin'],
      ['carriage return inside the host', X, Y, 'https://erp-te\rst.example.com/admin'],
      ['ideographic full stops (U+3002)', X, Y, 'https://erp-test。example。com/admin'],
      ['full-width full stops (U+FF0E)', X, Y, 'https://erp-test．example．com/admin'],
      ['half-width ideographic stops (U+FF61)', X, Y, 'https://erp-test｡example｡com/admin'],
      ['full-width letters', X, Y, 'https://ｅｒｐ-test.example.com/admin'],
      ['%2e after the origin (another host, still the start host in a spelling)', X, Y, 'https://erp-test.example.com%2eevil.net/admin'],
      ['%2F after the origin', X, Y, 'https://erp-test.example.com%2Fadmin'],
      ['a tab after the origin', X, Y, 'https://erp-test.example.com\t/admin'],
      ['upper-case non-ASCII host of an IDN start', XN, Y, 'https://BÜCHER.example/admin'],
      ['hex IPv4', XI, YH, 'http://0x0a.0.0.5:8080/a'],
      ['decimal IPv4', XI, YH, 'http://167772165:8080/a'],
      ['two-part IPv4', XI, YH, 'http://10.5:8080/a'],
      ['octal IPv4', XI, YH, 'http://012.0.0.5:8080/a'],
      ['IPv6 written out', X6, YH, 'http://[0:0:0:0:0:0:0:1]:8080/a'],
    ])('%s', (_name, from, to, goto) => {
      const d = mk(from, goto);
      expect(bound(d, new URL(from).origin)).toBe(true);
      expect(portableHash(moveTo(to, from, goto))).not.toBe(portableHash(d));
    });
    it.each<[string, string, string]>([
      ['the IP start written out in full in a sentence', XI, 'Pick release 10.0.0.5 of the tool'],
      ['a numeric form of an IP start after a slash', XI, 'Open /0x0a.0.0.5 in the browser'],
      ['a decimal form of an IP start after an at sign', XI, 'Ask ops@167772165 for the file'],
      ['a numeric form of an IP start after a colon', XI, 'Use http:167772165:8080 for the file'],
      ['an IPv6 start written out after a slash', X6, 'Open //[0:0:0:0:0:0:0:1]:8080/x'],
      ['an IPv6 start after a scheme without slashes (another scheme reads it as a host)', X6, 'https:[0:0:0:0:0:0:0:1]/x'],
      ['the IPv4-mapped form of an IPv4 start, in hex', XI, 'http://[::ffff:a00:5]:8080/a'],
      ['the IPv4-mapped form of an IPv4 start, dotted', XI, 'Open //[::ffff:10.0.0.5]/a'],
      ['the start host followed by a comma (the token rule reads `host,` as another host)', X, 'Sign in at erp-test.example.com, then'],
      ['the start host as an escaped pattern', X, '^https://erp-test\\.example\\.com/'],
      ['a full-width host followed by a comma, found in the normalised view', X, 'Sign in at ｅｒｐ-test.example.com, then'],
      ['ideographic full stops followed by a comma, found in the normalised view', X, 'Sign in at erp-test。example。com, then'],
      ['percent-encoded slashes before a host with an ignored code point, found only in the normalised view', X, '%2F%2Ferp-te%C2%ADst.example.com%2Fadmin'],
      ['a start host with a trailing dot, written without it', XD, 'https://erp-test.example.com/admin'],
      ['a start host without a trailing dot, written with it', X, 'https://erp-test.example.com./admin'],
      ['the start host, exactly, as text that is not a host field', X, 'erp-test.example.com'],
      ['the start host after a URL-encoded dot', X, 'see erp-test%2Eexample%2Ecom'],
      ['a percent-encoded letter in a run with a malformed sequence', X, 'see erp-test.example.co%6d%ff'],
      ['full-width letters in text', X, 'Sign in at \uff45\uff52\uff50-test.example.com'],
      ['ideographic full stops in text', X, 'Sign in at erp-test\u3002example\u3002com'],
      ['a tab inside the host in text', X, 'Sign in at erp-te\tst.example.com'],
    ])('%s', (_name, from, intent) => {
      const d = mk(from, `${from}/x`, intent);
      expect(bound(d, new URL(from).origin)).toBe(true);
      const to = from.startsWith('https') ? Y : YH;
      expect(portableHash(mk(to, `${to}/x`, intent))).not.toBe(portableHash(d));
    });
    it.each<[string, string, string]>([
      ['a host that extends the start host', X, 'https://erp-test.example.community/a'],
      ['a host that ends with the start host', X, 'https://my-erp-test.example.com/a'],
      ['a subdomain of the start host', X, 'https://api.erp-test.example.com/a'],
      ['a full-width host that ends with the start host', X, 'https://ｍｙ-erp-test.example.com/a'],
      ['a host that only starts like the start host', X, 'https://erp-test.example.co/a'],
      ['a numeric host that is another address', XI, 'http://167772166:8080/a'],
      ['a short numeric host that is another address', XI, 'http://10.6:8080/a'],
      ['a number that is not an address', XI, 'https://rates.example.org/today?n=42'],
    ])('stays portable: %s', (_name, from, goto) => {
      const d = mk(from, goto);
      expect(bound(d, new URL(from).origin)).toBe(false);
      const to = from.startsWith('https') ? Y : YH;
      expect(portableHash(mk(to, goto))).toBe(portableHash(d));
    });
    it.each<[string, string, string]>([
      ['a numeric form of an IP start in plain text (a number is a host only after / \\ @ or :)', XI, 'Open 0x0a.0.0.5 in the browser'],
      ['a decimal form of an IP start in plain text', XI, 'Ask 167772165 for the file'],
      ['a short numeric form of an IP start as an amount', XI, 'Pay 10.5 now'],
      ['an IPv6 start in colon form without brackets, which the parser never reads as a host', X6, 'Loopback is 0:0:0:0:0:0:0:1 here'],
      ['an IPv6 start in brackets in plain text, not after / \\ @ or :', X6, 'Loopback is [0:0:0:0:0:0:0:1] here'],
    ])('stays portable: %s', (_name, from, intent) => {
      const d = mk(from, `${from}/x`, intent);
      expect(bound(d, new URL(from).origin)).toBe(false);
      const to = from.startsWith('https') ? Y : YH;
      expect(portableHash(mk(to, `${to}/x`, intent))).toBe(portableHash(d));
    });
    it('decides %252e: bound, though the parser refuses it as a host (the normalised view decodes it once more, and a doubt resolves to bound)', () => {
      const goto = '//erp-test%252eexample.com/admin';
      expect(() => new URL(goto, `${Y}/login`)).toThrow();
      const d = mk(X, goto);
      expect(bound(d, X)).toBe(true);
      expect(portableHash(mk(Y, goto))).not.toBe(portableHash(d));
    });
    it('a host field naming an IP start in another spelling binds: the whole value of a host field is read as a host', () => {
      const withHost = (origin: string, host: string) => ({
        name: 'orders', version: 1, startUrl: `${origin}/login`,
        steps: [{ intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/save', host } }],
      });
      expect(bound(withHost(XI, '167772165:8080'), XI)).toBe(true);
      expect(bound(withHost(XI, '0x0a.0.0.5'), XI)).toBe(true);
      expect(bound(withHost(XI, '10.0.0.6:8080'), XI)).toBe(false);
      // The start host as written is the host field marking, portable.
      expect(portableHash(withHost(XI, '10.0.0.5:8080'))).toBe(portableHash(withHost(YH, 'erp.example.com')));
    });

    describe('ordinary documents stay portable unless they name the start host', () => {
      const S = (o: string, extra: Record<string, unknown>[] = []) => ({
        name: 'orders-export', version: 3, startUrl: `${o}/login`, steps: [
          { intent: 'Open orders', goto: `${o}/orders?status=open` },
          { intent: 'Filter', fill: { field: { label: 'Customer' }, value: '{{var.customer}}' } },
          { intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/orders/save', host: new URL(o).host } },
          ...extra],
      });
      it.each<[string, string, Record<string, unknown>[], boolean]>([
        ['relative and absolute gotos', 'https://erp-test.example.com', [{ intent: 'Reports', goto: '/reports' }, { intent: 'Rates', goto: 'https://rates.example.org/today' }], false],
        ['text naming hosts that share a suffix', 'https://erp-test.example.com', [{ intent: 'Check test.example.com and erp.example.com status', click: { text: 'Status' } }], false],
        ['text naming a host that ends with the start host', 'https://test.example.com', [{ intent: 'Compare with erp-test.example.com', click: { text: 'Compare' } }], false],
        ['bound: text naming the start host followed by a dot and more (example.com.au; a doubt)', 'https://example.com', [{ intent: 'Open the AU shop at example.com.au', click: { text: 'AU' } }], true],
        ['an IP start and an amount', 'http://10.0.0.5:8080', [{ intent: 'Set the amount', fill: { field: { label: 'Amount' }, value: '10.5' } }], false],
        ['an IP start, a version and a date', 'http://10.0.0.5:8080', [{ intent: 'Pick release 10.0.5 of 2026.12', click: { text: 'Release 10.0.5' } }], false],
        ['an IP start and a weight', 'https://127.0.0.1:8443', [{ intent: 'Weight 127.1 kg', fill: { field: { label: 'Weight' }, value: '127.1' } }], false],
        ['bound: an e-mail address at the start host', 'https://erp-test.example.com', [{ intent: 'Notify', fill: { field: { label: 'To' }, value: 'ops@erp-test.example.com' } }], true],
        ['an e-mail address at the parent domain', 'https://erp-test.example.com', [{ intent: 'Notify', fill: { field: { label: 'To' }, value: 'ops@example.com' } }], false],
        ['an IP start, an order number and a price', 'http://10.0.0.5:8080', [{ intent: 'Order 10, discount 0.5', click: { text: 'Apply' } }], false],
      ])('%s', (_name, origin, extra, isBound) => {
        const d = S(origin, extra);
        expect(bound(d, new URL(origin).origin)).toBe(isBound);
        // Moved to a host none of the texts names.
        const to = origin.startsWith('https') ? 'https://prod.example.net' : 'http://prod.example.net';
        if (!isBound) expect(portableHash(S(to, extra))).toBe(portableHash(d));
      });
    });
    it('ends the origin only where the URL parser ends the host', () => {
      // Each character that ends the origin here makes the parser end the host there too, or refuse the URL.
      for (const c of ['/', '?', '#', '\\', ' ', '<', '>', '[', ']', '^', '|', '\u0000', '\u0001', '\u000b', '\u000c', '\u001f', '\u007f']) {
        let hostname: string | undefined;
        try {
          hostname = new URL(`${X}${c}evil.net/`).hostname;
        } catch {
          hostname = undefined;
        }
        expect(hostname === undefined || hostname === 'erp-test.example.com', JSON.stringify(c)).toBe(true);
        expect(bound(mk(X, `${X}${c}x`), X), JSON.stringify(c)).toBe(false);
      }
      // `%`, tab, LF and CR do not end it (the parser decodes `%2e` and drops tab and newlines): such a literal binds.
      for (const c of ['%2e', '%41', '\t', '\n', '\r']) expect(bound(mk(X, `${X}${c}evil.net/`), X), JSON.stringify(c)).toBe(true);
    });
  });

  describe('the token rule: each spelling of the start host, in each wrapper and each position the engine reads as an address, binds', () => {
    const X = 'https://erp-test.example.com';
    const XD = 'https://erp-test.example.com.';
    const XP = 'https://erp-test.example.com:8443';
    const XN = 'https://xn--bcher-kva.example';
    const XI = 'http://10.0.0.5:8080';
    const X6 = 'http://[::1]:8080';
    const Y = 'https://erp.example.com';
    const YP = 'https://erp.example.com:8443';
    const YI = 'http://erp.example.com:8080';
    const H = 'erp-test.example.com';
    /** A sample from each range of code points every supported Node's host parser ignores, plane 14 included. */
    const IGNORED = [0xad, 0x34f, 0x180b, 0x200b, 0x2060, 0xfe00, 0xfe0f, 0xfeff, 0x1bca0, 0xe0100];
    /** Code points that newer Unicode data (Node 26) ignores in a host and older data (Node 22) refuses. */
    const IGNORED_BY_NEWER_DATA = [0x115f, 0x17b4, 0x206a, 0x3164, 0xffa0, 0x1d173];
    const ignoredHere = (cp: number) => {
      try {
        return new URL(`http://a${String.fromCodePoint(cp)}b.example/`).hostname === 'ab.example';
      } catch {
        return false;
      }
    };
    const insert = (s: string, i: number, c: string) => s.slice(0, i) + c + s.slice(i);
    const pct = (s: string) => [...Buffer.from(s, 'utf8')].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
    const fullWidth = (s: string) => s.replace(/[!-~]/g, (c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0));
    const ROWS: Array<[string, string, string, string]> = [
      ['as written', X, Y, H],
      ['upper case', X, Y, H.toUpperCase()],
      ['a trailing dot the start does not have', X, Y, `${H}.`],
      ['a tab inside', X, Y, insert(H, 6, '\t')],
      ['a percent-encoded letter', X, Y, 'erp-te%73t.example.com'],
      ['percent-encoded dots', X, Y, H.replaceAll('.', '%2E')],
      ['a percent-encoded soft hyphen', X, Y, insert(H, 6, '%C2%AD')],
      ['a percent-encoded U+FEFF', X, Y, insert(H, 6, '%EF%BB%BF')],
      ['full-width letters', X, Y, `${fullWidth('erp')}-test.example.com`],
      ['ideographic full stops U+3002', X, Y, H.replaceAll('.', '。')],
      ['full-width full stops U+FF0E', X, Y, H.replaceAll('.', '．')],
      ['half-width ideographic full stops U+FF61', X, Y, H.replaceAll('.', '｡')],
      ...IGNORED.map((cp): [string, string, string, string] => [`the ignored code point U+${cp.toString(16).toUpperCase().padStart(4, '0')}`, X, Y, insert(H, 6, String.fromCodePoint(cp))]),
      ['a start with a trailing dot, written without it', XD, Y, H],
      ['a start with a trailing dot, written with it', XD, Y, `${H}.`],
      ['a start with a port, as written', XP, YP, H],
      ['a start with a port, upper case', XP, YP, H.toUpperCase()],
      ['a start with a port, an ignored code point', XP, YP, insert(H, 6, '­')],
      ['an IDN start in Unicode', XN, Y, 'bücher.example'],
      ['an IDN start in Unicode, NFD', XN, Y, 'bücher.example'.normalize('NFD')],
      ['an IDN start in Unicode, upper case', XN, Y, 'BÜCHER.example'],
      ['an IDN start in punycode, upper case', XN, Y, 'XN--BCHER-KVA.EXAMPLE'],
      ['an IDN start, percent-encoded UTF-8', XN, Y, `b${pct('ü')}cher.example`],
      ['an IDN start, an ignored code point', XN, Y, 'bü​cher.example'],
      ['an IPv4 start as written', XI, YI, '10.0.0.5'],
      ['an IPv4 start in hex parts', XI, YI, '0xa.0x0.0x0.0x5'],
      ['an IPv4 start as one hex number', XI, YI, '0XA000005'],
      ['an IPv4 start in octal parts', XI, YI, '012.00.00.05'],
      ['an IPv4 start as one decimal number', XI, YI, '167772165'],
      ['an IPv4 start in three parts', XI, YI, '10.0.5'],
      ['an IPv4 start in two parts', XI, YI, '10.5'],
      ['an IPv4 start with a trailing dot', XI, YI, '10.0.0.5.'],
      ['an IPv4 start in full-width digits', XI, YI, fullWidth('10.0.0.5')],
      ['an IPv4 start with ideographic full stops', XI, YI, '10。0。0。5'],
      ['an IPv4 start with a percent-encoded digit', XI, YI, '%310.0.0.5'],
      ['an IPv4 start with a soft hyphen between digits', XI, YI, '10.0­.0.5'],
      ['an IPv4 start with U+FEFF between digits', XI, YI, '10.0﻿.0.5'],
      ['an IPv4 start with U+200B between digits', XI, YI, '1​0.0.0.5'],
      ['an IPv4 start, IPv4-mapped, dotted', XI, YI, '[::ffff:10.0.0.5]'],
      ['an IPv4 start, IPv4-mapped, hex', XI, YI, '[::ffff:a00:5]'],
      ['an IPv4 start, IPv4-mapped, upper-case hex', XI, YI, '[::FFFF:A00:5]'],
      ['an IPv6 start as written', X6, YI, '[::1]'],
      ['an IPv6 start written out', X6, YI, '[0:0:0:0:0:0:0:1]'],
      ['an IPv6 start with leading zeros', X6, YI, '[0000:0000:0000:0000:0000:0000:0000:0001]'],
      ['an IPv6 start with an IPv4 tail', X6, YI, '[::0.0.0.1]'],
    ];
    const mixedCase = (protocol: string) => [...protocol].map((c, i) => (i % 2 ? c : c.toUpperCase())).join('');
    const WRAPPERS: Array<[string, (protocol: string, withPort: string, host: string) => string]> = [
      ['//', (_p, s) => `//${s}/admin`],
      ['/\\', (_p, s) => `/\\${s}/admin`],
      ['\\\\', (_p, s) => `\\\\${s}\\admin`],
      ['scheme:\\\\', (p, s) => `${p}\\\\${s}/admin`],
      ['scheme://', (p, s) => `${p}//${s}/admin`],
      ['HtTpS://', (p, s) => `${mixedCase(p)}//${s}/admin`],
      ['userinfo', (p, s) => `${p}//user:pass@${s}/admin`],
      ['another port', (p, _s, h) => `${p}//${h}:4444/admin`],
    ];
    const POSITIONS: Array<[string, (a: string, x: string) => unknown, (d: any) => string]> = [
      ['goto', (a, x) => ({ name: 'n', version: 1, startUrl: `${a}/login`, steps: [{ intent: 'Open', goto: `${a}/orders` }, { intent: 'Go', goto: x }] }), (d) => d.steps[1].goto],
      ['paginate.each goto', (a, x) => ({ name: 'n', version: 1, startUrl: `${a}/login`, steps: [{ intent: 'Pages', paginate: { next: { role: 'link', name: 'Next' }, until: 'absent', max: 3, each: [{ intent: 'Go', goto: x }] } }] }), (d) => d.steps[0].paginate.each[0].goto],
      ['expect.url', (a, x) => ({ name: 'n', version: 1, startUrl: `${a}/login`, steps: [{ intent: 'Open', goto: `${a}/orders`, expect: { url: x } }] }), (d) => d.steps[0].expect.url],
      ['waitFor.urlContains', (a, x) => ({ name: 'n', version: 1, startUrl: `${a}/login`, steps: [{ intent: 'Wait', waitFor: { response: { urlContains: x } } }] }), (d) => d.steps[0].waitFor.response.urlContains],
    ];
    /** The copy moved from a to b: every marked origin becomes b's origin, every marked host field b's host. */
    const moved = (raw: unknown, a: URL, b: URL): unknown => {
      const back = (f: any): unknown => {
        switch (f[0]) {
          case 's': return f.slice(1).join(b.origin);
          case 'h': return b.host;
          case 'n': case 'b': return f[1];
          case 'z': return null;
          case 'a': return f.slice(1).map(back);
          default: return Object.fromEntries(f.slice(1).map(([k, v]: [string, unknown]) => [k, back(v)]));
        }
      };
      return back(portableForm(raw, a.origin, a.host));
    };
    const bare = (h: string) => (h.endsWith('.') ? h.slice(0, -1) : h);
    const namesOf = (a: URL) => (/^\d+\.\d+\.\d+\.\d+$/.test(a.hostname) ? [a.hostname, new URL(`http://[::ffff:${a.hostname}]/`).hostname] : [bare(a.hostname)]);

    const everyCaseBinds = (from: string, to: string, spelling: string) => {
      const a = new URL(from);
      const b = new URL(to);
      const names = namesOf(a);
      let checked = 0;
      let movedAway = 0;
      for (const [wrapper, wrap] of WRAPPERS) {
        const x = wrap(a.protocol, spelling + (a.port ? `:${a.port}` : ''), spelling);
        for (const [position, make, read] of POSITIONS) {
          const where = `${wrapper} ${position} ${JSON.stringify(x)}`;
          const d = make(from, x);
          const m = moved(d, a, b);
          if (read(m) !== x) {
            // The start origin as written: marked, so it moves with the document. Only the plain scheme:// wrapper.
            expect(wrapper, where).toBe('scheme://');
            movedAway += 1;
            continue;
          }
          // The moved copy still names host A here: the table holds only real spellings of the start host.
          expect(names, where).toContain(bare(new URL(read(m), `${to}/login`).hostname));
          const hash = portableHash(d);
          expect(hash, where).toBe(sha256(`pw-steps/3 portable\n${canonicalize(['u', a.origin, portableForm(d)])}`));
          expect(portableHash(m), where).not.toBe(hash);
          checked += 1;
        }
      }
      expect(movedAway).toBeLessThanOrEqual(POSITIONS.length);
      expect(checked + movedAway).toBe(WRAPPERS.length * POSITIONS.length);
    };
    it.each(ROWS)('%s', (_name, from, to, spelling) => everyCaseBinds(from, to, spelling));
    const hexName = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    it.each(IGNORED_BY_NEWER_DATA.map((cp): [string, number] => [hexName(cp), cp]))('%s binds where the host parser ignores it, and the parser refuses the host where it does not', (_name, cp) => {
      const spelling = insert(H, 6, String.fromCodePoint(cp));
      if (ignoredHere(cp)) everyCaseBinds(X, Y, spelling);
      else expect(() => new URL(`https://${spelling}/`)).toThrow();
    });

    it('refuses a start URL whose host holds a token stop (a quote), as its startUrl and as its first goto', () => {
      const REFUSED =
        'Write its start URL plainly, as https://host/…: no space or control character at either end, no tab or line break ' +
        'anywhere, no backslash before its query, no invisible character (such as a soft hyphen or a zero-width space) ' +
        'before its path, and a host of ASCII letters, digits, dots and hyphens or a bracketed IPv6 address. Write a name ' +
        'with other letters in its xn-- form.';
      for (const start of ["http://o'brien.example", 'http://o"brien.example', 'http://o`brien.example']) {
        expect(new URL(start).hostname, start).toContain(start.charAt(8));
        const own = { name: 'orders', version: 1, startUrl: `${start}/login`, steps: [{ intent: 'Open', goto: `${start}/orders` }] };
        const first = { name: 'orders', version: 1, steps: [{ intent: 'Open', goto: `${start}/orders` }] };
        expect(() => portableHash(own), start).toThrow(new Error(REFUSED));
        expect(() => portableHash(first), start).toThrow(new Error(REFUSED));
      }
    });

    it('splits a literal only where no host the parser accepts goes on', () => {
      // JavaScript white space but U+FEFF, DEL and the quotes: a host with one inside is refused, or keeps it.
      const stops = [0x7f, 0x22, 0x27, 0x60];
      for (let c = 0x21; c <= 0xffff; c++) if (c !== 0xfeff && /\s/.test(String.fromCharCode(c))) stops.push(c);
      for (const c of stops) {
        const ch = String.fromCharCode(c);
        let hostname: string | undefined;
        try {
          hostname = new URL(`http://a${ch}b.example/`).hostname;
        } catch {
          hostname = undefined;
        }
        expect(hostname === undefined || hostname.includes(ch), c.toString(16)).toBe(true);
      }
      // U+FEFF is white space to JavaScript, but the host parser ignores it: it does not split.
      expect(new URL('http://a﻿b.example/').hostname).toBe('ab.example');
      expect(IGNORED.every(ignoredHere)).toBe(true);
    });

    it('the fast path for plain ASCII candidates gives the parser\'s answer', () => {
      let seed = 11;
      const r = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const ALPHABET = 'abceprtxEPTX0123456789.-_,;=!$&()*+~[]%';
      const STARTS = ['erp-test.example.com', 'erp-test.example.com.', 'xn--bcher-kva.example', '10.0.0.5', '127.0.0.1', '[::1]', '[2001:db8::1]', 'a.b'];
      const near = (s: string) => [s, s.toUpperCase(), `${s}.`, `${s}..`, `.${s}`, '10.5', '167772165', '0xa.0.0.5', '0XA.0.0.5.', '0x', '1.', 'a.0x1', 'a.09', '[::ffff:a00:5]', 'XN--BCHER-KVA.EXAMPLE'];
      let compared = 0;
      for (const start of STARTS) {
        const candidates = [...near(start)];
        for (let i = 0; i < 1500; i++) {
          let s = '';
          const n = 1 + Math.floor(r() * 12);
          for (let j = 0; j < n; j++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
          candidates.push(s, r() < 0.5 ? s + start.slice(Math.floor(r() * start.length)) : start.slice(0, Math.floor(r() * start.length)) + s);
          // Numeric forms: parts in each radix, in and out of range, sometimes a trailing dot.
          const PARTS = ['0', '00', '010', '012', '08', '0x', '0X', '0xA', '0xa0', '0x1g', '5', '10', '127', '255', '256', '65535', '65536', '167772165', '4294967295', '4294967296', '99999999999999999999', '', 'a'];
          const k = 1 + Math.floor(r() * 5);
          candidates.push(Array.from({ length: k }, () => PARTS[Math.floor(r() * PARTS.length)]).join('.') + (r() < 0.2 ? '.' : ''));
        }
        for (const c of candidates) {
          expect(readsAsHost(c, start), `${start} ${JSON.stringify(c)}`).toBe(readsAsHost(c, start, true));
          compared += 1;
        }
      }
      expect(compared).toBeGreaterThan(20_000);
    });
  });

  describe('golden vectors: the portableHash format is final once released', () => {
    // If one of these changes, every stored approval whose rebind relies on portableHash stops matching. Change them only
    // together with a new statement domain.
    const page = (origin: string, extra: Record<string, unknown>[] = []) => ({
      name: 'orders-export', version: 2, startUrl: `${origin}/login`,
      steps: [{ intent: 'Open orders', goto: `${origin}/orders?status=open` }, ...extra],
    });
    it.each<[string, unknown, string]>([
      ['https, portable', page('https://erp-test.example.com'), '4fd740e3ccd4cf91cb880772a1c8f3a7994146825d164e818bf5bc798b07279e'],
      ['http, portable', page('http://erp-test.example.com'), 'c3315fd390aabdbd8c286e85668a7d82067175c6bbe2b19b13f09474abaafb93'],
      ['a port, portable (the same steps as on https without one)', page('https://erp-test.example.com:8443'), '4fd740e3ccd4cf91cb880772a1c8f3a7994146825d164e818bf5bc798b07279e'],
      ['an IP start, portable (the same steps as on http with a name)', page('http://10.0.0.5:8080'), 'c3315fd390aabdbd8c286e85668a7d82067175c6bbe2b19b13f09474abaafb93'],
      ['a host field, portable', page('https://erp-test.example.com', [{ intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/save', host: 'erp-test.example.com' } }]), '7aaef7f4a03871fe6db91d18387e614f737786b2154affb2e13b7010971bc121'],
      ['the origin inside a sentence, portable', page('https://erp-test.example.com', [{ intent: 'Open https://erp-test.example.com/a now', goto: 'https://erp-test.example.com/a' }]), 'f0e721ed52bcab7b363e4f328d9864ab10e327d7cb1a4bc9421bf587bc924ed6'],
      ['protocol-relative, bound', page('https://erp-test.example.com', [{ intent: 'Admin', goto: '//erp-test.example.com/admin' }]), '6a75964e2ed7c5240c9f132a748111de928594c40a679e91763b5ac0aa544a34'],
      ['percent-encoded host, bound', page('https://erp-test.example.com', [{ intent: 'Admin', goto: 'https://erp-te%73t.example.com/admin' }]), 'c64d22ecadb8f0c4bc45a095ded8827c19f6a8c53bbcb542ba48f225b8306f9c'],
      ['decimal IP, bound', page('http://10.0.0.5:8080', [{ intent: 'Admin', goto: 'http://167772165:8080/admin' }]), '62724d48b12c8ac8c55dc34814605833be932a0b015ce21aa9aa3d339472eccb'],
      ['a port and a host field with the port, portable', page('https://erp-test.example.com:8443', [{ intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/orders/save', host: 'erp-test.example.com:8443' } }]), '6c644db61fa605b4571e8e316d294cc9ef767664286e2a309fabf722f123a37d'],
      ['a port, bound', page('https://erp-test.example.com:8443', [{ intent: 'Admin', goto: '//erp-test.example.com:8443/admin' }]), 'cffb0ba43226b70f049d05ea3989f6a35598c75141dc7d83919e997563dde2d9'],
      ['an IPv6 start and a host field, portable', page('http://[::1]:8080', [{ intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/orders/save', host: '[::1]:8080' } }]), 'af5750b9fda5fd15b6fa1c076b2311a7bba6f8c52267c51add863b9d1797acc5'],
      ['an IPv6 start, bound', page('http://[::1]:8080', [{ intent: 'Admin', goto: '//[0:0:0:0:0:0:0:1]:8080/admin' }]), '8e5f36904f2a070b5d6d420d61668b9d82d5226a106886508d028a796d131dc3'],
      ['backslashes, bound', page('https://erp-test.example.com', [{ intent: 'Admin', goto: '\\\\erp-test.example.com\\admin' }]), 'f84ed8e49759e63c441e5a03bcc2190a401a27792be35e6895919f28d8962acc'],
      ['an ignored code point, bound', page('https://erp-test.example.com', [{ intent: 'Admin', goto: '//erp-te­st.example.com/admin' }]), 'e2e4448467d68ea25b7d46da4c2e8a4b73e2387bb3612665b8e98d9f84ac2f3d'],
      ['an IDN start written in Unicode, bound', page('https://xn--bcher-kva.example', [{ intent: 'Admin', goto: '//bücher.example/admin' }]), '7ddbf768e19fc86d20c0552a00f0cc89711c24379fd4a4575df23d6c2d5a12da'],
      ['an IPv4-mapped address, bound', page('http://10.0.0.5:8080', [{ intent: 'Admin', goto: 'http://[::ffff:a00:5]:8080/admin' }]), 'f7188d97a64de9065b563714b5cec0618d51ff18297a7ef8c55be0ff937e986e'],
      ['an IP start and an amount, portable', page('http://10.0.0.5:8080', [{ intent: 'Set the amount', fill: { field: { label: 'Amount' }, value: '10.5' } }]), 'b226fae978f306f5e2fe2d6430cb78032c33fc12a65b7014e09fa53bcd2061fa'],
      ['a desktop step set', { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Open the order', click: { uia: { path: [{ controlType: 'DataItem', automationId: 'row1' }] } } }] }, 'a0efa5691805f6d199e2efaa3b58bf035a0dcd557c7e786b833216859eb1e3b5'],
    ])('%s', (_name, d, expected) => {
      expect(portableHash(d)).toBe(expected);
    });
  });

  it('relocates only URLs on the start origin as written, never a look-alike', () => {
    const at = (origin: string, goto: (o: string) => string) => {
      const d = structuredClone(doc(origin));
      d.steps[2].goto = goto(origin);
      return portableHash(d);
    };
    for (const lookAlike of [(o: string) => `${o}.evil.example/x`, (o: string) => `${o}@evil.example/x`, (o: string) => `${o}:8443/x`, (o: string) => `${o}x`]) {
      expect(at('https://erp-test.example.com', lookAlike), lookAlike('O')).not.toBe(at('https://erp.example.com', lookAlike));
    }
    for (const onOrigin of [(o: string) => o, (o: string) => `${o}/x`, (o: string) => `${o}?q=1`, (o: string) => `${o}#top`]) {
      expect(at('https://erp-test.example.com', onOrigin), onOrigin('O')).toBe(at('https://erp.example.com', onOrigin));
    }
  });
  it('tells a host field naming the start host from one naming the start origin', () => {
    const withHost = (value: (o: string) => string) => {
      const d: any = structuredClone(doc());
      d.steps[1].submit.host = value('https://erp-test.example.com');
      return portableHash(d);
    };
    expect(withHost((o) => new URL(o).host)).not.toBe(withHost((o) => o));
  });
  it('cannot be matched by writing a stand-in for the origin', () => {
    const onOrigin = structuredClone(doc());
    onOrigin.steps[0].intent = 'https://erp-test.example.com/x';
    for (const marker of ['', 'o', 's', 'O', '{origin}', '{{origin}}', '$origin', '\u0000', '\u0001o', 'origin:', '["s"', '","']) {
      const literal = structuredClone(doc());
      literal.steps[0].intent = `${marker}/x`;
      expect(portableHash(literal), marker).not.toBe(portableHash(onOrigin));
    }
    const relative = structuredClone(doc());
    relative.steps[0].goto = '/orders?status=open';
    expect(portableHash(relative)).not.toBe(base);
  });
  it('is stable for a desktop step set, which has no origin', () => {
    expect(portableHash(desktopDoc)).toBe(portableHash(structuredClone(desktopDoc)));
    expect(portableHash({ ...desktopDoc, app: { exe: 'Other.exe' } })).not.toBe(portableHash(desktopDoc));
  });
  it('throws for a document that has no start of its own', () => {
    expect(() => portableHash({ name: 'x', version: 1, steps: [{ intent: 'Open', click: { role: 'link', name: 'X' } }] })).toThrow();
  });

  describe('properties, on random documents', () => {
    /** mulberry32: a small seeded generator, so a failure repeats. */
    const rng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ORIGIN = '\u03a9'; // Ω stands for the start origin until a document is placed on one
    const PIECES = ['a', 'b', 'Z', '0', '/', '?', '#', ' ', '.', ':', '@', '-', '%', '"', 's', 'o', 'h', '[', '|'];
    const text = (r: () => number, allowOrigin: boolean): string => {
      let s = '';
      const n = 1 + Math.floor(r() * 12);
      for (let i = 0; i < n; i++) {
        if (allowOrigin && r() < 0.15) {
          // The origin, then a character where it must end (or the end of the text).
          s += ORIGIN + (i === n - 1 ? '' : ['/', '?', '#', ' ', '|'][Math.floor(r() * 5)]);
        } else {
          s += PIECES[Math.floor(r() * PIECES.length)];
        }
      }
      return s.trim() || 'x';
    };
    const document = (r: () => number) => ({
      name: `bot-${text(r, false)}`,
      version: 1 + Math.floor(r() * 5),
      startUrl: `${ORIGIN}/start`,
      steps: Array.from({ length: 1 + Math.floor(r() * 4) }, () =>
        r() < 0.5
          ? { intent: text(r, true), goto: `${ORIGIN}/${text(r, false).replace(/[\s#?]/g, '')}` }
          : { intent: text(r, true), fill: { field: { label: text(r, true) }, value: text(r, true) } }),
    });
    const place = (d: unknown, origin: string) => JSON.parse(JSON.stringify(d).replaceAll(ORIGIN, origin));
    const O1 = 'https://erp-test.example.com';
    const O2 = 'https://erp.example.com:8443';

    it('the same document moved between two origins always matches', () => {
      const r = rng(1);
      for (let i = 0; i < 300; i++) {
        const d = document(r);
        expect(portableHash(place(d, O2)), JSON.stringify(d)).toBe(portableHash(place(d, O1)));
      }
    });
    it('different documents on one origin never collide', () => {
      const r = rng(2);
      const seen = new Map<string, string>();
      for (let i = 0; i < 1000; i++) {
        const d = place(document(r), O1);
        const canon = canonicalize(d);
        const h = portableHash(d);
        if (seen.has(h)) expect(seen.get(h)).toBe(canon);
        seen.set(h, canon);
      }
      expect(seen.size).toBeGreaterThan(900);
    });
    it('the encoding is injective: the value comes back from its form', () => {
      const decode = (form: any, origin: string | undefined, host: string | undefined): unknown => {
        switch (form[0]) {
          case 's': return form.slice(1).join(origin ?? '');
          case 'h': return host;
          case 'n': case 'b': return form[1];
          case 'z': return null;
          case 'a': return form.slice(1).map((f: unknown) => decode(f, origin, host));
          case 'o': return Object.fromEntries(form.slice(1).map(([k, f]: [string, unknown]) => [k, decode(f, origin, host)]));
          default: throw new Error(`unknown tag ${form[0]}`);
        }
      };
      const r = rng(3);
      const value = (depth: number): unknown => {
        const k = r();
        if (depth > 3 || k < 0.4) return place(text(r, true), O1);
        if (k < 0.5) return Math.floor(r() * 100) - 50;
        if (k < 0.55) return r() < 0.5;
        if (k < 0.6) return null;
        if (k < 0.8) return Array.from({ length: Math.floor(r() * 4) }, () => value(depth + 1));
        const keys = ['host', 'a', 's', 'o', ORIGIN, 'url'];
        return Object.fromEntries(Array.from({ length: Math.floor(r() * 4) }, () => [keys[Math.floor(r() * keys.length)], r() < 0.2 ? 'erp-test.example.com' : value(depth + 1)]));
      };
      for (let i = 0; i < 1000; i++) {
        const v = value(0);
        expect(decode(portableForm(v, O1, 'erp-test.example.com'), O1, 'erp-test.example.com')).toEqual(v);
      }
    });
  });
});

describe('verifySignedSteps', () => {
  const env = signStatement(statement(), A.privateKey);
  it('accepts the signed document on the bound instance with the bound Site Login', () => {
    expect(steps(doc(), env)).toEqual({ ok: true, statement: statement(), fingerprint: A.fp, unusableKeys: 0 });
    const { steps: list, ...rest } = doc();
    expect(steps({ steps: list, ...rest }, env).ok).toBe(true);
  });
  it('refuses any other document, even with the same name and version', () => {
    const changed = structuredClone(doc());
    changed.steps[0].intent = 'Open orders!';
    expect(stepsReason(changed, env)).toBe('steps_mismatch');
    expect(stepsReason(doc('https://erp.example.com'), env)).toBe('steps_mismatch');
    expect(stepsReason(doc('http://erp-test.example.com'), env)).toBe('steps_mismatch');
    expect(stepsReason(desktopDoc, env)).toBe('steps_mismatch');
    expect(stepsReason('not a document', env)).toBe('steps_mismatch');
  });
  it('refuses another Site Login or another instance: bind_mismatch', () => {
    expect(stepsReason(doc(), env, { siteLogin: 'cred-8' })).toBe('bind_mismatch');
    expect(stepsReason(doc(), env, { siteLogin: '' })).toBe('bind_mismatch');
    expect(stepsReason(doc(), env, { instance: 'inst-prod' })).toBe('bind_mismatch');
    expect(stepsReason(doc(), env, { instance: '' })).toBe('bind_mismatch');
    const unbound = signStatement(statement({ siteLogin: '', instance: '' }), A.privateKey);
    expect(stepsReason(doc(), unbound, { siteLogin: '', instance: '' })).toBe('ok');
    expect(stepsReason(doc(), unbound, { siteLogin: 'cred-7', instance: '' })).toBe('bind_mismatch');
  });
  it('checks the signature and trust before the document', () => {
    expect(stepsReason(doc(), env, { keys: [B.publicKey], trusted: [B.fp] })).toBe('signature_invalid');
    expect(stepsReason(doc(), env, { trusted: [B.fp] })).toBe('key_untrusted');
  });
  it('refuses a validly signed statement whose fields disagree with the document it names by hash', () => {
    const s = statement();
    for (const lie of [{ name: 'other' }, { version: 2 }, { bind: { ...s.bind, start: 'erp.example.com' } }, { portableHash: 'f'.repeat(64) }, { hash: 'e'.repeat(64) }]) {
      const forged = envelopeOver(json({ ...s, ...lie }));
      expect(reason(forged)).toBe('ok');
      expect(stepsReason(doc(), forged), JSON.stringify(lie)).toBe('steps_mismatch');
    }
  });
  it('refuses the http document for steps approved on https: the hash alone tells them apart', () => {
    const https = doc('https://erp.example.com');
    const http = doc('http://erp.example.com');
    const s = statement({}, https);
    // Everything but the hash taken from the http document, validly signed.
    const forged = envelopeOver(json({ ...s, portableHash: portableHash(http) }));
    expect(stepsReason(http, forged)).toBe('steps_mismatch');
    expect(stepsReason(http, signStatement(s, A.privateKey))).toBe('steps_mismatch');
  });
});
