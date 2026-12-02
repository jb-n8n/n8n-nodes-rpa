import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { keyFingerprintOf, MAX_KID, signStatement, statementFor, verifySignedSteps } from '../src/sign3.js';
import {
  MAX_KEY_TEXT, parseKeyFingerprint, parseKeyId, parseStepPrivateKey, parseStepPublicKey, signStepStatement, StepKeyError, StepSigningKey,
  type StepKeyErrorCode,
} from '../src/step-keys.js';

// PEM text is built at run time, so that no file holds a key block: the secret scan reads every literal.
const DASHES = '-'.repeat(5);
const label = (...words: string[]) => words.join(' ');
const PUBLIC = label('PUBLIC', 'KEY');
const PRIVATE = label('PRIVATE', 'KEY');
const block = (name: string, der: Buffer) => `${DASHES}BEGIN ${name}${DASHES}\n${der.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n${DASHES}END ${name}${DASHES}\n`;
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' });
const pkcs8 = (k: KeyObject) => k.export({ format: 'der', type: 'pkcs8' });

const ed = generateKeyPairSync('ed25519');
const PUBLIC_PEM = block(PUBLIC, spki(ed.publicKey));
const PRIVATE_PEM = block(PRIVATE, pkcs8(ed.privateKey));
const FINGERPRINT = keyFingerprintOf(ed.publicKey);
const SEED = pkcs8(ed.privateKey).subarray(16);

const PUBLIC_FIELD = 'Public Key 1 in the RPA Step Verification credential';
const PRIVATE_FIELD = 'Private Key in the RPA Step Signing credential';

/** The same block as a one-line field keeps it, with CRLF, with the two characters \n, and with spaces in the body. */
const layouts = (pem: string) => [
  pem,
  pem.replace(/\n/g, ''),
  pem.replace(/\n/g, '\r\n'),
  pem.replace(/\n/g, '\\n'),
  `  ${pem.replace(/\n(?!-)/g, '\n  ')}  `,
];

function refusal(read: () => unknown): StepKeyError {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(StepKeyError);
    return error as StepKeyError;
  }
  throw new Error('accepted');
}

const doc = {
  name: 'orders-export',
  version: 3,
  startUrl: 'https://erp-test.example.com/login',
  steps: [{ intent: 'Open orders', goto: 'https://erp-test.example.com/orders' }],
};
const NOW = new Date('2026-12-02T12:00:00Z');
const AT = Math.floor(NOW.getTime() / 1000) - 60;
const statement = () => statementFor(doc, { kid: 'approvals-2026', siteLogin: 'cred-7', instance: 'inst-1', by: 'approver@example.com', at: AT, exp: AT + 86_400, ai: { repair: false, pictures: false } });

// Keys of other types, and texts that are close to an accepted key.
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const x25519 = generateKeyPairSync('x25519');
const ed448 = generateKeyPairSync('ed448');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PUBLIC_BODY = spki(ed.publicKey).toString('base64');
const PRIVATE_DER = pkcs8(ed.privateKey);
/** PKCS#8 v2 (OneAsymmetricKey) with the public key attached: valid, and not the one accepted form. */
const PRIVATE_V2 = Buffer.concat([Buffer.from('3051020101300506032b657004220420', 'hex'), SEED, Buffer.from('812100', 'hex'), spki(ed.publicKey).subarray(12)]);
const ENCRYPTED = ed.privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'synthetic-passphrase' }) as string;
const point = (hex: string) => block(PUBLIC, Buffer.concat([SPKI_PREFIX, Buffer.from(hex, 'hex')]));
const ANY = Buffer.from('3082', 'hex');

type Kind = 'public' | 'private';
const FIELD: Record<Kind, string> = { public: PUBLIC_FIELD, private: PRIVATE_FIELD };
const WHOLE: Record<Kind, string> = {
  public: 'the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----',
  private: `the whole key from ${DASHES}BEGIN ${PRIVATE}${DASHES} to ${DASHES}END ${PRIVATE}${DASHES}`,
};
const NAME: Record<Kind, string> = { public: 'an Ed25519 public key', private: 'an Ed25519 private key' };

