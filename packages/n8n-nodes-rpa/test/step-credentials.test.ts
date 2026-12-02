import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as engine from 'n8n-rpa-engine';
import { NodeHelpers, type INodeParameters } from 'n8n-workflow';
import { RpaStepVerifyApi } from '../credentials/RpaStepVerifyApi.credentials.js';
import { ConfigError } from '../nodes/Playwright/config.js';
import { scriptSigningResult, stepVerifyResult } from '../nodes/Playwright/credential-tests.js';
import { instanceKeys, isVersionRevoked, stepSigningConfig, stepVerifyConfig } from '../nodes/Playwright/step-credentials.js';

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
    expect(engine.verifySignedSteps(doc, envelope, { keys: instanceKeys(verify), trusted: [A.fingerprint], siteLogin: '', instance: 'inst-1' })).toMatchObject({ ok: true });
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
    expect(stepVerifyConfig(verifyData(row('approvals-2026', A.publicPem.replace(/\n/g, ''))), engine).keys[0].fingerprint).toBe(A.fingerprint);
  });
});

describe('a private key never shows', () => {
  /** Runs of the key's base64 after the PKCS#8 header the public key shares, and its seed in hex and base64. */
  const fragments = (k: ReturnType<typeof pair>) => {
    const b64 = k.privatePem.replace(/-----[A-Z ]+-----|\s/g, '').slice(20);
    return [...Array.from({ length: b64.length - 7 }, (_, i) => b64.slice(i, i + 8)), k.seed.toString('hex'), k.seed.toString('base64'), k.seed.toString('base64url')];
  };
  const leaks = (shown: string, k = A) => fragments(k).filter((f) => shown.includes(f));

  it('in the signing credential test, its configuration and its errors', () => {
    const accepted = { keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.privatePem };
    const shown = [JSON.stringify(scriptSigningResult(accepted, engine)), JSON.stringify(stepSigningConfig(accepted, engine)), inspect(stepSigningConfig(accepted, engine), { depth: 10 })];
    const der = A.privatePem.replace(/-----[A-Z ]+-----|\s/g, '');
    for (const privateKey of [`${A.privatePem}x`, A.privatePem + A.privatePem, der, block(PRIVATE, Buffer.concat([Buffer.from(der, 'base64'), Buffer.from([0])])), block(['ENCRYPTED', PRIVATE].join(' '), Buffer.from(der, 'base64'))]) {
      shown.push(JSON.stringify(scriptSigningResult({ ...accepted, privateKey }, engine)));
    }
    // A Key ID that is wrong while the private key is fine: still nothing of the key.
    shown.push(JSON.stringify(scriptSigningResult({ ...accepted, keyId: 'bad id' }, engine)));
    expect(shown.filter((s) => s.includes('"Error"')).length).toBe(6);
    expect(leaks(shown.join('\n'))).toEqual([]);
  });

  it('in the verify credential test when a private key is pasted as a public key', () => {
    for (const publicKey of [A.privatePem, A.privatePem.replace(/\n/g, ''), A.privatePem.replace(/\n/g, '\\n'), `${A.publicPem}${A.privatePem}`]) {
      const r = stepVerifyResult(verifyData(row('approvals-2026', publicKey)), engine);
      expect(r.status).toBe('Error');
      expect(leaks(JSON.stringify(r))).toEqual([]);
    }
    expect(stepVerifyResult(verifyData(row('approvals-2026', A.privatePem)), engine)).toEqual({
      status: 'Error',
      message:
        'Public Key 1 in the RPA Step Verification credential holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.',
    });
  });
});

