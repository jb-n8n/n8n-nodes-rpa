import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as engine from 'n8n-rpa-engine';
import { NodeHelpers, type INodeParameters } from 'n8n-workflow';
import { RpaStepVerifyApi } from '../credentials/RpaStepVerifyApi.credentials.js';
import { ConfigError } from '../nodes/Playwright/config.js';
import { scriptSigningResult, stepVerifyResult } from '../nodes/Playwright/credential-tests.js';
import { instanceKeyPems, isVersionRevoked, plainBotName, stepSigningConfig, stepVerifyConfig } from '../nodes/Playwright/step-credentials.js';

// PEM text is built at run time, so that no file holds a key block: the secret scan reads every literal.
const DASHES = '-'.repeat(5);
const block = (label: string, der: Buffer) => `${DASHES}BEGIN ${label}${DASHES}\n${der.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n${DASHES}END ${label}${DASHES}\n`;
const PUBLIC = ['PUBLIC', 'KEY'].join(' ');
const PRIVATE = ['PRIVATE', 'KEY'].join(' ');
const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  return {
    privateKey: privateKey as KeyObject,
    privatePem: block(PRIVATE, pkcs8),
    publicPem: block(PUBLIC, publicKey.export({ format: 'der', type: 'spki' })),
    fingerprint: engine.keyFingerprintOf(publicKey),
    seed: pkcs8.subarray(16),
  };
};
const A = pair();
const B = pair();
const C = pair();
const HMAC = 'hmac-signing-key-0123456789abcdef';

const row = (keyId: string, publicKey: string, use?: string) => ({ keyId, publicKey, ...(use ? { use } : {}) });
const verifyData = (...rows: object[]) => ({ keys: { values: rows } });
const message = (read: () => unknown) => {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('accepted');
};

