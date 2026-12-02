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
const codeOf = (read: () => unknown): StepKeyErrorCode => refusal(read).code;

const doc = {
  name: 'orders-export',
  version: 3,
  startUrl: 'https://erp-test.example.com/login',
  steps: [{ intent: 'Open orders', goto: 'https://erp-test.example.com/orders' }],
};
const NOW = new Date('2026-12-02T12:00:00Z');
const AT = Math.floor(NOW.getTime() / 1000) - 60;
const statement = () => statementFor(doc, { kid: 'approvals-2026', siteLogin: 'cred-7', instance: 'inst-1', by: 'approver@example.com', at: AT, exp: AT + 86_400, ai: { repair: false, pictures: false } });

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

  it('refuses every other text with the reason', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const x25519 = generateKeyPairSync('x25519');
    const ed448 = generateKeyPairSync('ed448');
    const body = spki(ed.publicKey).toString('base64');
    const cases: [unknown, StepKeyErrorCode][] = [
      [undefined, 'empty'], ['', 'empty'], ['  \n ', 'empty'], [42, 'empty'], [{ pem: PUBLIC_PEM }, 'empty'],
      [PUBLIC_PEM + ' '.repeat(MAX_KEY_TEXT), 'too_long'],
      [body, 'not_pem'], ['hello', 'not_pem'], [`note: ${PUBLIC_PEM}`, 'not_pem'], [`${PUBLIC_PEM}trailing`, 'not_pem'],
      [PUBLIC_PEM.replace(`END ${PUBLIC}`, `END ${PRIVATE}`), 'not_pem'],
      [`${DASHES}BEGIN ${PUBLIC}${DASHES}\n${body.replace(/=+$/, '')}\n${DASHES}END ${PUBLIC}${DASHES}`, 'not_pem'], // base64 without its padding
      [`${DASHES}BEGIN ${PUBLIC}${DASHES}\n${DASHES}END ${PUBLIC}${DASHES}`, 'not_pem'],
      [PUBLIC_PEM + PUBLIC_PEM, 'several_blocks'],
      // A private key pasted into the public field, in any form.
      [PRIVATE_PEM, 'private_in_public'],
      [block(label('RSA', 'PRIVATE', 'KEY'), Buffer.from('3082', 'hex')), 'private_in_public'],
      [block(label('OPENSSH', 'PRIVATE', 'KEY'), Buffer.from('6f70656e737368', 'hex')), 'private_in_public'],
      [block(label('ENCRYPTED', 'PRIVATE', 'KEY'), Buffer.from('3082', 'hex')), 'private_in_public'],
      [block('CERTIFICATE', Buffer.from('3082', 'hex')), 'other_format'],
      [block(label('RSA', 'PUBLIC', 'KEY'), Buffer.from('3082', 'hex')), 'other_format'],
      [`ssh-ed25519 ${Buffer.alloc(51).toString('base64')} me@example`, 'other_format'],
      // Wrong length: another key type, or a cut paste.
      [block(PUBLIC, spki(rsa.publicKey)), 'wrong_length'],
      [block(PUBLIC, spki(ec.publicKey)), 'wrong_length'],
      [block(PUBLIC, spki(ed448.publicKey)), 'wrong_length'],
      [block(PUBLIC, spki(ed.publicKey).subarray(0, 43)), 'wrong_length'],
      [block(PUBLIC, Buffer.concat([spki(ed.publicKey), Buffer.from([0])])), 'wrong_length'],
      // Wrong prefix: the length of an Ed25519 key, another algorithm.
      [block(PUBLIC, spki(x25519.publicKey)), 'wrong_algorithm'],
      [block(PUBLIC, Buffer.concat([Buffer.from('302a300506032b6570032200', 'hex'), spki(ed.publicKey).subarray(12)])), 'wrong_algorithm'],
      // A point of small order verifies forged signatures.
      [block(PUBLIC, Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(`01${'00'.repeat(31)}`, 'hex')])), 'unusable'],
    ];
    for (const [i, [text, code]] of cases.entries()) expect(codeOf(() => parseStepPublicKey(text, PUBLIC_FIELD)), `case ${i}`).toBe(code);
  });

  it('says what is wrong in plain words, naming the field', () => {
    const message = (text: unknown) => refusal(() => parseStepPublicKey(text, PUBLIC_FIELD)).message;
    expect(message('')).toBe(`${PUBLIC_FIELD} is empty: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.`);
    expect(message(PRIVATE_PEM)).toBe(
      `${PUBLIC_FIELD} holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.`,
    );
    expect(message(block(PUBLIC, spki(generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey)))).toBe(
      `${PUBLIC_FIELD} does not have the length of an Ed25519 public key (44 bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.`,
    );
    expect(message(block(PUBLIC, spki(generateKeyPairSync('x25519').publicKey)))).toBe(
      `${PUBLIC_FIELD} is not an Ed25519 public key: it has the length of one but names another algorithm, such as X25519.`,
    );
    expect(message(block('CERTIFICATE', Buffer.from('3082', 'hex')))).toBe(
      `${PUBLIC_FIELD} is a certificate, not an Ed25519 public key: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.`,
    );
    // A label not in the list is not repeated.
    expect(message(block(label('MY', 'SECRET', 'THING'), Buffer.from('3082', 'hex')))).toBe(
      `${PUBLIC_FIELD} is not a key in the accepted form, not an Ed25519 public key: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.`,
    );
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

  it('refuses every other text with the reason', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const x25519 = generateKeyPairSync('x25519');
    const der = pkcs8(ed.privateKey);
    // PKCS#8 v2 (OneAsymmetricKey) with the public key attached: valid, and not the one accepted form.
    const v2 = Buffer.concat([Buffer.from('3051020101300506032b657004220420', 'hex'), SEED, Buffer.from('812100', 'hex'), spki(ed.publicKey).subarray(12)]);
    expect(createPrivateKey({ key: v2, format: 'der', type: 'pkcs8' }).asymmetricKeyType).toBe('ed25519');
    const encrypted = ed.privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'synthetic-passphrase' }) as string;
    const cases: [unknown, StepKeyErrorCode][] = [
      [undefined, 'empty'], ['', 'empty'], [null, 'empty'], [der, 'empty'],
      [PRIVATE_PEM + ' '.repeat(MAX_KEY_TEXT), 'too_long'],
      [der.toString('base64'), 'not_pem'], [`${PRIVATE_PEM}x`, 'not_pem'],
      [PRIVATE_PEM + PRIVATE_PEM, 'several_blocks'],
      // A public key pasted into the private field.
      [PUBLIC_PEM, 'public_in_private'],
      [block(label('RSA', 'PUBLIC', 'KEY'), Buffer.from('3082', 'hex')), 'public_in_private'],
      [encrypted, 'encrypted'],
      [ec.privateKey.export({ format: 'pem', type: 'sec1' }) as string, 'other_format'],
      [rsa.privateKey.export({ format: 'pem', type: 'pkcs1' }) as string, 'other_format'],
      [block(label('OPENSSH', 'PRIVATE', 'KEY'), Buffer.from('6f70656e737368', 'hex')), 'other_format'],
      [`ssh-ed25519 ${Buffer.alloc(51).toString('base64')}`, 'other_format'],
      [block(PRIVATE, pkcs8(rsa.privateKey)), 'wrong_length'],
      [block(PRIVATE, pkcs8(ec.privateKey)), 'wrong_length'],
      [block(PRIVATE, v2), 'wrong_length'],
      [block(PRIVATE, der.subarray(0, 47)), 'wrong_length'],
      [block(PRIVATE, pkcs8(x25519.privateKey)), 'wrong_algorithm'],
    ];
    for (const [i, [text, code]] of cases.entries()) expect(codeOf(() => parseStepPrivateKey(text, PRIVATE_FIELD)), `case ${i}`).toBe(code);
  });

  it('says what is wrong in plain words, naming the field', () => {
    const message = (text: unknown) => refusal(() => parseStepPrivateKey(text, PRIVATE_FIELD)).message;
    expect(message(PUBLIC_PEM)).toBe(`${PRIVATE_FIELD} holds a public key. Paste the private key here (BEGIN PRIVATE KEY); its public key goes where steps are checked.`);
    expect(message(block(PRIVATE, pkcs8(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)))).toBe(
      `${PRIVATE_FIELD} does not have the length of an Ed25519 private key (48 bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.`,
    );
    expect(message(block(PRIVATE, pkcs8(generateKeyPairSync('x25519').privateKey)))).toBe(
      `${PRIVATE_FIELD} is not an Ed25519 private key: it has the length of one but names another algorithm, such as X25519.`,
    );
    expect(message('')).toBe(`${PRIVATE_FIELD} is empty: paste the whole key from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----.`);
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
    const der = pkcs8(ed.privateKey);
    const texts = [
      ...layouts(PRIVATE_PEM).map((t) => `${t} trailing`),
      PRIVATE_PEM + PRIVATE_PEM,
      block(PRIVATE, der.subarray(0, 47)),
      block(PRIVATE, Buffer.concat([der, Buffer.from([1])])),
      block(label('ENCRYPTED', 'PRIVATE', 'KEY'), der),
      block(label('OPENSSH', 'PRIVATE', 'KEY'), der),
      block(PRIVATE, der).replace(/=?\n-----END/, 'A\n-----END'),
      der.toString('base64'),
      SEED.toString('hex'),
    ];
    for (const text of [...texts, PRIVATE_PEM, ...layouts(PRIVATE_PEM)]) {
      for (const read of [() => parseStepPublicKey(text, PUBLIC_FIELD), () => parseStepPrivateKey(text, PRIVATE_FIELD)]) {
        let error: unknown;
        try {
          read();
        } catch (e) {
          error = e;
        }
        if (error === undefined) continue; // the private field accepts the plain key
        const shown = [String(error), inspect(error), JSON.stringify(error), (error as Error).stack ?? ''].join('\n');
        expect(shows(shown, text), text.slice(0, 40)).toEqual([]);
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
    expect(Object.keys(key).sort()).toEqual(['fingerprint', 'publicKeyPem']);
    expect(Object.getOwnPropertySymbols(key)).toEqual([]);
    expect(JSON.parse(JSON.stringify(key))).toEqual({ publicKeyPem: PUBLIC_PEM, fingerprint: FINGERPRINT });
    expect(Object.isFrozen(key)).toBe(true);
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
    for (const id of ['', ' approvals', 'approvals ', 'a.b', 'a b', 'k'.repeat(MAX_KID + 1), 'é', 42, undefined]) {
      expect(refusal(() => parseKeyId(id, 'Key ID in the RPA Step Signing credential')).message, String(id)).toBe(
        `Key ID in the RPA Step Signing credential must be 1 to ${MAX_KID} letters, digits, "-" or "_".`,
      );
    }
  });

  it('a fingerprint is 64 lowercase hexadecimal digits, as keyFingerprintOf writes it, and nothing else', () => {
    expect(parseKeyFingerprint(FINGERPRINT, 'signing.trustedKeys[0]')).toBe(FINGERPRINT);
    for (const fp of [FINGERPRINT.toUpperCase(), FINGERPRINT.slice(1), `${FINGERPRINT}0`, `sha256:${FINGERPRINT}`, FINGERPRINT.match(/../g)!.join(':'), ` ${FINGERPRINT}`, '', 7]) {
      if (fp === FINGERPRINT) continue;
      expect(refusal(() => parseKeyFingerprint(fp, 'signing.trustedKeys[0]')).message, String(fp)).toBe(
        'signing.trustedKeys[0] must be a key fingerprint: 64 lowercase hexadecimal digits, the SHA-256 of the public key.',
      );
    }
  });
});
