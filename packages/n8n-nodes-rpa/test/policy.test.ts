import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, fstatSync, futimesSync, mkdirSync, mkdtempSync, openSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDataObject } from 'n8n-workflow';
import * as engine from 'n8n-rpa-engine';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { executeQuickOp } from '../nodes/Playwright/operations/quick.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import {
  checkBrowserEndpoint, checkControlAddress, checkDirectRunner, InstancePolicyError, MAX_POLICY_BYTES, MAX_SERVICES, policyHashOf, PolicyInvalidError, readInstancePolicy,
  requirePolicy, trustedKeysFor, type PolicyState,
} from '../nodes/Playwright/policy.js';
import { underInstancePolicy } from '../nodes/Playwright/policy-gate.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness } from './harness.js';
import { quickParams } from './quick-fixtures.js';

const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'rpa-policy-'));
let files = 0;
/** A new file holding these bytes; its path. */
const file = (content: string | Uint8Array): string => {
  const path = join(dir, `policy-${files++}.json`);
  writeFileSync(path, content);
  return path;
};
const read = (content: string | Uint8Array) => readInstancePolicy({ env: { RPA_POLICY_FILE: file(content) } });
const inline = (text: string) => readInstancePolicy({ env: { RPA_POLICY: text } });
const reasonOf = (s: PolicyState): string => {
  if (s.state !== 'invalid') throw new Error(`expected invalid, got ${s.state}`);
  return s.reason;
};
const policyOf = (s: PolicyState) => {
  if (s.state !== 'valid') throw new Error(`expected valid, got ${s.state === 'invalid' ? s.reason : s.state}`);
  return s.policy;
};
const json = (v: unknown) => JSON.stringify(v);

const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), fp: engine.keyFingerprintOf(publicKey) };
};
const A = keyPair();
const B = keyPair();
const FP_BROWSER = 'ab'.repeat(32);

describe('instance policy: where it comes from', () => {
  it('is unset when neither RPA_POLICY_FILE nor RPA_POLICY is set', async () => {
    expect(await readInstancePolicy({ env: {} })).toEqual({ state: 'unset' });
  });

  it('reads RPA_POLICY_FILE, and RPA_POLICY as the JSON itself', async () => {
    expect(policyOf(await read('{"version":1}'))).toEqual({ version: 1, trustedKeys: [], services: {}, desktopDirect: true });
    expect(policyOf(await inline('{"version":1,"desktop":{"direct":false}}')).desktopDirect).toBe(false);
  });

  it('refuses both variables set at once', async () => {
    const s = await readInstancePolicy({ env: { RPA_POLICY_FILE: file('{"version":1}'), RPA_POLICY: '{"version":1}' } });
    expect(reasonOf(s)).toContain('both RPA_POLICY_FILE and RPA_POLICY are set');
  });

  it('refuses a variable that is set but empty', async () => {
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: '' } }))).toContain('RPA_POLICY_FILE is set but empty');
    expect(reasonOf(await inline(''))).toContain('it is empty');
    expect(reasonOf(await inline(' \n'))).toContain('it is empty');
  });

  it('refuses a relative path', async () => {
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: 'policy.json' } }))).toContain('RPA_POLICY_FILE must be an absolute path');
  });

  it('refuses a missing file, naming the path, and a directory', async () => {
    const missing = join(dir, 'missing.json');
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: missing } }))).toBe(
      `The instance policy in ${missing} (RPA_POLICY_FILE) is not valid: there is no file at that path. Nothing runs until it is fixed.`,
    );
    const sub = join(dir, 'a-directory');
    mkdirSync(sub);
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: sub } }))).toContain('it is not a regular file');
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without waiting for a writer (POSIX only: the ubuntu CI job runs it)', async () => {
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: fifo } }))).toContain('it is not a regular file');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a file n8n may not read (not as root or on Windows: the ubuntu CI job runs it as a user)', async () => {
    const path = file('{"version":1}');
    chmodSync(path, 0o000);
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: path } }))).toContain('n8n may not read the file');
  });

  it.skipIf(process.platform === 'win32')('follows a symbolic link to the file, and refuses a link to nothing (POSIX only: the ubuntu CI job runs it)', async () => {
    const link = join(dir, 'link.json');
    symlinkSync(file('{"version":1}'), link);
    expect((await readInstancePolicy({ env: { RPA_POLICY_FILE: link } })).state).toBe('valid');
    const dangling = join(dir, 'dangling.json');
    symlinkSync(join(dir, 'nothing-here.json'), dangling);
    expect(reasonOf(await readInstancePolicy({ env: { RPA_POLICY_FILE: dangling } }))).toContain('there is no file at that path');
  });

  it(`accepts ${MAX_POLICY_BYTES} bytes and refuses one more, from a file and inline`, async () => {
    const body = '{"version":1}';
    const fits = body + ' '.repeat(MAX_POLICY_BYTES - body.length);
    expect((await read(fits)).state).toBe('valid');
    expect((await inline(fits)).state).toBe('valid');
    expect(reasonOf(await read(`${fits} `))).toContain(`it is larger than ${MAX_POLICY_BYTES.toLocaleString('en-US')} bytes`);
    expect(reasonOf(await inline(`${fits} `))).toContain('it is larger than');
  });

  it('reads the file again on every read: an edit that keeps its size and modification time is seen', async () => {
    const path = file('{"version":1,"desktop":{"direct":true }}');
    const env = { RPA_POLICY_FILE: path };
    const first = await readInstancePolicy({ env });
    expect(policyOf(first).desktopDirect).toBe(true);
    // Through one descriptor: the same length, then the old times back.
    const fd = openSync(path, 'r+');
    try {
      const { atime, mtime } = fstatSync(fd);
      writeSync(fd, '{"version":1,"desktop":{"direct":false}}', 0);
      futimesSync(fd, atime, mtime);
    } finally {
      closeSync(fd);
    }
    const second = await readInstancePolicy({ env });
    expect(policyOf(second).desktopDirect).toBe(false);
    expect(policyHashOf(second)).not.toBe(policyHashOf(first));
  });
});