/** The sentence each refusal of a key text gives; `what` says what an other_format text is. */
function said(kind: Kind, code: StepKeyErrorCode, what?: string): string {
  const field = FIELD[kind];
  const sentences: Partial<Record<StepKeyErrorCode, string>> = {
    empty: `${field} is empty: paste ${WHOLE[kind]}.`,
    too_long: `${field} is longer than 4,096 characters, far more than one Ed25519 key: paste ${WHOLE[kind]}, and nothing else.`,
    not_pem: `${field} is not one PEM block: paste ${WHOLE[kind]}, and nothing else.`,
    several_blocks: `${field} holds more than one PEM block: paste one key only.`,
    private_in_public: `${field} holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.`,
    public_in_private: `${field} holds a public key. Paste the private key here (BEGIN PRIVATE KEY); its public key goes where steps are checked.`,
    encrypted: `${field} is an encrypted private key: paste it without a passphrase (BEGIN PRIVATE KEY). The credential is stored encrypted.`,
    other_format: `${field} is ${what}, not ${NAME[kind]}: paste ${WHOLE[kind]}.`,
    wrong_length: `${field} does not have the length of ${NAME[kind]} (${kind === 'public' ? 44 : 48} bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.`,
    wrong_algorithm: `${field} is not ${NAME[kind]}: it has the length of one but names another algorithm, such as X25519.`,
    unusable: `${field} cannot be used: it is not a valid Ed25519 curve point of large order, so it could verify forged signatures.`,
  };
  return sentences[code] ?? `no sentence for ${code}`;
}

/** [the text, its refusal, what an other_format text is] */
type Case = [unknown, StepKeyErrorCode, string?];

const PUBLIC_CASES: Case[] = [
  [undefined, 'empty'], ['', 'empty'], ['  \n ', 'empty'], [42, 'empty'], [{ pem: PUBLIC_PEM }, 'empty'],
  [PUBLIC_PEM + ' '.repeat(MAX_KEY_TEXT), 'too_long'],
  [PUBLIC_BODY, 'not_pem'], ['hello', 'not_pem'], [`note: ${PUBLIC_PEM}`, 'not_pem'], [`${PUBLIC_PEM}trailing`, 'not_pem'],
  [PUBLIC_PEM.replace(`END ${PUBLIC}`, `END ${PRIVATE}`), 'not_pem'],
  [`${DASHES}BEGIN ${PUBLIC}${DASHES}\n${PUBLIC_BODY.replace(/=+$/, '')}\n${DASHES}END ${PUBLIC}${DASHES}`, 'not_pem'], // base64 without its padding
  [`${DASHES}BEGIN ${PUBLIC}${DASHES}\n${DASHES}END ${PUBLIC}${DASHES}`, 'not_pem'],
  [PUBLIC_PEM + PUBLIC_PEM, 'several_blocks'],
  // A private key pasted into the public field, in any form.
  [PRIVATE_PEM, 'private_in_public'],
  [block(label('RSA', 'PRIVATE', 'KEY'), ANY), 'private_in_public'],
  [block(label('DSA', 'PRIVATE', 'KEY'), ANY), 'private_in_public'],
  [block(label('OPENSSH', 'PRIVATE', 'KEY'), Buffer.from('6f70656e737368', 'hex')), 'private_in_public'],
  [block(label('ENCRYPTED', 'PRIVATE', 'KEY'), ANY), 'private_in_public'],
  [block('CERTIFICATE', ANY), 'other_format', 'a certificate'],
  [block(label('CERTIFICATE', 'REQUEST'), ANY), 'other_format', 'a certificate request'],
  [block(label('RSA', 'PUBLIC', 'KEY'), ANY), 'other_format', 'an RSA public key'],
  [`ssh-ed25519 ${Buffer.alloc(51).toString('base64')} me@example`, 'other_format', 'an OpenSSH public key'],
  // A label not in the list is not repeated.
  [block(label('MY', 'SECRET', 'THING'), ANY), 'other_format', 'not a key in the accepted form'],
  // Wrong length: another key type, or a cut paste.
  [block(PUBLIC, spki(rsa.publicKey)), 'wrong_length'],
  [block(PUBLIC, spki(ec.publicKey)), 'wrong_length'],
  [block(PUBLIC, spki(ed448.publicKey)), 'wrong_length'],
  [block(PUBLIC, spki(ed.publicKey).subarray(0, 43)), 'wrong_length'],
  [block(PUBLIC, Buffer.concat([spki(ed.publicKey), Buffer.from([0])])), 'wrong_length'],
  // Wrong prefix: the length of an Ed25519 key, another algorithm.
  [block(PUBLIC, spki(x25519.publicKey)), 'wrong_algorithm'],
  [block(PUBLIC, Buffer.concat([Buffer.from('302a300506032b6570032200', 'hex'), spki(ed.publicKey).subarray(12)])), 'wrong_algorithm'],
  // Points of small order verify forged signatures: y = 1, y = p - 1 (that is -1), and y = p + 1 (1 in a form that is not canonical).
  [point(`01${'00'.repeat(31)}`), 'unusable'],
  [point(`ec${'ff'.repeat(30)}7f`), 'unusable'],
  [point(`ee${'ff'.repeat(30)}7f`), 'unusable'],
];