describe('RPA Step Verification', () => {
  it('reads each public key with its Key ID, use and fingerprint; only This Instance keys verify runs', () => {
    const v = stepVerifyConfig(verifyData(row('approvals-2026', A.publicPem), row('old-site', B.publicPem.replace(/\n/g, '\r\n'), 'rebind'), row('', '')), engine);
    expect(v.keys).toEqual([
      { kid: 'approvals-2026', use: 'instance', pem: A.publicPem, fingerprint: A.fingerprint },
      { kid: 'old-site', use: 'rebind', pem: B.publicPem, fingerprint: B.fingerprint },
    ]);
    expect(instanceKeys(v)).toEqual([A.publicPem]);
    expect(v.legacyHmacKey).toBe('');
  });

  it('its public keys cannot sign: no private key, and none of its keys is accepted by the signing function', () => {
    const v = stepVerifyConfig({ ...verifyData(row('approvals-2026', A.publicPem)), legacySecretKey: HMAC }, engine);
    expect(JSON.stringify(v)).not.toContain(PRIVATE);
    const doc = { name: 'orders-export', version: 2, startUrl: 'https://erp-test.example.com/', steps: [{ intent: 'Open', goto: 'https://erp-test.example.com/orders' }] };
    const at = Math.floor(Date.now() / 1000);
    const statement = engine.statementFor(doc, { kid: 'approvals-2026', instance: '', by: 'ops@example.com', at, exp: at + 3600, ai: { repair: false, pictures: false } });
    for (const candidate of [v.keys[0], v.keys[0].pem, v, v.legacyHmacKey]) {
      expect(() => engine.signStepStatement(statement, candidate as never)).toThrow('Only a private key read from the signing credential can sign steps.');
    }
    // The verify credential's data does not make a signing key either.
    expect(() => stepSigningConfig({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: A.publicPem }, engine)).toThrow(ConfigError);
  });

  it('refuses a field that is not as described, naming it', () => {
    const IN = 'in the RPA Step Verification credential';
    const cases: [Record<string, unknown>, string][] = [
      [{}, 'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.'],
      [verifyData(row('', '')), 'The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.'],
      [verifyData(row('', A.publicPem)), `Key ID 1 ${IN} must be 1 to 64 letters, digits, "-" or "_".`],
      [verifyData(row('approvals-2026', '')), `Public Key 1 ${IN} is empty: paste the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----.`],
      [verifyData(row('a', A.publicPem), row('b', '={{ $json.key }}')), `Public Key 2 ${IN} must be typed in, not set with an expression.`],
      [verifyData(row('={{ $json.kid }}', A.publicPem)), `Key ID 1 ${IN} must be typed in, not set with an expression.`],
      [verifyData(row('a', A.publicPem, 'everywhere')), `Use of key 1 ${IN} must be This Instance or Re-Bind Source.`],
      [verifyData(row('a', A.publicPem), row('b', A.publicPem.replace(/\n/g, ''))), `Public Key 2 ${IN} is the same key as public key 1: list each key once.`],
      [verifyData(row('a', A.publicPem), row('a', B.publicPem)), `Key ID 2 ${IN} is the Key ID of public key 1 as well: give each key its own.`],
      [{ ...verifyData(row('a', A.publicPem)), legacySecretKey: 'short' }, `Legacy HMAC Key ${IN} must be at least 32 characters: the Signing Key of the HMAC (0.2) RPA Step Signing credential.`],
    ];
    for (const [data, expected] of cases) expect(message(() => stepVerifyConfig(data, engine)), expected).toBe(expected);
    // More keys than verification takes.
    const many = Array.from({ length: engine.MAX_CANDIDATE_KEYS + 1 }, (_, i) => row(`k${i}`, pair().publicPem));
    expect(message(() => stepVerifyConfig(verifyData(...many), engine))).toBe(`The RPA Step Verification credential lists ${engine.MAX_CANDIDATE_KEYS + 1} public keys; Run Steps checks at most ${engine.MAX_CANDIDATE_KEYS}.`);
    // Only a Legacy HMAC Key: HMAC (0.2) approvals keep verifying.
    expect(stepVerifyConfig({ legacySecretKey: HMAC }, engine)).toEqual({ keys: [], revokedBelow: new Map(), legacyHmacKey: HMAC });
  });

  it('Revoked Versions: one "<bot name>: below <version>" per line; versions below it are revoked', () => {
    const v = stepVerifyConfig({ ...verifyData(row('a', A.publicPem)), revokedVersions: 'orders-export: below 7\r\n\n  Monthly report: part 2 :  below 3  \n' }, engine);
    expect([...v.revokedBelow]).toEqual([['orders-export', 7], ['Monthly report: part 2', 3]]);
    expect([6, 7, 8].map((version) => isVersionRevoked(v, 'orders-export', version))).toEqual([true, false, false]);
    expect(isVersionRevoked(v, 'Monthly report: part 2', 2)).toBe(true);
    expect(isVersionRevoked(v, 'orders-Export', 1)).toBe(false); // a bot's name compares exactly
    const IN = 'Revoked Versions in the RPA Step Verification credential';
    const bad = (n: number) => `Line ${n} of ${IN} must read <bot name>: below <version>, with a whole number from 1, for example orders-export: below 7.`;
    for (const [text, expected] of [
      ['orders-export below 7', bad(1)], ['orders-export: 7', bad(1)], ['ok: below 2\n: below 7', bad(2)], ['orders-export: below 0', bad(1)],
      ['orders-export: below -1', bad(1)], ['orders-export: below 1.5', bad(1)], ['orders-export: below 99999999999999999', bad(1)],
      ['orders-export: below 7\norders-export: below 9', `Line 2 of ${IN} names a bot that an earlier line names: give each bot one line.`],
      ['={{ $json.revoked }}', `${IN} must be typed in, not set with an expression.`],
    ] as const) {
      expect(message(() => stepVerifyConfig({ ...verifyData(row('a', A.publicPem)), revokedVersions: text }, engine)), text).toBe(expected);
    }
  });

  it('a saved credential keeps every field through what n8n does on save and on read', () => {
    const props = new RpaStepVerifyApi().properties;
    const data: INodeParameters = { keys: { values: [row('approvals-2026', A.publicPem, 'rebind')] }, revokedVersions: 'orders-export: below 7', legacySecretKey: HMAC };
    const saved = NodeHelpers.getNodeParameters(props, data, false, false, null, null) ?? {};
    const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
    expect(stepVerifyConfig(read, engine)).toEqual(stepVerifyConfig(data, engine));
    // A row saved without Use (its default) is a key of this instance.
    const plain = NodeHelpers.getNodeParameters(props, NodeHelpers.getNodeParameters(props, verifyData(row('a', A.publicPem)) as INodeParameters, false, false, null, null) ?? {}, true, false, null, null) ?? {};
    expect(stepVerifyConfig(plain, engine).keys[0].use).toBe('instance');
  });

  it('its test lists each key with its use and fingerprint, the revoked bots and whether a Legacy HMAC Key is set', () => {
    expect(stepVerifyResult({ ...verifyData(row('approvals-2026', A.publicPem), row('old-site', B.publicPem, 'rebind')), revokedVersions: 'orders-export: below 7', legacySecretKey: HMAC }, engine)).toEqual({
      status: 'OK',
      message: `Valid: 2 public key(s): approvals-2026 (this instance) ${A.fingerprint}; old-site (re-bind source) ${B.fingerprint}, 1 bot(s) with revoked versions, a Legacy HMAC Key, which can also approve steps in the 0.2 format: empty it once no 0.2 approval remains`,
    });
    expect(stepVerifyResult({}, engine).status).toBe('Error');
    expect(JSON.stringify(stepVerifyResult({ legacySecretKey: HMAC }, engine))).not.toContain(HMAC);
  });
});