describe('instance policy: the hash', () => {
  it('is the SHA-256 of the exact bytes, the same from a file and inline', async () => {
    const text = '{\n  "version": 1\n}\n';
    const fromFile = await read(text);
    expect(policyHashOf(fromFile)).toBe(sha256(text));
    expect(policyHashOf(await inline(text))).toBe(sha256(text));
    expect(policyHashOf(await read('{"version": 1}'))).not.toBe(sha256(text));
  });

  it('is given for a valid policy only; an invalid one keeps the hash of the bytes it read', async () => {
    expect(policyHashOf({ state: 'unset' })).toBeUndefined();
    const bad = await read('{"version":2}');
    expect(policyHashOf(bad)).toBeUndefined();
    expect(bad.state === 'invalid' && bad.hash).toBe(sha256('{"version":2}'));
  });
});

describe('instance policy: strict JSON', () => {
  it('refuses a byte order mark, UTF-16 and bytes that are not UTF-8', async () => {
    expect(reasonOf(await read(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":1}')])))).toContain('byte order mark');
    expect(reasonOf(await read(Buffer.from('﻿{"version":1}', 'utf16le')))).toContain('UTF-16');
    expect(reasonOf(await read(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])))).toContain('not UTF-8');
  });

  it('refuses text after the object, and accepts whitespace after it', async () => {
    expect(reasonOf(await read('{"version":1} {}'))).toContain('more text after the policy object at line 1, column 15');
    expect(reasonOf(await read('{"version":1}x'))).toContain('more text after the policy object');
    expect((await read('{"version":1}\r\n\t \n')).state).toBe('valid');
  });

  it('refuses a duplicate key at the top level, nested, and spelled with an escape', async () => {
    expect(reasonOf(await read('{"version":1,"version":1}'))).toContain('the key "version" appears twice at the top level');
    expect(reasonOf(await read('{"version":1,"desktop":{"direct":false,"direct":true}}'))).toContain('the key "direct" appears twice in desktop');
    expect(reasonOf(await read('{"version":1,"vers\\u0069on":1}'))).toContain('the key "version" appears twice');
  });

  it('refuses what JSON does not allow, with a position', async () => {
    for (const [text, words] of [
      ["{'version':1}", 'a key in double quotes expected at line 1, column 2'],
      ['{"version":1,}', 'a key in double quotes expected'],
      ['{"version":01}', '"," or "}" expected'],
      ['{"version":1\n// comment\n}', '"," or "}" expected at line 2, column 1'],
      ['{"version":NaN}', 'an unexpected character'],
      ['{"version":"1\n"}', 'a control character inside a text'],
      ['{"version":"\\x"}', 'an escape that JSON does not have'],
      ['{"version":1', '"," or "}" expected'],
    ] as const) {
      expect(reasonOf(await read(text)), text).toContain(words);
    }
  });

  it('refuses nesting deeper than 16 levels', async () => {
    expect(reasonOf(await read(`{"version":1,"x":${'['.repeat(20)}${']'.repeat(20)}}`))).toContain('nested more than 16 deep');
  });

  it('keeps __proto__ as a key like any other: unknown, so refused', async () => {
    expect(reasonOf(await read('{"version":1,"__proto__":{"desktopDirect":false}}'))).toContain('unknown key "__proto__" at the top level');
  });
});

describe('instance policy: the schema', () => {
  it('needs "version": 1', async () => {
    expect(reasonOf(await read('{}'))).toContain('"version" is missing');
    expect(reasonOf(await read('{"version":2}'))).toContain('"version" must be the number 1');
    expect(reasonOf(await read('{"version":"1"}'))).toContain('"version" must be the number 1');
  });

  it('refuses an unknown key at every level, naming it', async () => {
    expect(reasonOf(await read('{"version":1,"sites":[]}'))).toContain('unknown key "sites" at the top level');
    expect(reasonOf(await read('{"version":1,"signing":{"trusted":[]}}'))).toContain('unknown key "trusted" in signing');
    expect(reasonOf(await read('{"version":1,"services":{"runner":[]}}'))).toContain('unknown key "runner" in services');
    expect(reasonOf(await read('{"version":1,"services":{"browser":[{"url":"wss://b:3000","pin":"x"}]}}'))).toContain('unknown key "pin" in services.browser[0]');
    expect(reasonOf(await read('{"version":1,"desktop":{"pool":"a"}}'))).toContain('unknown key "pool" in desktop');
  });

  it('refuses a wrong type for every field', async () => {
    for (const [policy, words] of [
      [[], 'it must be one JSON object'],
      [{ version: 1, signing: [] }, 'signing must be an object'],
      [{ version: 1, signing: { trustedKeys: 'x' } }, 'signing.trustedKeys must be a list'],
      [{ version: 1, signing: { trustedKeys: [1] } }, 'signing.trustedKeys[0] must be text'],
      [{ version: 1, services: [] }, 'services must be an object'],
      [{ version: 1, services: { browser: {} } }, 'services.browser must be a list'],
      [{ version: 1, services: { control: ['https://c'] } }, 'services.control[0] must be an object'],
      [{ version: 1, services: { browser: [{}] } }, 'services.browser[0] has no "url"'],
      [{ version: 1, services: { browser: [{ url: 1 }] } }, 'services.browser[0].url must be text'],
      [{ version: 1, services: { browser: [{ url: 'wss://b', fingerprints: 'x' }] } }, 'services.browser[0].fingerprints must be a list'],
      [{ version: 1, desktop: { direct: 'false' } }, 'desktop.direct must be true or false'],
      [{ version: 1, desktop: false }, 'desktop must be an object'],
    ] as const) {
      expect(reasonOf(await read(json(policy))), json(policy)).toContain(words);
    }
  });

  it('takes trusted keys as fingerprints in either case, or as Ed25519 public keys, and gives fingerprints', async () => {
    const p = policyOf(await read(json({ version: 1, signing: { trustedKeys: [A.fp.toUpperCase(), B.pem] } })));
    expect(p.trustedKeys).toEqual([A.fp, B.fp]);
  });

  it('refuses a trusted key that is not a usable public key, with the signing core\'s reason', async () => {
    const reason = reasonOf(await read(json({ version: 1, signing: { trustedKeys: [A.fp, B.pem.replace('MCowBQYDK2VwAyEA', 'MCowBQYDK2VwAyEB')] } })));
    expect(reason).toContain('signing.trustedKeys[1] is not a usable public key: This is not an Ed25519 public key');
    // A point of small order (here the identity) would verify forged signatures.
    const small = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(`01${'00'.repeat(31)}`, 'hex')]);
    const smallPem = `-----BEGIN PUBLIC KEY-----\n${small.toString('base64')}\n-----END PUBLIC KEY-----\n`;
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: [smallPem] } })))).toContain('signing.trustedKeys[0] is not a usable public key: This Ed25519 public key cannot be used');
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: ['key-a'] } })))).toContain('signing.trustedKeys[0] is neither a key fingerprint');
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: [A.fp.slice(1)] } })))).toContain('signing.trustedKeys[0] is neither a key fingerprint');
  });

  it('refuses the same trusted key twice, also once as a fingerprint and once as its public key', async () => {
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: [A.fp, A.pem] } })))).toContain('signing.trustedKeys[1] names the same key as signing.trustedKeys[0]');
  });

  it(`refuses more than ${engine.MAX_TRUSTED_KEYS} trusted keys`, async () => {
    const many = Array.from({ length: engine.MAX_TRUSTED_KEYS + 1 }, (_, n) => n.toString(16).padStart(64, '0'));
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: many } })))).toContain(`signing.trustedKeys has more than ${engine.MAX_TRUSTED_KEYS.toLocaleString('en-US')} entries`);
  });

  it('takes a service as a scheme, a host and a port, with optional certificate fingerprints', async () => {
    const pairs = FP_BROWSER.toUpperCase().match(/../g)!.join(':');
    const p = policyOf(await read(json({
      version: 1,
      services: { browser: [{ url: 'wss://Browser.Example.com:443/', fingerprints: [pairs] }, { url: 'ws://browser:3000' }], control: [{ url: 'https://control.example.com:8443' }] },
    })));
    expect(p.services).toEqual({
      browser: [{ origin: 'wss://browser.example.com', fingerprints: [FP_BROWSER] }, { origin: 'ws://browser:3000', fingerprints: [] }],
      control: [{ origin: 'https://control.example.com:8443', fingerprints: [] }],
    });
  });

  it('refuses a service address that is more than a scheme, a host and a port', async () => {
    for (const [url, words] of [
      ['browser:3000', 'it must start with ws://, wss://, http:// or https://'],
      ['ftp://browser:3000', 'it must start with ws://'],
      ['not a url', 'it is not a URL'],
      ['wss://user:pass@browser:3000', 'it must not hold a user name or password'],
      ['wss://browser:3000/?token=x', 'it must not hold a query'],
      ['wss://browser:3000/#x', 'it must not hold a query'],
      ['wss://browser:3000/playwright', 'it must be only a scheme, a host and a port, without a path'],
      ['wss://browser.:3000', 'it must name a host'],
      [`wss://${'b'.repeat(2050)}`, 'it is longer than 2048 characters'],
    ] as const) {
      expect(reasonOf(await read(json({ version: 1, services: { browser: [{ url }] } }))), url).toContain(`services.browser[0].url is not an address the node can use: ${words}`);
    }
  });

  it('refuses the same address twice, and fingerprints that are malformed, empty or repeated', async () => {
    expect(reasonOf(await read(json({ version: 1, services: { browser: [{ url: 'wss://b:443' }, { url: 'wss://B/' }] } })))).toContain('services.browser[1] names the same address as services.browser[0]');
    expect(reasonOf(await read(json({ version: 1, services: { browser: [{ url: 'wss://b', fingerprints: ['ab'] }] } })))).toContain('services.browser[0].fingerprints[0] must be a SHA-256 certificate fingerprint');
    expect(reasonOf(await read(json({ version: 1, services: { browser: [{ url: 'wss://b', fingerprints: [] }] } })))).toContain('services.browser[0].fingerprints is empty');
    expect(reasonOf(await read(json({ version: 1, services: { control: [{ url: 'https://c', fingerprints: [FP_BROWSER, FP_BROWSER.toUpperCase()] }] } })))).toContain('services.control[0].fingerprints[1] repeats');
  });

  it(`refuses more than ${MAX_SERVICES} services in a list`, async () => {
    const many = Array.from({ length: MAX_SERVICES + 1 }, (_, n) => ({ url: `wss://b${n}` }));
    expect(reasonOf(await read(json({ version: 1, services: { browser: many } })))).toContain(`services.browser has more than ${MAX_SERVICES} entries`);
  });

  it('never repeats a value from the policy in its reason, and writes nothing to the console', async () => {
    const SECRET = 'S3cr3t-Value-0042';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    try {
      const reasons = [
        reasonOf(await read(json({ version: 1, desktop: { direct: SECRET } }))),
        reasonOf(await read(json({ version: 1, signing: { trustedKeys: [SECRET] } }))),
        reasonOf(await read(json({ version: 1, services: { browser: [{ url: `wss://u:${SECRET}@b` }] } }))),
        reasonOf(await read(json({ version: 1, services: { browser: [{ url: `wss://b/?t=${SECRET}` }] } }))),
        reasonOf(await read(`{"version":1,"x":"${SECRET}" ${SECRET}}`)),
        reasonOf(await read(`{"version":1,"x":"${SECRET}"}`)),
      ];
      for (const reason of reasons) expect(reason).not.toContain(SECRET);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('instance policy: the rules', () => {
  const valid = async (policy: unknown): Promise<PolicyState> => {
    const s = await read(json({ version: 1, ...(policy as object) }));
    policyOf(s);
    return s;
  };
  const invalid: PolicyState = { state: 'invalid', reason: 'The instance policy in RPA_POLICY is not valid: it is empty. Nothing runs until it is fixed.', source: { kind: 'inline' } };
  const unset: PolicyState = { state: 'unset' };

  it('every rule refuses on an invalid policy with policy_invalid', () => {
    for (const check of [
      () => trustedKeysFor(invalid), () => requirePolicy(invalid, 'This Site Login'), () => checkDirectRunner(invalid),
      () => checkBrowserEndpoint(invalid, { mode: 'playwright', wsUrl: 'ws://browser:3000/' }), () => checkControlAddress(invalid, { url: 'https://c' }),
    ]) {
      expect(check).toThrow(PolicyInvalidError);
      expect(check).toThrow(`policy_invalid: ${invalid.state === 'invalid' ? invalid.reason : ''}`);
    }
  });

  it('trusts every candidate key without a policy or with no trusted keys, and only the listed fingerprints otherwise', async () => {
    expect(trustedKeysFor(unset)).toBe('any-candidate');
    expect(trustedKeysFor(await valid({ signing: { trustedKeys: [] } }))).toBe('any-candidate');
    expect(trustedKeysFor(await valid({}))).toBe('any-candidate');
    expect(trustedKeysFor(await valid({ signing: { trustedKeys: [A.fp, B.pem] } }))).toEqual([A.fp, B.fp]);
  });

  it('gives verification a set it refuses an untrusted signer with', async () => {
    const doc = { name: 'orders-export', version: 3, startUrl: 'https://erp-test.example.com/login', steps: [{ intent: 'Open orders', goto: 'https://erp-test.example.com/orders' }] };
    const at = Math.floor(Date.now() / 1000) - 60;
    const envelope = engine.signStatement(engine.statementFor(doc, { kid: 'key-a', instance: '', by: 'approver@example.com', at, exp: at + 86_400, ai: { repair: false, pictures: false } }), A.privateKey);
    const verify = (state: PolicyState) => engine.verifyStatement(envelope, { keys: [A.publicKey], trusted: trustedKeysFor(state) });
    expect(verify(await valid({ signing: { trustedKeys: [A.fp] } })).ok).toBe(true);
    expect(verify(await valid({ signing: { trustedKeys: [B.fp] } }))).toMatchObject({ ok: false, reason: 'key_untrusted' });
    expect(verify(unset).ok).toBe(true);
  });

  it('requirePolicy refuses without a policy and gives a valid one', async () => {
    expect(() => requirePolicy(unset, 'This Site Login')).toThrow(
      'policy_invalid: This Site Login requires an instance policy, and this n8n process has none (RPA_POLICY_FILE and RPA_POLICY are not set). Nothing ran.',
    );
    const s = await valid({});
    expect(requirePolicy(s, 'This Site Login')).toBe(s);
  });

  it('allows any browser without services.browser, and only the listed ones with it', async () => {
    const endpoint = { mode: 'playwright' as const, wsUrl: 'wss://evil.example.net:3000/' };
    expect(() => checkBrowserEndpoint(unset, endpoint)).not.toThrow();
    expect(() => checkBrowserEndpoint(unset, { mode: 'local' })).not.toThrow();
    const controlOnly = await valid({ services: { control: [] } });
    expect(() => checkBrowserEndpoint(controlOnly, endpoint)).not.toThrow();
    const s = await valid({ services: { browser: [{ url: 'wss://browser.example.com' }, { url: 'ws://browser:3000' }] } });
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'wss://BROWSER.example.com:443/' })).not.toThrow();
    expect(() => checkBrowserEndpoint(s, { mode: 'cdp', wsUrl: 'ws://browser:3000/devtools/browser/x?token=t' })).not.toThrow();
    expect(() => checkBrowserEndpoint(s, endpoint)).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, endpoint)).toThrow(
      "instance policy: the RPA Browser credential's address wss://evil.example.net:3000 is not one of the services.browser addresses this n8n instance allows.",
    );
    // Another scheme or port is another service.
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'ws://browser.example.com/' })).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'ws://browser:3001/' })).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright' })).toThrow(InstancePolicyError);
  });

  it('refuses Local Browser and every browser when services.browser is empty', async () => {
    const s = await valid({ services: { browser: [{ url: 'ws://browser:3000' }] } });
    expect(() => checkBrowserEndpoint(s, { mode: 'local' })).toThrow('instance policy: the RPA Browser credential uses Local Browser');
    const none = await valid({ services: { browser: [] } });
    expect(() => checkBrowserEndpoint(none, { mode: 'playwright', wsUrl: 'ws://browser:3000/' })).toThrow(InstancePolicyError);
  });

  it('requires the pinned certificate the policy lists for an address', async () => {
    const s = await valid({ services: { browser: [{ url: 'wss://browser.example.com:3000', fingerprints: [FP_BROWSER] }] } });
    const at = (fingerprint?: string) => () => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'wss://browser.example.com:3000', ...(fingerprint ? { fingerprint } : {}) });
    expect(at(FP_BROWSER.toUpperCase().match(/../g)!.join(':'))).not.toThrow();
    expect(at()).toThrow('must pin one of the certificate fingerprints services.browser lists for wss://browser.example.com:3000, and it pins none');
    expect(at('cd'.repeat(32))).toThrow('and it pins another');
  });

  it('allows only the listed RPA Control addresses and their CA certificates', async () => {
    expect(() => checkControlAddress(unset, { url: 'https://anywhere' })).not.toThrow();
    const s = await valid({ services: { control: [{ url: 'https://control.example.com', fingerprints: [FP_BROWSER] }] } });
    expect(() => checkControlAddress(s, { url: 'https://control.example.com/v1/connect', caFingerprint: FP_BROWSER })).not.toThrow();
    expect(() => checkControlAddress(s, { url: 'https://other.example.com', caFingerprint: FP_BROWSER })).toThrow(
      "instance policy: the RPA Control credential's address https://other.example.com is not one of the services.control addresses",
    );
    expect(() => checkControlAddress(s, { url: 'https://control.example.com' })).toThrow('and it pins none');
  });

  it('refuses a direct desktop runner only when desktop.direct is false', async () => {
    expect(() => checkDirectRunner(unset)).not.toThrow();
    const [absent, on, off] = [await valid({}), await valid({ desktop: { direct: true } }), await valid({ desktop: { direct: false } })];
    expect(() => checkDirectRunner(absent)).not.toThrow();
    expect(() => checkDirectRunner(on)).not.toThrow();
    expect(() => checkDirectRunner(off)).toThrow('instance policy: direct desktop runners are turned off on this n8n instance (desktop.direct is false)');
  });
});