describe('RPA Step Signing', () => {
  it('Key Type Ed25519: the Key ID and the private key, which signs a statement the public key verifies', () => {
    const signing = stepSigningConfig({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.privatePem.replace(/\n/g, '') }, engine);
    if (signing.keyType !== 'ed25519') throw new Error('not ed25519');
    expect(signing.kid).toBe('approvals-2026');
    expect(signing.key.fingerprint).toBe(A.fingerprint);
    const doc = { name: 'orders-export', version: 2, startUrl: 'https://erp-test.example.com/', steps: [{ intent: 'Open', goto: 'https://erp-test.example.com/orders' }] };
    const at = Math.floor(Date.now() / 1000);
    const statement = engine.statementFor(doc, { kid: signing.kid, siteLogin: '', instance: 'inst-1', by: 'ops@example.com', at, exp: at + 3600, ai: { repair: false, pictures: false } });
    const envelope = engine.signStepStatement(statement, signing.key);
    const verify = stepVerifyConfig(verifyData(row('approvals-2026', A.publicPem)), engine);
    expect(engine.verifySignedSteps(doc, envelope, { keys: instanceKeyPems(verify), trusted: [A.fingerprint], siteLogin: '', instance: 'inst-1' })).toMatchObject({ ok: true });
  });

  it('Key Type HMAC (0.2), or none (a credential saved before Key Type): the Signing Key, read as before', () => {
    expect(stepSigningConfig({ secretKey: HMAC }, engine)).toEqual({ keyType: 'hmac', secretKey: HMAC });
    expect(stepSigningConfig({ keyType: 'hmac', secretKey: HMAC }, engine)).toEqual({ keyType: 'hmac', secretKey: HMAC });
    expect(message(() => stepSigningConfig({ secretKey: 'short' }, engine))).toBe(
      'The Step Signing key must be at least 32 characters (let your password manager generate a password of 32 or more characters)',
    );
  });

  it('refuses a Key Type that is not on the list, a bad Key ID and every private key text that is not the one accepted form', () => {
    for (const keyType of ['={{ "ed25519" }}', 'rsa', 7]) {
      expect(message(() => stepSigningConfig({ keyType, keyId: 'k', privateKey: A.privatePem }, engine)), String(keyType)).toBe(
        'Key Type in the RPA Step Signing credential must be Ed25519 or HMAC (0.2), chosen from the list, not set with an expression.',
      );
    }
    const ed = (over: object) => () => stepSigningConfig({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.privatePem, ...over }, engine);
    expect(message(ed({ keyId: '' }))).toBe('Key ID in the RPA Step Signing credential must be 1 to 64 letters, digits, "-" or "_".');
    expect(message(ed({ keyId: 'my key' }))).toBe('Key ID in the RPA Step Signing credential must be 1 to 64 letters, digits, "-" or "_".');
    expect(message(ed({ keyId: '={{ $json.kid }}' }))).toBe('Key ID in the RPA Step Signing credential must be typed in, not set with an expression.');
    expect(message(ed({ privateKey: '' }))).toBe(
      'Private Key in the RPA Step Signing credential is empty: paste the whole key from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----.',
    );
    expect(message(ed({ privateKey: A.publicPem }))).toBe(
      'Private Key in the RPA Step Signing credential holds a public key. Paste the private key here (BEGIN PRIVATE KEY); its public key goes where steps are checked.',
    );
    expect(message(ed({ privateKey: block(PRIVATE, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' })) }))).toBe(
      'Private Key in the RPA Step Signing credential does not have the length of an Ed25519 private key (48 bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.',
    );
  });

  it('its test shows the public key and the fingerprint to copy, and nothing of the private key', () => {
    const r = scriptSigningResult({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.privatePem }, engine);
    expect(r).toEqual({
      status: 'OK',
      message: `Ed25519 private key accepted. In RPA Step Verification, add Key ID approvals-2026 with this public key: ${A.publicPem.replace(/\n/g, '')} Its fingerprint, for the instance policy: ${A.fingerprint}`,
    });
    // The one-line public key it shows is accepted where it is pasted.
    expect(stepVerifyConfig(verifyData(row('approvals-2026', A.publicPem.replace(/\n/g, ''))), engine).instanceKeys[0].fingerprint).toBe(A.fingerprint);
  });
});

describe('a private key never shows', () => {
  /** Runs of the key's base64 after the PKCS#8 header the public key shares, and its seed in hex and base64. */
  const fragments = (k: ReturnType<typeof pair>) => {
    const b64 = k.privatePem.replace(/-----[A-Z ]+-----|\s/g, '').slice(20);
    return [...Array.from({ length: b64.length - 7 }, (_, i) => b64.slice(i, i + 8)), k.seed.toString('hex'), k.seed.toString('base64'), k.seed.toString('base64url')];
  };
  const leaks = (shown: string, k = A) => fragments(k).filter((f) => shown.includes(f));
  /** The fixed words of the sentences, which a paste may hold too: the PEM lines a sentence names. */
  const FIXED = [PUBLIC, PRIVATE].flatMap((l) => [`${DASHES}BEGIN ${l}${DASHES}`, `${DASHES}END ${l}${DASHES}`]);
  /** A refusal echoes nothing of the whole paste: no run of 8 characters outside the fixed words, and not its length. */
  const echoes = (refusal: string, paste: string) => [
    ...Array.from({ length: Math.max(0, paste.length - 7) }, (_, i) => paste.slice(i, i + 8)).filter((w) => refusal.includes(w) && !FIXED.some((f) => f.includes(w))),
    ...(new RegExp(`(^|[^0-9,])${paste.length}([^0-9,]|$)`).test(refusal) ? [`length ${paste.length}`] : []),
  ];

  it('in the signing credential test, its configuration and its errors', () => {
    const accepted = { keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.privatePem };
    const shown = [JSON.stringify(scriptSigningResult(accepted, engine)), JSON.stringify(stepSigningConfig(accepted, engine)), inspect(stepSigningConfig(accepted, engine), { depth: 10 })];
    expect(leaks(shown.join('\n'))).toEqual([]);
    const der = A.privatePem.replace(/-----[A-Z ]+-----|\s/g, '');
    const refused = [
      `${A.privatePem}x`, A.privatePem + A.privatePem, der, A.privatePem.slice(0, -40), block(PRIVATE, Buffer.concat([Buffer.from(der, 'base64'), Buffer.from([0])])),
      block(['ENCRYPTED', PRIVATE].join(' '), Buffer.from(der, 'base64')),
    ];
    for (const privateKey of refused) {
      const r = scriptSigningResult({ ...accepted, privateKey }, engine);
      expect(r.status, privateKey.slice(0, 30)).toBe('Error');
      expect(echoes(r.message ?? '', privateKey), privateKey.slice(0, 30)).toEqual([]);
    }
    // A private key pasted into the Key ID field.
    const inKeyId = scriptSigningResult({ ...accepted, keyId: A.privatePem }, engine);
    expect(inKeyId.status).toBe('Error');
    expect(echoes(inKeyId.message ?? '', A.privatePem)).toEqual([]);
  });

  it('in the verify credential test when a private key is pasted into a field that takes no private key', () => {
    const pastes = [A.privatePem, A.privatePem.replace(/\n/g, ''), A.privatePem.replace(/\n/g, '\\n'), `${A.publicPem}${A.privatePem}`];
    const fields = (paste: string) => [
      verifyData(row('approvals-2026', paste)), verifyData(row(paste, A.publicPem)),
      { ...verifyData(row('approvals-2026', A.publicPem)), revokedVersions: paste },
    ];
    for (const paste of pastes) {
      for (const data of fields(paste)) {
        const r = stepVerifyResult(data, engine);
        expect(r.status).toBe('Error');
        expect(echoes(r.message ?? '', paste)).toEqual([]);
      }
    }
    expect(stepVerifyResult(verifyData(row('approvals-2026', A.privatePem)), engine)).toEqual({
      status: 'Error',
      message:
        'Public Key 1 in the RPA Step Verification credential holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.',
    });
  });
});

describe('RPA Step Verification', () => {
  const IN = 'in the RPA Step Verification credential';
  const withKey = (over: Record<string, unknown>) => ({ ...verifyData(row('approvals-2026', A.publicPem)), ...over });

  it('reads the keys of Use This Instance (or of no Use); a row of any other Use, such as one a development build saved, is trusted for nothing', () => {
    const v = stepVerifyConfig(verifyData(row('old-site', B.publicPem.replace(/\n/g, '\r\n'), 'rebind'), row('approvals-2026', A.publicPem), row('', ''), row('plain', C.publicPem, '')), engine);
    expect(v.instanceKeys).toEqual([{ kid: 'approvals-2026', pem: A.publicPem, fingerprint: A.fingerprint }, { kid: 'plain', pem: C.publicPem, fingerprint: C.fingerprint }]);
    expect(v.ignoredKeys).toEqual([{ kid: 'old-site', pem: B.publicPem, fingerprint: B.fingerprint }]);
    expect(instanceKeyPems(v)).toEqual([A.publicPem, C.publicPem]);
    expect(Object.keys(v).sort()).toEqual(['ignoredKeys', 'instanceKeys', 'legacyHmacKey', 'revokedBelow']);
    expect(v.legacyHmacKey).toBe('');
    // Any other value is not This Instance either; with no key of this instance the credential holds no key.
    expect(stepVerifyConfig(verifyData(row('a', A.publicPem), row('b', B.publicPem, 'everywhere')), engine).ignoredKeys.map((k) => k.kid)).toEqual(['b']);
    expect(message(() => stepVerifyConfig(verifyData(row('old-site', B.publicPem, 'rebind')), engine))).toBe(
      'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.',
    );
  });

  it('its public keys cannot sign: each key row holds a Key ID, a public key and a fingerprint only, and the signing function refuses all of it', () => {
    const v = stepVerifyConfig({ ...verifyData(row('approvals-2026', A.publicPem), row('old-site', B.publicPem, 'rebind')), legacySecretKey: HMAC }, engine);
    for (const k of [...v.instanceKeys, ...v.ignoredKeys]) expect(Object.keys(k).sort()).toEqual(['fingerprint', 'kid', 'pem']);
    const doc = { name: 'orders-export', version: 2, startUrl: 'https://erp-test.example.com/', steps: [{ intent: 'Open', goto: 'https://erp-test.example.com/orders' }] };
    const at = Math.floor(Date.now() / 1000);
    const statement = engine.statementFor(doc, { kid: 'approvals-2026', instance: '', by: 'ops@example.com', at, exp: at + 3600, ai: { repair: false, pictures: false } });
    for (const candidate of [v.instanceKeys[0], v.instanceKeys[0].pem, v.ignoredKeys[0], v, v.legacyHmacKey]) {
      expect(() => engine.signStepStatement(statement, candidate as never)).toThrow('Only a private key read from the signing credential can sign steps.');
    }
  });

  it('refuses a field that is not as described, naming it', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{}, 'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.'],
      [verifyData(row('', '')), 'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.'],
      [verifyData(row('', A.publicPem)), `Key ID 1 ${IN} must be 1 to 64 letters, digits, "-" or "_".`],
      [verifyData(row('approvals-2026', '')), `Public Key 1 ${IN} is empty: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.`],
      [verifyData(row('a', A.publicPem), row('b', '={{ $json.key }}')), `Public Key 2 ${IN} must be typed in, not set with an expression.`],
      [verifyData(row('={{ $json.kid }}', A.publicPem)), `Key ID 1 ${IN} must be typed in, not set with an expression.`],
      [verifyData(row('a', A.publicPem), row('', ''), row('b', A.publicPem.replace(/\n/g, ''))), `Public Key 3 ${IN} is the same key as public key 1: list each key once.`],
      [verifyData(row('a', A.publicPem), row('b', A.publicPem, 'rebind')), `Public Key 2 ${IN} is the same key as public key 1: list each key once.`],
      [verifyData(row('a', A.publicPem), row('a', B.publicPem, 'rebind')), `Key ID 2 ${IN} is the Key ID of public key 1 as well: give each key its own.`],
      [withKey({ legacySecretKey: 'short' }), `Legacy HMAC Key ${IN} must be at least 32 characters: the Signing Key of the HMAC (0.2) RPA Step Signing credential.`],
    ];
    for (const [data, expected] of cases) expect(message(() => stepVerifyConfig(data, engine)), expected).toBe(expected);
    // Only a Legacy HMAC Key: HMAC (0.2) approvals keep verifying.
    expect(stepVerifyConfig({ legacySecretKey: HMAC }, engine)).toEqual({ instanceKeys: [], ignoredKeys: [], revokedBelow: new Map(), legacyHmacKey: HMAC });
  });

  it('counts the key rows before it reads any: more than verification takes is refused for the count', () => {
    const tooMany = engine.MAX_CANDIDATE_KEYS + 1;
    const counted = `The RPA Step Verification credential lists ${tooMany} public keys; Run Steps checks at most ${engine.MAX_CANDIDATE_KEYS}.`;
    // Rows of text that is not a key: the refusal is the count's, not the first row's.
    expect(message(() => stepVerifyConfig(verifyData(...Array.from({ length: tooMany }, (_, i) => row(`k${i}`, 'not a key'))), engine))).toBe(counted);
    expect(message(() => stepVerifyConfig(verifyData(...Array.from({ length: tooMany }, () => row('', 'not a key'))), engine))).toBe(counted);
    // Blank rows do not count; the maximum itself is read.
    const most = Array.from({ length: engine.MAX_CANDIDATE_KEYS }, (_, i) => row(`k${i}`, pair().publicPem));
    expect(stepVerifyConfig(verifyData(...most, row('', ''), row('', '  ')), engine).instanceKeys).toHaveLength(engine.MAX_CANDIDATE_KEYS);
  });

  it('Legacy HMAC Key: typed in, at least 32 characters, not only white space', () => {
    expect(stepVerifyConfig(withKey({ legacySecretKey: HMAC }), engine).legacyHmacKey).toBe(HMAC);
    const blank = `Legacy HMAC Key ${IN} is only white space: paste the Signing Key of the HMAC (0.2) RPA Step Signing credential, or leave it empty.`;
    expect(message(() => stepVerifyConfig(withKey({ legacySecretKey: ' '.repeat(32) }), engine))).toBe(blank);
    expect(message(() => stepVerifyConfig(withKey({ legacySecretKey: '\n'.repeat(32) }), engine))).toBe(blank);
    expect(message(() => stepVerifyConfig({ legacySecretKey: '\t'.repeat(40) }, engine))).toBe(blank);
    expect(message(() => stepVerifyConfig(withKey({ legacySecretKey: '={{ $json.key }}' }), engine))).toBe(`Legacy HMAC Key ${IN} must be typed in, not set with an expression.`);
    expect(message(() => stepVerifyConfig(withKey({ legacySecretKey: 7 }), engine))).toBe(`Legacy HMAC Key ${IN} must be typed in, not set with an expression.`);
  });

  it('Revoked Versions: one "<bot name>: below <version>" per line; versions below it are revoked', () => {
    const v = stepVerifyConfig(withKey({ revokedVersions: 'orders-export: below 7\r\n\n  Monthly report: part 2 :  below 3\t\n' }), engine);
    expect([...v.revokedBelow]).toEqual([['orders-export', 7], ['Monthly report: part 2', 3]]);
    expect([6, 7, 8].map((version) => isVersionRevoked(v, 'orders-export', version, engine))).toEqual([true, false, false]);
    expect(isVersionRevoked(v, 'Monthly report: part 2', 2, engine)).toBe(true);
    expect(isVersionRevoked(v, 'invoices', 1, engine)).toBe(false);
    const bad = (n: number) => `Line ${n} of Revoked Versions ${IN} must read <bot name>: below <version>, with a whole number from 1, for example orders-export: below 7.`;
    for (const [text, expected] of [
      ['orders-export below 7', bad(1)], ['orders-export: 7', bad(1)], ['ok: below 2\n: below 7', bad(2)], ['orders-export: below 0', bad(1)],
      ['orders-export: below -1', bad(1)], ['orders-export: below 1.5', bad(1)], ['orders-export: below 99999999999999999', bad(1)],
      ['orders-export: Below 7', bad(1)], ['orders-export\uff1a below 7', bad(1)], ['orders-export: be\u200dlow 7', bad(1)],
      ['orders-export: below 7\norders-export: below 9', `Line 2 of Revoked Versions ${IN} names a bot that an earlier line names: give each bot one line.`],
      ['={{ $json.revoked }}', `Revoked Versions ${IN} must be typed in, not set with an expression.`],
    ] as const) {
      expect(message(() => stepVerifyConfig(withKey({ revokedVersions: text }), engine)), text).toBe(expected);
    }
  });

  it('Revoked Versions refuses a bot name with an invisible character or white space other than single spaces, naming the line only', () => {
    const invisible = (n: number) =>
      `Line ${n} of Revoked Versions ${IN} has a bot name with an invisible character, or with white space other than one space between words: type the name with visible characters and single spaces.`;
    for (const name of [
      'orders-export\u200b', 'orders\u200b-export', '\u200eorders-export', '\u202eorders-export', '\u2066orders-export\u2069', '\ufefforders-export', 'orders\u00adexport',
      'orders\u00a0export', 'orders  export', 'orders\texport', 'orders\u3000export', 'orders-export\u00a0', '\u00a0orders-export', 'orders\u0007export',
    ]) {
      expect(message(() => stepVerifyConfig(withKey({ revokedVersions: `ok: below 2\n${name}: below 7` }), engine)), JSON.stringify(name)).toBe(invisible(2));
    }
  });

  it('a bot is revoked when its name differs from a listed one only by invisible characters, Unicode form or white space; letter case counts', () => {
    const v = stepVerifyConfig(withKey({ revokedVersions: 'orders-export: below 7\ncaf\u00e9 report: below 3' }), engine);
    for (const name of ['orders-export', 'orders-export ', ' orders-export', 'orders-export\u00a0', 'orders-export\u200b', '\u202eorders-export', '\ufefforders-export', 'orders\u200b-export']) {
      expect(isVersionRevoked(v, name, 6, engine), JSON.stringify(name)).toBe(true);
    }
    for (const name of ['cafe\u0301 report', 'caf\u00e9  report', 'caf\u00e9\u00a0report', ' caf\u00e9 report\u200f']) expect(isVersionRevoked(v, name, 2, engine), JSON.stringify(name)).toBe(true);
    // A different letter, or a look-alike one, is another bot: the credential test shows such a name escaped.
    for (const name of ['Orders-Export', 'ORDERS-EXPORT', '\u043erders-export', 'orders-exp0rt']) expect(isVersionRevoked(v, name, 1, engine), name).toBe(false);
    expect(plainBotName('  cafe\u0301\u200b \u00a0 report\u202e ', engine)).toBe('caf\u00e9 report');
    // Two lines whose names have the same plain form name one bot.
    expect(message(() => stepVerifyConfig(withKey({ revokedVersions: 'caf\u00e9 report: below 3\ncafe\u0301 report: below 4' }), engine))).toBe(
      `Line 2 of Revoked Versions ${IN} names a bot that an earlier line names: give each bot one line.`,
    );
  });

  it('the invisible characters of names are the engine\'s fixed table of ignored code points, not the runtime\'s format characters', () => {
    const invisible = (n: number) =>
      `Line ${n} of Revoked Versions ${IN} has a bot name with an invisible character, or with white space other than one space between words: type the name with visible characters and single spaces.`;
    // In the table: an unassigned code point of a default-ignorable block (U+2065), a Hangul filler (a letter, not a
    // format character), a musical format character and a tag. Each is refused in a listed name and dropped when compared.
    for (const c of ['\u2065', '\u3164', '\u{1d173}', '\u{e0001}']) {
      expect(message(() => stepVerifyConfig(withKey({ revokedVersions: `orders${c}-export: below 7` }), engine)), JSON.stringify(c)).toBe(invisible(1));
      expect(plainBotName(`orders${c}-export`, engine), JSON.stringify(c)).toBe('orders-export');
    }
    const v = stepVerifyConfig(withKey({ revokedVersions: 'orders-export: below 7' }), engine);
    expect(isVersionRevoked(v, 'orders\u3164-export', 6, engine)).toBe(true);
    // A format character outside the table shows (U+0600, ARABIC NUMBER SIGN): it is part of the name.
    expect(plainBotName('orders\u0600-export', engine)).toBe('orders\u0600-export');
    expect(isVersionRevoked(v, 'orders\u0600-export', 6, engine)).toBe(false);
  });

  it('a saved credential keeps every field through n8n-workflow\'s parameter functions for save and read', () => {
    const props = new RpaStepVerifyApi().properties;
    const data: INodeParameters = { keys: { values: [row('approvals-2026', A.publicPem, 'instance')] }, revokedVersions: 'orders-export: below 7', legacySecretKey: HMAC };
    const saved = NodeHelpers.getNodeParameters(props, data, false, false, null, null) ?? {};
    const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
    expect(stepVerifyConfig(read, engine)).toEqual(stepVerifyConfig(data, engine));
    // A row a development build saved with a Use this version does not offer keeps that Use through n8n's read
    // (credentials are read with their defaults applied, as here), so it is still not a key of this instance.
    const dev: INodeParameters = { keys: { values: [row('approvals-2026', A.publicPem), row('old-site', B.publicPem, 'rebind')] } };
    const devRead = NodeHelpers.getNodeParameters(props, dev, true, false, null, null) ?? {};
    expect(stepVerifyConfig(devRead, engine)).toMatchObject({ instanceKeys: [{ kid: 'approvals-2026' }], ignoredKeys: [{ kid: 'old-site' }] });
    // A row saved without Use (its default) is a key of this instance.
    const plain = NodeHelpers.getNodeParameters(props, NodeHelpers.getNodeParameters(props, verifyData(row('a', A.publicPem)) as INodeParameters, false, false, null, null) ?? {}, true, false, null, null) ?? {};
    expect(stepVerifyConfig(plain, engine).instanceKeys.map((k) => k.kid)).toEqual(['a']);
  });

  it('its test lists each key with its use and fingerprint, every revoked bot with its version, and whether a Legacy HMAC Key is set', () => {
    const two = verifyData(row('approvals-2026', A.publicPem), row('old-site', B.publicPem, 'rebind'));
    const keys = `Public keys: approvals-2026 (this instance) ${A.fingerprint}; old-site (not trusted: its Use is not This Instance; set it to This Instance or remove it) ${B.fingerprint}.`;
    expect(stepVerifyResult({ ...two, revokedVersions: 'orders-export: below 7\nMonthly report: below 3' }, engine)).toEqual({
      status: 'OK',
      message: `Valid. ${keys} Revoked versions: orders-export: below 7; Monthly report: below 3. No Legacy HMAC Key.`,
    });
    expect(stepVerifyResult({ ...two, legacySecretKey: HMAC }, engine)).toEqual({
      status: 'OK',
      message: `Valid. ${keys} Revoked versions: none. A Legacy HMAC Key is set: it can also approve steps in the 0.2 format, so empty it once no 0.2 approval remains.`,
    });
    expect(stepVerifyResult({ legacySecretKey: HMAC }, engine).message).toBe(
      'Valid. Public keys: none. Revoked versions: none. A Legacy HMAC Key is set: it can also approve steps in the 0.2 format, so empty it once no 0.2 approval remains.',
    );
    // A name outside printable ASCII shows escaped, so a look-alike letter is visible.
    expect(stepVerifyResult({ ...two, revokedVersions: '\u043erders-export: below 7\ncaf\u00e9: below 2' }, engine).message).toContain(
      'Revoked versions: \\u{43e}rders-export: below 7; caf\\u{e9}: below 2.',
    );
    expect(stepVerifyResult({}, engine)).toEqual({
      status: 'Error', message: 'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.',
    });
    expect(JSON.stringify(stepVerifyResult({ legacySecretKey: HMAC }, engine))).not.toContain(HMAC);
  });
});