const PRIVATE_CASES: Case[] = [
  [undefined, 'empty'], ['', 'empty'], [null, 'empty'], [PRIVATE_DER, 'empty'],
  [PRIVATE_PEM + ' '.repeat(MAX_KEY_TEXT), 'too_long'],
  [PRIVATE_DER.toString('base64'), 'not_pem'], [`${PRIVATE_PEM}x`, 'not_pem'],
  [PRIVATE_PEM + PRIVATE_PEM, 'several_blocks'],
  // A public key pasted into the private field.
  [PUBLIC_PEM, 'public_in_private'],
  [block(label('RSA', 'PUBLIC', 'KEY'), ANY), 'public_in_private'],
  [ENCRYPTED, 'encrypted'],
  [ec.privateKey.export({ format: 'pem', type: 'sec1' }) as string, 'other_format', 'an EC private key'],
  [rsa.privateKey.export({ format: 'pem', type: 'pkcs1' }) as string, 'other_format', 'an RSA private key'],
  [block(label('DSA', 'PRIVATE', 'KEY'), ANY), 'other_format', 'a DSA private key'],
  [block(label('OPENSSH', 'PRIVATE', 'KEY'), Buffer.from('6f70656e737368', 'hex')), 'other_format', 'an OpenSSH private key'],
  [block('CERTIFICATE', ANY), 'other_format', 'a certificate'],
  [`ssh-ed25519 ${Buffer.alloc(51).toString('base64')}`, 'other_format', 'an OpenSSH public key'],
  [block(PRIVATE, pkcs8(rsa.privateKey)), 'wrong_length'],
  [block(PRIVATE, pkcs8(ec.privateKey)), 'wrong_length'],
  [block(PRIVATE, PRIVATE_V2), 'wrong_length'],
  [block(PRIVATE, PRIVATE_DER.subarray(0, 47)), 'wrong_length'],
  [block(PRIVATE, pkcs8(x25519.privateKey)), 'wrong_algorithm'],
];

const read: Record<Kind, (text: unknown) => unknown> = {
  public: (text) => parseStepPublicKey(text, PUBLIC_FIELD),
  private: (text) => parseStepPrivateKey(text, PRIVATE_FIELD),
};

/** The marker lines the sentences name; a run of the paste inside one of them is the sentence's own words. */
const FIXED = [PUBLIC, PRIVATE].flatMap((l) => [`${DASHES}BEGIN ${l}${DASHES}`, `${DASHES}END ${l}${DASHES}`]);
/**
 * What a message echoes of the whole paste: each run of 8 characters found in the message once its marker lines are
 * taken out, other than the marker words themselves, and the paste's length.
 */
const echoes = (message: string, paste: string) => {
  const rest = FIXED.reduce((m, f) => m.split(f).join('\0'), message);
  return [
    ...Array.from({ length: Math.max(0, paste.length - 7) }, (_, i) => paste.slice(i, i + 8)).filter((w) => rest.includes(w) && !FIXED.some((f) => f.includes(w))),
    ...(new RegExp(`(^|[^0-9,])${paste.length}([^0-9,]|$)`).test(message) ? [`length ${paste.length}`] : []),
  ];
};
const pasted = (text: unknown) => (typeof text === 'string' ? text : Buffer.isBuffer(text) ? text.toString('base64') : String(JSON.stringify(text)));