describe('instance policy in the node', () => {
  beforeEach(() => vi.unstubAllEnvs());
  afterEach(() => vi.unstubAllEnvs());
  const BROWSER = { mode: 'playwright', wsUrl: 'wss://evil.example.net:3000/' };
  const STEPS = { name: 'items', version: 1, startUrl: 'https://example.com/list', steps: [{ intent: 'Open', goto: 'https://example.com/list' }] };
  const runSteps = { operation: 'runSteps', steps: STEPS, startUrl: 'https://example.com/list', requireSignedSteps: false, aiRepair: false, goal: '', options: { saveTrace: 'never' } };

  it('stops every operation before any item when the policy is set but invalid', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":1,"version":1}');
    const ctx = harness({ params: quickParams('screenshot'), items: [{ json: {} }, { json: {} }] });
    const error = await new Playwright().execute.call(ctx as never).then(() => undefined, (e: unknown) => e as Error);
    expect(error?.message).toBe('policy_invalid: The instance policy in RPA_POLICY is not valid: the key "version" appears twice at the top level (line 1, column 14). Nothing runs until it is fixed.');
  });

  it('under continue-on-fail gives every input item a policy_invalid error item on the Data output, and runs nothing', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":1,"version":1}');
    const fake = fakeEngine(() => scriptOk());
    const ctx = harness({ params: { ...runSteps, aiRepair: true }, items: [{ json: {} }, { json: {} }], continueOnFail: true, credentials: { playwrightBrowserApi: BROWSER } });
    const out = await underInstancePolicy(ctx, () => executeRunSteps(ctx, fake));
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual([]);
    expect(out[0].map((i) => i.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
    expect(out[0][0].json.error).toMatch(/^policy_invalid: The instance policy in RPA_POLICY is not valid/);
    expect((out[0][0].json.details as IDataObject).code).toBe('policy_invalid');
    expect((out[0][0].json.details as IDataObject).policyHash).toBe(sha256('{"version":1,"version":1}'));
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an RPA Browser the policy does not list before the browser is reached', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1, services: { browser: [{ url: 'ws://browser:3000' }] } }));
    const fake = fakeEngine(() => scriptOk());
    const ctx = harness({ params: quickParams('screenshot'), continueOnFail: true, credentials: { playwrightBrowserApi: BROWSER } });
    const [items] = await underInstancePolicy(ctx, () => executeQuickOp(ctx, fake, 'screenshot'));
    expect(items[0].json.message).toContain("instance policy: the RPA Browser credential's address wss://evil.example.net:3000 is not one of the services.browser addresses");
    expect(fake.calls).toHaveLength(0);
    const allowed = harness({ params: quickParams('screenshot'), continueOnFail: true, credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'ws://browser:3000/' } } });
    await underInstancePolicy(allowed, () => executeQuickOp(allowed, fake, 'screenshot'));
    expect(fake.calls).toHaveLength(1);
  });

  it('refuses a direct desktop runner with desktop.direct false before its credential is read', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1, desktop: { direct: false } }));
    const desktop = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ controlType: 'Button', automationId: 'ok' }] } } }] };
    const runDesktopTask = vi.fn();
    const fake = { ...fakeEngine(() => scriptOk()), runDesktopTask };
    const getCredentials = vi.fn();
    const ctx = harness({ params: { ...runSteps, steps: desktop }, continueOnFail: true, credentials: { rpaDesktopRunnerApi: { connectionLine: 'not read' } } });
    const read = ctx.getCredentials.bind(ctx);
    ctx.getCredentials = (async (type: string, i?: number) => {
      getCredentials(type);
      return await read(type, i);
    }) as typeof ctx.getCredentials;
    const [items] = await underInstancePolicy(ctx, () => executeRunSteps(ctx, fake));
    expect(items[0].json.message).toContain('instance policy: direct desktop runners are turned off on this n8n instance');
    expect(getCredentials).not.toHaveBeenCalledWith('rpaDesktopRunnerApi');
    expect(runDesktopTask).not.toHaveBeenCalled();
  });

  it('puts the policy hash on Run Steps Data items and on every error item, and nothing without a policy', async () => {
    const text = json({ version: 1 });
    const params = { ...runSteps, options: { ...runSteps.options } };
    const credentials = { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'ws://browser:3000/' } };
    const run = async (result: engine.TaskResult) => {
      const ctx = harness({ params, credentials, continueOnFail: true });
      return (await underInstancePolicy(ctx, () => executeRunSteps(ctx, fakeEngine(() => result))))[0][0].json;
    };
    expect((await run(scriptOk())).policyHash).toBeUndefined();
    expect((await run(taskFail('site_down', 'down'))).details).not.toHaveProperty('policyHash');
    vi.stubEnv('RPA_POLICY', text);
    expect((await run(scriptOk())).policyHash).toBe(sha256(text));
    const failed = await run(taskFail('site_down', 'down'));
    expect(Object.keys(failed).sort()).toEqual(['details', 'error', 'message']);
    expect((failed.details as IDataObject).policyHash).toBe(sha256(text));
  });

  it('reads the policy once per node execution, for every item', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1 }));
    const fake = fakeEngine(() => scriptOk());
    const ctx = harness({ params: runSteps, items: [{ json: {} }, { json: {} }], continueOnFail: true, credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'ws://browser:3000/' } } });
    const out = await underInstancePolicy(ctx, async () => {
      // Changed during the node run: the run keeps the policy it started with.
      vi.stubEnv('RPA_POLICY', '{"version":1,"services":{"browser":[]}}');
      return await executeRunSteps(ctx, fake);
    });
    expect(fake.calls).toHaveLength(2);
    expect(out[0].map((i) => i.json.policyHash)).toEqual([sha256(json({ version: 1 })), sha256(json({ version: 1 }))]);
  });
});
