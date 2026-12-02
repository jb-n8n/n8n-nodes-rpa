import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalize, MAC_DOMAIN, scriptHash, signScript, verifyScript } from '../src/sign.js';
import {
  ed25519Sign, ed25519Verify, ENVELOPE_PREFIX, keyFingerprintOf, MAX_CANDIDATE_KEYS, MAX_ENVELOPE_LENGTH, MAX_STATEMENT_BYTES, portableHash,
  signStatement, STATEMENT_DOMAIN, statementFor, verifySignedSteps, verifyStatement, type StepsStatement,
} from '../src/sign3.js';

// ---------------------------------------------------------------------------------------------------------------------
// Keys and helpers

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateFromSeed = (seedHex: string) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
const spkiOfRaw = (rawHex: string) => Buffer.concat([SPKI_PREFIX, Buffer.from(rawHex, 'hex')]);

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey, pem: publicKey.export({ format: 'pem', type: 'spki' }) as string };
};
const A = pair();
const B = pair();
const C = pair();

const NOW = new Date('2026-12-02T12:00:00Z');
const AT = Math.floor(NOW.getTime() / 1000) - 60;
const EXP = AT + 30 * 86_400;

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

const fields = (over: Partial<Parameters<typeof statementFor>[1]> = {}) => ({
  kid: 'key-a', siteLogin: 'cred-7', by: 'approver@example.com', at: AT, exp: EXP, ai: { repair: true, pictures: false }, ...over,
});
const statement = (over: Partial<Parameters<typeof statementFor>[1]> = {}, raw: unknown = doc()) => statementFor(raw, fields(over));
const full = (): StepsStatement => statement({
  rebound: { kid: 'key-src', fp: 'a'.repeat(64), by: 'source@example.com', at: AT - 600, start: 'erp-test.example.com', siteLogin: 'cred-src' },
  restoredFrom: 2,
  migratedFrom: 'pw-steps/2',
});

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
/** An envelope over arbitrary statement bytes, signed exactly as the scheme says: Ed25519 over `pw-steps/3\n` + bytes. */
const envelopeOver = (bytes: Buffer | string, key: KeyObject = A.privateKey, kid = 'key-a', domain = 'pw-steps/3\n') =>
  `pw3.${kid}.${b64u(bytes)}.${b64u(sign(null, Buffer.concat([Buffer.from(domain), Buffer.from(bytes)]), key))}`;
const json = (s: unknown) => canonicalize(s);

const ok = (env: unknown, keys: unknown[] = [A.publicKey], now = NOW) => verifyStatement(env as string, keys as never, { now });
const reason = (env: unknown, keys: unknown[] = [A.publicKey], now = NOW) => {
  const r = ok(env, keys, now);
  return r.ok ? 'ok' : r.reason;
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
    const [seed, pub, msg, sig] = VECTORS[0];
    const L = (1n << 252n) + 27742317777372353535851937790883648493n;
    const s = Buffer.from(sig, 'hex');
    let S = 0n;
    for (let i = 31; i >= 0; i--) S = (S << 8n) | BigInt(s[32 + i]);
    let t = S + L;
    for (let i = 0; i < 32; i++, t >>= 8n) s[32 + i] = Number(t & 0xffn);
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.from(msg, 'hex'), s)).toBe(false);
    expect(ed25519Verify(spkiOfRaw(pub), Buffer.from(msg, 'hex'), Buffer.from(sig, 'hex').subarray(0, 63))).toBe(false);
    expect(ed25519Sign(privateFromSeed(seed), Buffer.alloc(0)).toString('hex')).toBe(sig);
  });
});