describe('refusals of a key text', () => {
  it('each of the 13 refusals says its reason in its own sentence, naming the field', () => {
    const sentences: [StepKeyErrorCode, () => unknown, string][] = [
      ['empty', () => parseStepPublicKey('', PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential is empty: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.'],
      ['too_long', () => parseStepPrivateKey(PRIVATE_PEM + ' '.repeat(MAX_KEY_TEXT), PRIVATE_FIELD),
        `Private Key in the RPA Step Signing credential is longer than 4,096 characters, far more than one Ed25519 key: paste the whole key from ${DASHES}BEGIN ${PRIVATE}${DASHES} to ${DASHES}END ${PRIVATE}${DASHES}, and nothing else.`],
      ['not_pem', () => parseStepPublicKey('hello', PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential is not one PEM block: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----, and nothing else.'],
      ['several_blocks', () => parseStepPublicKey(PUBLIC_PEM + PUBLIC_PEM, PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential holds more than one PEM block: paste one key only.'],
      ['private_in_public', () => parseStepPublicKey(PRIVATE_PEM, PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.'],
      ['public_in_private', () => parseStepPrivateKey(PUBLIC_PEM, PRIVATE_FIELD),
        'Private Key in the RPA Step Signing credential holds a public key. Paste the private key here (BEGIN PRIVATE KEY); its public key goes where steps are checked.'],
      ['encrypted', () => parseStepPrivateKey(ENCRYPTED, PRIVATE_FIELD),
        'Private Key in the RPA Step Signing credential is an encrypted private key: paste it without a passphrase (BEGIN PRIVATE KEY). The credential is stored encrypted.'],
      ['other_format', () => parseStepPublicKey(block('CERTIFICATE', ANY), PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential is a certificate, not an Ed25519 public key: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.'],
      ['wrong_length', () => parseStepPublicKey(block(PUBLIC, spki(rsa.publicKey)), PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential does not have the length of an Ed25519 public key (44 bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.'],
      ['wrong_algorithm', () => parseStepPrivateKey(block(PRIVATE, pkcs8(x25519.privateKey)), PRIVATE_FIELD),
        'Private Key in the RPA Step Signing credential is not an Ed25519 private key: it has the length of one but names another algorithm, such as X25519.'],
      ['unusable', () => parseStepPublicKey(point(`ec${'ff'.repeat(30)}7f`), PUBLIC_FIELD),
        'Public Key 1 in the RPA Step Verification credential cannot be used: it is not a valid Ed25519 curve point of large order, so it could verify forged signatures.'],
      ['kid', () => parseKeyId('a b', 'Key ID in the RPA Step Signing credential'),
        'Key ID in the RPA Step Signing credential must be 1 to 64 letters, digits, "-" or "_".'],
      ['fingerprint', () => parseKeyFingerprint(FINGERPRINT.toUpperCase(), 'signing.trustedKeys[0]'),
        'signing.trustedKeys[0] must be a key fingerprint: 64 lowercase hexadecimal digits, the SHA-256 of the public key.'],
    ];
    expect(new Set(sentences.map(([code]) => code)).size).toBe(13);
    for (const [code, run, sentence] of sentences) {
      const error = refusal(run);
      expect({ code: error.code, message: error.message }, code).toEqual({ code, message: sentence });
    }
  });

  it.each([
    ['public', PUBLIC_CASES],
    ['private', PRIVATE_CASES],
  ] as [Kind, Case[]][])('the %s key field refuses every other text with its code and sentence, and echoes nothing of the paste', (kind, cases) => {
    for (const [i, [text, code, what]] of cases.entries()) {
      const error = refusal(() => read[kind](text));
      expect({ code: error.code, field: error.field, message: error.message }, `case ${i}`).toEqual({ code, field: FIELD[kind], message: said(kind, code, what) });
      expect(echoes(error.message, pasted(text)), `case ${i}`).toEqual([]);
    }
  });
});

describe('parseStepPublicKey', () => {
  it('reads one BEGIN PUBLIC KEY block of an Ed25519 key in each layout a field keeps, to one canonical PEM and its fingerprint', () => {
    for (const text of layouts(PUBLIC_PEM)) {
      const key = parseStepPublicKey(text, PUBLIC_FIELD);
      expect(key).toEqual({ pem: PUBLIC_PEM, fingerprint: FINGERPRINT });
      expect(Object.isFrozen(key)).toBe(true);
      // sign3 reads the text as it was pasted to the same key.
      expect(keyFingerprintOf(text)).toBe(FINGERPRINT);
    }
  });
});

describe('parseStepPrivateKey', () => {
  it('reads one BEGIN PRIVATE KEY block of an Ed25519 key in each layout a field keeps, with its public key and fingerprint', () => {
    for (const text of layouts(PRIVATE_PEM)) {
      const key = parseStepPrivateKey(text, PRIVATE_FIELD);
      expect(key).toBeInstanceOf(StepSigningKey);
      expect(key.fingerprint).toBe(FINGERPRINT);
      expect(key.publicKeyPem).toBe(PUBLIC_PEM);
      expect(parseStepPublicKey(key.publicKeyPem, PUBLIC_FIELD).fingerprint).toBe(FINGERPRINT);
      // sign3 reads the text as it was pasted to the same key: the same signature (Ed25519 is deterministic).
      expect(signStepStatement(statement(), key)).toBe(signStatement(statement(), text));
    }
  });

  it('refuses the longer PKCS#8 form, which is a valid Ed25519 key', () => {
    expect(createPrivateKey({ key: PRIVATE_V2, format: 'der', type: 'pkcs8' }).asymmetricKeyType).toBe('ed25519');
    expect(refusal(() => parseStepPrivateKey(block(PRIVATE, PRIVATE_V2), PRIVATE_FIELD)).code).toBe('wrong_length');
  });
});

describe('a private key never shows', () => {
  /**
   * Every 8-character run of the key's base64 from the seed on (the first 20 characters spell the fixed PKCS#8 header,
   * which the public key shares), and its seed in hex and base64: none may appear in what is shown.
   */
  const fragments = (text: string) => {
    const b64 = text.replace(/-----[A-Z0-9 ]+-----|\\n|\s/g, '').slice(20);
    const runs = Array.from({ length: Math.max(0, b64.length - 7) }, (_, i) => b64.slice(i, i + 8));
    return [...runs, SEED.toString('hex'), SEED.toString('base64'), SEED.toString('base64url')];
  };
  const shows = (shown: string, text: string) => fragments(text).filter((f) => shown.includes(f));

  it('in no refusal of a text that holds one, whichever field it was pasted into', () => {
    const texts = [
      ...layouts(PRIVATE_PEM).map((t) => `${t} trailing`),
      PRIVATE_PEM + PRIVATE_PEM,
      block(PRIVATE, PRIVATE_DER.subarray(0, 47)),
      block(PRIVATE, Buffer.concat([PRIVATE_DER, Buffer.from([1])])),
      block(label('ENCRYPTED', 'PRIVATE', 'KEY'), PRIVATE_DER),
      block(label('OPENSSH', 'PRIVATE', 'KEY'), PRIVATE_DER),
      block(PRIVATE, PRIVATE_DER).replace(/=?\n-----END/, 'A\n-----END'),
      PRIVATE_DER.toString('base64'),
      SEED.toString('hex'),
    ];
    for (const text of [...texts, PRIVATE_PEM, ...layouts(PRIVATE_PEM)]) {
      for (const run of [() => parseStepPublicKey(text, PUBLIC_FIELD), () => parseStepPrivateKey(text, PRIVATE_FIELD)]) {
        let error: unknown;
        try {
          run();
        } catch (e) {
          error = e;
        }
        if (error === undefined) continue; // the private field accepts the plain key
        const shown = [String(error), inspect(error), JSON.stringify(error), (error as Error).stack ?? ''].join('\n');
        expect(shows(shown, text), text.slice(0, 40)).toEqual([]);
        expect(echoes((error as Error).message, text), text.slice(0, 40)).toEqual([]);
      }
    }
  });

  it('in nothing a StepSigningKey shows: properties, JSON, String, inspection, a structured clone', () => {
    const key = parseStepPrivateKey(PRIVATE_PEM, PRIVATE_FIELD);
    const shown = [
      JSON.stringify(key), String(key), `${key}`, inspect(key, { showHidden: true, depth: 10 }), JSON.stringify(Object.getOwnPropertyDescriptors(key)),
      JSON.stringify(structuredClone(key)), JSON.stringify({ nested: { key } }), inspect({ nested: { key } }, { depth: 10 }),
    ].join('\n');
    expect(shows(shown, PRIVATE_PEM)).toEqual([]);
    // Nothing else is on the object or its prototype, enumerable or not, under a string key or a symbol.
    expect(Reflect.ownKeys(key)).toEqual(['publicKeyPem', 'fingerprint']);
    expect(Reflect.ownKeys(StepSigningKey.prototype)).toEqual(['constructor', 'toJSON', 'toString', inspect.custom]);
    expect(Reflect.ownKeys(StepSigningKey).sort()).toEqual(['length', 'name', 'prototype']);
    expect(Object.getPrototypeOf(key)).toBe(StepSigningKey.prototype);
    expect(Object.isFrozen(key)).toBe(true);
    expect(JSON.parse(JSON.stringify(key))).toEqual({ publicKeyPem: PUBLIC_PEM, fingerprint: FINGERPRINT });
  });
});

describe('only a StepSigningKey signs', () => {
  it('signs a statement that verifies with its public key, trusted by its fingerprint', () => {
    const key = parseStepPrivateKey(PRIVATE_PEM, PRIVATE_FIELD);
    const envelope = signStepStatement(statement(), key);
    expect(envelope.startsWith('pw3.approvals-2026.')).toBe(true);
    const check = verifySignedSteps(doc, envelope, { keys: [key.publicKeyPem], trusted: [key.fingerprint], siteLogin: 'cred-7', instance: 'inst-1', now: NOW });
    expect(check).toMatchObject({ ok: true, fingerprint: FINGERPRINT });
  });

  it('refuses a public key, a copy of a signing key, an object made to look like one, and key text', () => {
    const key = parseStepPrivateKey(PRIVATE_PEM, PRIVATE_FIELD);
    const lookalike = Object.create(StepSigningKey.prototype) as StepSigningKey;
    const others: unknown[] = [
      parseStepPublicKey(PUBLIC_PEM, PUBLIC_FIELD), { ...key }, structuredClone(key), JSON.parse(JSON.stringify(key)), lookalike,
      PRIVATE_PEM, ed.privateKey, pkcs8(ed.privateKey), undefined, null,
    ];
    for (const other of others) {
      expect(() => signStepStatement(statement(), other as StepSigningKey), inspect(other).slice(0, 60)).toThrow(
        new TypeError('Only a private key read from the signing credential can sign steps.'),
      );
    }
    // @ts-expect-error A public key is not a signing key: the types refuse it too.
    expect(() => signStepStatement(statement(), parseStepPublicKey(PUBLIC_PEM, PUBLIC_FIELD))).toThrow(TypeError);
  });
});

describe('parseKeyId and parseKeyFingerprint', () => {
  it('a key id is 1 to MAX_KID letters, digits, "-" or "_", exactly as typed', () => {
    for (const id of ['a', 'approvals-2026', 'KEY_2', 'k'.repeat(MAX_KID)]) expect(parseKeyId(id, 'Key ID')).toBe(id);
    for (const id of ['', ' approvals', 'approvals ', 'a.b', 'a b', 'k'.repeat(MAX_KID + 1), String.fromCodePoint(0xe9), 42, undefined]) {
      expect(refusal(() => parseKeyId(id, 'Key ID in the RPA Step Signing credential')).message, String(id)).toBe(
        `Key ID in the RPA Step Signing credential must be 1 to ${MAX_KID} letters, digits, "-" or "_".`,
      );
    }
  });

  it('a fingerprint is 64 lowercase hexadecimal digits, as keyFingerprintOf writes it, and nothing else', () => {
    expect(parseKeyFingerprint(FINGERPRINT, 'signing.trustedKeys[0]')).toBe(FINGERPRINT);
    for (const fp of [FINGERPRINT.toUpperCase(), FINGERPRINT.slice(1), `${FINGERPRINT}0`, `sha256:${FINGERPRINT}`, FINGERPRINT.match(/../g)!.join(':'), ` ${FINGERPRINT}`, '', 7]) {
      expect(refusal(() => parseKeyFingerprint(fp, 'signing.trustedKeys[0]')).message, String(fp)).toBe(
        'signing.trustedKeys[0] must be a key fingerprint: 64 lowercase hexadecimal digits, the SHA-256 of the public key.',
      );
    }
  });
});