describe('keyFingerprintOf', () => {
  it('is the lowercase hex SHA-256 of the SubjectPublicKeyInfo DER of the key', () => {
    const der = A.publicKey.export({ format: 'der', type: 'spki' });
    expect(der.length).toBe(44);
    expect(keyFingerprintOf(A.publicKey)).toBe(createHash('sha256').update(der).digest('hex'));
    // RFC 8032 TEST 1: what `openssl pkey -pubin -outform DER | openssl dgst -sha256` prints for that key.
    expect(keyFingerprintOf(spkiOfRaw('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')))
      .toBe(createHash('sha256').update(spkiOfRaw('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')).digest('hex'));
  });
  it('is the same for the PEM, DER, JWK and KeyObject forms of one key', () => {
    const fp = keyFingerprintOf(A.publicKey);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFingerprintOf(A.pem)).toBe(fp);
    expect(keyFingerprintOf(`\n  ${A.pem.replace(/\n/g, '\r\n')}  \n`)).toBe(fp);
    expect(keyFingerprintOf(A.publicKey.export({ format: 'der', type: 'spki' }))).toBe(fp);
    expect(keyFingerprintOf(new Uint8Array(A.publicKey.export({ format: 'der', type: 'spki' })))).toBe(fp);
    expect(keyFingerprintOf(A.publicKey.export({ format: 'jwk' }))).toBe(fp);
    expect(keyFingerprintOf(B.publicKey)).not.toBe(fp);
  });
  it('refuses private keys, other key types and malformed input', () => {
    expect(() => keyFingerprintOf(A.privateKey)).toThrow();
    expect(() => keyFingerprintOf(A.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)).toThrow();
    expect(() => keyFingerprintOf(A.privateKey.export({ format: 'der', type: 'pkcs8' }))).toThrow();
    expect(() => keyFingerprintOf(A.privateKey.export({ format: 'jwk' }))).toThrow();
    expect(() => keyFingerprintOf(`${A.pem}${A.privateKey.export({ format: 'pem', type: 'pkcs8' })}`)).toThrow();
    expect(() => keyFingerprintOf(generateKeyPairSync('x25519').publicKey)).toThrow();
    expect(() => keyFingerprintOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)).toThrow();
    expect(() => keyFingerprintOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'pem', type: 'spki' }) as string)).toThrow();
    expect(() => keyFingerprintOf(Buffer.concat([A.publicKey.export({ format: 'der', type: 'spki' }), Buffer.from([0])]))).toThrow();
    expect(() => keyFingerprintOf(A.publicKey.export({ format: 'der', type: 'spki' }).subarray(12))).toThrow();
    expect(() => keyFingerprintOf('')).toThrow();
    expect(() => keyFingerprintOf('not a key')).toThrow();
    expect(() => keyFingerprintOf('x'.repeat(1_000_000))).toThrow();
    expect(() => keyFingerprintOf({ kty: 'OKP', crv: 'Ed25519' })).toThrow();
    expect(() => keyFingerprintOf({ kty: 'OKP', crv: 'Ed25519', x: 'AAAA' })).toThrow();
    expect(() => keyFingerprintOf(null as never)).toThrow();
    expect(() => keyFingerprintOf(42 as never)).toThrow();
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
      expect(() => keyFingerprintOf(spkiOfRaw(hex)), hex).toThrow();
      expect(() => keyFingerprintOf(Buffer.concat([SPKI_PREFIX, signed])), `${hex} with the sign bit`).toThrow();
      expect(() => keyFingerprintOf({ kty: 'OKP', crv: 'Ed25519', x: b64u(Buffer.from(hex, 'hex')) }), hex).toThrow();
    }
    // y = p + 2 (the non-canonical form of y = 2) and the largest 255-bit value.
    expect(() => keyFingerprintOf(spkiOfRaw('efffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'))).toThrow();
    expect(() => keyFingerprintOf(spkiOfRaw('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'))).toThrow();
    // A y that is not on the curve (no x satisfies the equation): y = 2.
    expect(() => keyFingerprintOf(spkiOfRaw('0200000000000000000000000000000000000000000000000000000000000000'))).toThrow();
    // The RFC 8032 keys pass, with their sign bits as they are.
    expect(keyFingerprintOf(spkiOfRaw('fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025'))).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('statementFor', () => {
  it('takes name, version, hash, portableHash and the start host from the document', () => {
    const s = statement();
    expect(s).toEqual({
      d: 'pw-steps/3', kid: 'key-a', name: 'orders-export', version: 3, hash: scriptHash(doc()), portableHash: portableHash(doc()),
      bind: { start: 'erp-test.example.com', siteLogin: 'cred-7' }, by: 'approver@example.com', at: AT, exp: EXP, ai: { repair: true, pictures: false },
    });
    expect(statementFor(doc(), { ...fields(), siteLogin: undefined }).bind.siteLogin).toBe('');
  });
  it('binds a desktop step set to its app', () => {
    expect(statement({}, desktopDoc).bind.start).toBe('desktop app ErpDemo.exe');
  });
  it('takes the start from the first absolute goto when there is no startUrl', () => {
    const { startUrl: _drop, ...rest } = doc();
    expect(statement({}, rest).bind.start).toBe('erp-test.example.com');
  });
  it('refuses a document without a name, a version or a start of its own', () => {
    expect(() => statement({}, { ...doc(), name: undefined })).toThrow();
    expect(() => statement({}, { ...doc(), version: 0 })).toThrow();
    expect(() => statement({}, { name: 'x', version: 1, steps: [{ intent: 'Open', click: { role: 'link', name: 'X' } }] })).toThrow();
    expect(() => statement({}, [{ intent: 'Open', goto: 'https://a.example.com/' }])).toThrow();
    expect(() => statement({}, 'a string')).toThrow();
  });
  it('refuses invalid fields', () => {
    expect(() => statement({ kid: 'has.dot' })).toThrow();
    expect(() => statement({ kid: '' })).toThrow();
    expect(() => statement({ by: '' })).toThrow();
    expect(() => statement({ exp: AT })).toThrow();
    expect(() => statement({ at: 1.5 })).toThrow();
    expect(() => statement({ restoredFrom: 3 })).toThrow();
    expect(() => statement({ migratedFrom: 'pw-steps/1' as never })).toThrow();
    expect(() => statement({ by: 'a\nb' })).toThrow();
    expect(() => statement({ by: 'x'.repeat(100_000) })).toThrow();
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
    // Independent check of the signed bytes with node:crypto alone.
    expect(env).toBe(envelopeOver(json(s)));
    expect(ok(env)).toEqual({ ok: true, statement: s, fingerprint: keyFingerprintOf(A.publicKey) });
  });
  it('signs with a PKCS#8 PEM, DER or JWK private key, the same bytes each time', () => {
    const s = statement();
    const env = signStatement(s, A.privateKey);
    expect(signStatement(s, A.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)).toBe(env);
    expect(signStatement(s, A.privateKey.export({ format: 'der', type: 'pkcs8' }))).toBe(env);
    expect(signStatement(s, A.privateKey.export({ format: 'jwk' }))).toBe(env);
  });
  it('refuses to sign with a public key or a key that is not Ed25519, or an invalid statement', () => {
    expect(() => signStatement(statement(), A.publicKey as never)).toThrow();
    expect(() => signStatement(statement(), A.pem)).toThrow();
    expect(() => signStatement(statement(), generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)).toThrow();
    expect(() => signStatement(statement(), 'shared-hmac-secret')).toThrow();
    expect(() => signStatement({ ...statement(), extra: 1 } as never, A.privateKey)).toThrow();
    expect(() => signStatement({ ...statement(), d: 'pw-steps/2' } as never, A.privateKey)).toThrow();
    expect(() => signStatement({ ...statement(), name: 'x'.repeat(MAX_STATEMENT_BYTES) }, A.privateKey)).toThrow();
  });
  it('verifies with any key form of the signer', () => {
    const env = signStatement(statement(), A.privateKey);
    for (const k of [A.publicKey, A.pem, A.publicKey.export({ format: 'der', type: 'spki' }), A.publicKey.export({ format: 'jwk' })]) {
      expect(reason(env, [k])).toBe('ok');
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
      ['by', (x) => { x.by = 'someone@example.com'; }],
      ['at', (x) => { x.at += 1; }],
      ['exp', (x) => { x.exp += 86_400; }],
      ['ai.repair', (x) => { x.ai.repair = false; }],
      ['ai.pictures', (x) => { x.ai.pictures = true; }],
      ['rebound.kid', (x) => { x.rebound.kid = 'key-other'; }],
      ['rebound.fp', (x) => { x.rebound.fp = 'b'.repeat(64); }],
      ['rebound.by', (x) => { x.rebound.by = 'other@example.com'; }],
      ['rebound.at', (x) => { x.rebound.at -= 1; }],
      ['rebound.start', (x) => { x.rebound.start = 'erp.example.com'; }],
      ['rebound.siteLogin', (x) => { x.rebound.siteLogin = 'cred-other'; }],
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
      const plainEnv = signStatement(plain, A.privateKey);
      const plainSig = plainEnv.split('.')[3];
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
      expect(reason(bad)).not.toBe('ok');
    });
    it('refuses non-canonical base64url: the same bytes with other unused bits', () => {
      // 64 bytes take 86 characters, the last one carrying 2 bits of data and 4 unused bits.
      const last = sig[sig.length - 1];
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const i = alphabet.indexOf(last);
      const twin = alphabet[(i & 0b110000) | ((i + 1) & 0b001111)];
      const altered = `${p}.${kid}.${body}.${sig.slice(0, -1)}${twin}`;
      expect(Buffer.from(altered.split('.')[3], 'base64url')).toEqual(Buffer.from(sig, 'base64url'));
      expect(reason(altered)).toBe('envelope_malformed');
      // The statement part too, when its length leaves unused bits.
      const bytes = Buffer.from(body, 'base64url');
      if (bytes.length % 3 !== 0) {
        const lastB = body[body.length - 1];
        const j = alphabet.indexOf(lastB);
        const spare = bytes.length % 3 === 1 ? 0b001111 : 0b000011;
        const twinB = alphabet[(j & ~spare) | ((j + 1) & spare)];
        const alteredB = `${p}.${kid}.${body.slice(0, -1)}${twinB}.${sig}`;
        expect(Buffer.from(alteredB.split('.')[2], 'base64url')).toEqual(bytes);
        expect(reason(alteredB)).toBe('envelope_malformed');
      }
    });
    it('refuses a kid that differs from the signed one, or does not fit the kid format', () => {
      expect(reason(`${p}.key-b.${body}.${sig}`)).not.toBe('ok');
      expect(reason(`${p}.key a.${body}.${sig}`)).toBe('envelope_malformed');
      expect(reason(`${p}.${'k'.repeat(65)}.${body}.${sig}`)).toBe('envelope_malformed');
    });
    it('never throws, whatever it is given', () => {
      for (const bad of [undefined, null, 42, {}, [], Buffer.from(env), new String(env)]) {
        expect(reason(bad)).toBe('envelope_malformed');
      }
      expect(verifyStatement(env, null as never).ok).toBe(false);
      expect(verifyStatement(env, [A.publicKey], null as never).ok).toBe(true);
      expect(verifyStatement(env, [A.publicKey], { now: new Date(Number.NaN) })).toEqual({ ok: false, reason: 'statement_expired' });
      expect(verifyStatement(env, [null, 1, 'garbage', {}] as never).ok).toBe(false);
    });
    it('refuses very large input before decoding it', () => {
      expect(MAX_ENVELOPE_LENGTH).toBeLessThan(32_768);
      const huge = `pw3.key-a.${'A'.repeat(10_000_000)}.${sig}`;
      const t = performance.now();
      expect(reason(huge)).toBe('envelope_malformed');
      expect(performance.now() - t).toBeLessThan(50);
      // A statement just over the byte limit, validly signed, is refused too.
      const big = Buffer.from(json({ ...statement(), name: 'n'.repeat(MAX_STATEMENT_BYTES) }));
      expect(reason(envelopeOver(big))).toBe('envelope_malformed');
    });
  });

  describe('the statement inside a valid signature', () => {
    const s = statement();
    const canon = json(s);
    it('verifies when the bytes are canonical', () => {
      expect(reason(envelopeOver(canon))).toBe('ok');
    });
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
      ['an unknown field in ai', json({ ...s, ai: { ...s.ai, model: 'x' } })],
      ['an unknown field in rebound', json({ ...full(), rebound: { ...full().rebound, note: 'x' } })],
      ['a __proto__ field', canon.replace(/}$/, ',"__proto__":{"admin":true}}')],
      ['a missing field', json({ ...s, ai: undefined })],
      ['another domain', json({ ...s, d: 'pw-steps/2' })],
      ['a version of 0', json({ ...s, version: 0 })],
      ['a fractional version', json({ ...s, version: 3.5 })],
      ['a version as a string', json({ ...s, version: '3' })],
      ['an upper-case hash', json({ ...s, hash: s.hash.toUpperCase() })],
      ['a short hash', json({ ...s, hash: s.hash.slice(2) })],
      ['exp not after at', json({ ...s, exp: s.at })],
      ['restoredFrom not below version', json({ ...s, restoredFrom: 3 })],
      ['migratedFrom of another scheme', json({ ...s, migratedFrom: 'pw-steps/1' })],
      ['a boolean as a number', json({ ...s, ai: { repair: 1, pictures: false } })],
      ['a control character', json({ ...s, by: 'a\u0000b' })],
      ['a lone surrogate', json({ ...s, by: 'a\ud800b' })],
      ['an array statement', json([s])],
      ['null', 'null'],
    ])('refuses %s', (_name, bytes) => {
      expect(bytes).not.toBe(canon);
      expect(reason(envelopeOver(bytes))).toBe('statement_invalid');
    });
    it('refuses bytes that are not UTF-8', () => {
      const bytes = Buffer.concat([Buffer.from(canon.slice(0, -2)), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
      expect(reason(envelopeOver(bytes))).toBe('statement_invalid');
    });
    it('refuses a statement whose kid is not the envelope kid, even signed', () => {
      expect(reason(envelopeOver(canon, A.privateKey, 'key-b'))).toBe('statement_invalid');
    });
  });

  describe('the candidate keys decide trust, not the kid', () => {
    it('refuses a signature from a key that is not a candidate', () => {
      const env = signStatement(statement(), C.privateKey);
      expect(reason(env, [A.publicKey, B.publicKey])).toBe('signature_invalid');
      expect(reason(env, [])).toBe('signature_invalid');
    });
    it('a kid that names another key changes nothing: the fingerprint is the signer\'s', () => {
      // Signed by C under the label B's credential uses.
      const env = signStatement(statement({ kid: 'key-b' }), C.privateKey);
      expect(reason(env, [B.publicKey])).toBe('signature_invalid');
      const r = ok(env, [B.publicKey, A.publicKey, C.publicKey]);
      expect(r).toMatchObject({ ok: true, fingerprint: keyFingerprintOf(C.publicKey) });
      expect(r.ok && r.statement.kid).toBe('key-b');
    });
    it('a candidate that is not a valid key is skipped, and never throws', () => {
      const env = signStatement(statement(), A.privateKey);
      const small = spkiOfRaw('0100000000000000000000000000000000000000000000000000000000000000');
      expect(reason(env, ['garbage', small, A.privateKey, A.publicKey])).toBe('ok');
      expect(reason(env, ['garbage', small, A.privateKey])).toBe('signature_invalid');
    });
    it('bounds the number of candidate keys', () => {
      const env = signStatement(statement(), A.privateKey);
      expect(reason(env, [...Array(MAX_CANDIDATE_KEYS - 1).fill(B.publicKey), A.publicKey])).toBe('ok');
      expect(reason(env, [...Array(MAX_CANDIDATE_KEYS).fill(B.publicKey), A.publicKey])).toBe('too_many_keys');
    });
  });

  it('refuses an expired statement', () => {
    const env = signStatement(statement(), A.privateKey);
    expect(reason(env, [A.publicKey], new Date(EXP * 1000 - 1000))).toBe('ok');
    expect(reason(env, [A.publicKey], new Date(EXP * 1000))).toBe('statement_expired');
    expect(reason(env, [A.publicKey], new Date(EXP * 1000 + 1))).toBe('statement_expired');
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
  it('is equal for the same steps on two instances (start origin and absolute URLs on it, and its host fields)', () => {
    expect(portableHash(doc('https://erp-test.example.com'))).toBe(portableHash(doc('https://erp.example.com')));
    expect(portableHash(doc('http://127.0.0.1:8080'))).toBe(portableHash(doc('https://erp.example.com')));
    expect(scriptHash(doc('https://erp-test.example.com'))).not.toBe(scriptHash(doc('https://erp.example.com')));
  });
  it('is not the document hash', () => {
    expect(portableHash(doc())).toMatch(/^[0-9a-f]{64}$/);
    expect(portableHash(doc())).not.toBe(scriptHash(doc()));
    expect(portableHash(desktopDoc)).not.toBe(scriptHash(desktopDoc));
  });
  it('is the same with or without a startUrl only when the documents are the same', () => {
    const { startUrl: _drop, ...rest } = doc();
    expect(portableHash(rest)).not.toBe(portableHash(doc()));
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
  it('relocates only URLs on the start origin as written, never a look-alike', () => {
    // Each pair is the same document on a test and a production instance, plus one URL that merely begins like the
    // start origin. Relocating it would rewrite where that step goes, so the two must not match.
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
  it('cannot be matched by writing the relocated form into another document', () => {
    // Whatever stands in for the start origin, a document that writes that stand-in literally is another document.
    const onOrigin = structuredClone(doc());
    onOrigin.steps[0].intent = 'https://erp-test.example.com/x';
    for (const marker of ['', 'o', 's', 'O', '{origin}', '{{origin}}', '$origin', '\u0000', '\u0001o', 'origin:']) {
      const literal = structuredClone(doc());
      literal.steps[0].intent = `${marker}/x`;
      expect(portableHash(literal), marker).not.toBe(portableHash(onOrigin));
    }
    // A goto written relative to the start is not the same as the absolute one.
    const relative = structuredClone(doc());
    relative.steps[0].goto = '/orders?status=open';
    expect(portableHash(relative)).not.toBe(base);
    // A text equal to the start host is not a host field: only `host` values are relocated.
    const text = structuredClone(doc());
    text.steps[0].intent = 'erp-test.example.com';
    const other = structuredClone(doc('https://erp.example.com'));
    other.steps[0].intent = 'erp.example.com';
    expect(portableHash(text)).not.toBe(portableHash(other));
  });
  it('is stable for a desktop step set, which has no origin', () => {
    expect(portableHash(desktopDoc)).toBe(portableHash(structuredClone(desktopDoc)));
    expect(portableHash({ ...desktopDoc, app: { exe: 'Other.exe' } })).not.toBe(portableHash(desktopDoc));
  });
  it('throws for a document that has no start of its own', () => {
    expect(() => portableHash({ name: 'x', version: 1, steps: [{ intent: 'Open', click: { role: 'link', name: 'X' } }] })).toThrow();
  });
});

describe('verifySignedSteps', () => {
  const env = signStatement(statement(), A.privateKey);
  it('accepts the signed document', () => {
    expect(verifySignedSteps(doc(), env, [A.publicKey], { now: NOW })).toMatchObject({ ok: true, fingerprint: keyFingerprintOf(A.publicKey) });
    // Key order in the document does not matter: the hash is over canonical JSON.
    const { steps, ...rest } = doc();
    expect(verifySignedSteps({ steps, ...rest }, env, [A.publicKey], { now: NOW }).ok).toBe(true);
  });
  it('refuses any other document, even with the same name and version', () => {
    const changed = structuredClone(doc());
    changed.steps[0].intent = 'Open orders!';
    expect(verifySignedSteps(changed, env, [A.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'steps_mismatch' });
    // The same steps relocated to another origin: equal portableHash, but not what was signed here.
    expect(verifySignedSteps(doc('https://erp.example.com'), env, [A.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'steps_mismatch' });
    expect(verifySignedSteps(desktopDoc, env, [A.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'steps_mismatch' });
    expect(verifySignedSteps('not a document', env, [A.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'steps_mismatch' });
  });
  it('checks the signature before the document', () => {
    expect(verifySignedSteps(doc(), env, [B.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'signature_invalid' });
  });
  it('refuses a validly signed statement whose fields disagree with the document it names by hash', () => {
    const s = statement();
    for (const lie of [{ name: 'other' }, { version: 2 }, { bind: { ...s.bind, start: 'erp.example.com' } }, { portableHash: 'f'.repeat(64) }]) {
      const forged = envelopeOver(json({ ...s, ...lie }));
      expect(reason(forged)).toBe('ok');
      expect(verifySignedSteps(doc(), forged, [A.publicKey], { now: NOW })).toEqual({ ok: false, reason: 'steps_mismatch' });
    }
  });
});
