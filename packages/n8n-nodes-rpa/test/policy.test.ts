import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, fstatSync, futimesSync, mkdirSync, mkdtempSync, openSync, promises as fsp, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as engine from 'n8n-rpa-engine';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import {
  aiPolicyFor, approvalDaysFor, checkBrowserEndpoint, checkControlAddress, checkQueueAddress, QUEUE_LIST_MISSING, checkDirectRunner, checkFillForm, desktopEvidenceOn, checkSigningRequired, InstancePolicyError, MAX_POLICY_BYTES, MAX_SERVICES, parseInstancePolicy,
  policyHashOf, PolicyInvalidError, readInstancePolicy, requirePolicy, REQUIRED_WITHOUT_TRUSTED_KEYS, signingRequiredFor, trustedKeysFor, type PolicyState,
} from '../nodes/Playwright/policy.js';
import type { NodeContext } from '../nodes/Playwright/context.js';
import { allowedBrowser, REQUIRE_POLICY_FIELD, SECRET_CREDENTIALS, secretCredential, type SecretCredential } from '../nodes/Playwright/policy-gate.js';
import { RPA_QUEUE } from '../nodes/Playwright/control.js';

const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'rpa-policy-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());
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
    expect(policyOf(await read('{"version":1}'))).toEqual({ version: 1, trustedKeys: [], signingRequired: false, services: {}, desktopDirect: true });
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

  const LARGER = `it is larger than ${MAX_POLICY_BYTES.toLocaleString('en-US')} bytes`;
  /** `{"version":1}` padded with spaces to this many bytes. */
  const padded = (bytes: number) => '{"version":1}'.padEnd(bytes, ' ');
  /** Unknown key "x" holding "é" (2 bytes each) to exactly this many bytes: refused for the key, never for its size, when it fits. */
  const multiByte = (bytes: number) => {
    const free = bytes - '{"version":1,"x":""}'.length;
    return `{"version":1,"x":"${'é'.repeat(Math.floor(free / 2))}${free % 2 ? 'a' : ''}"}`;
  };

  it(`takes a file of ${MAX_POLICY_BYTES} bytes, and refuses a larger one by its size before reading it`, async () => {
    let reads = 0;
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle) as (...a: unknown[]) => unknown;
      (handle as { read: unknown }).read = (...a: unknown[]) => {
        reads++;
        return read(...a);
      };
      return handle;
    });
    expect((await read(padded(MAX_POLICY_BYTES))).state).toBe('valid');
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    const over = await read(padded(MAX_POLICY_BYTES + 1));
    expect(reasonOf(over)).toContain(LARGER);
    expect(reads).toBe(0);
    expect(over).not.toHaveProperty('hash');
  });

  it(`refuses a file that turns out larger than ${MAX_POLICY_BYTES} bytes while it is read`, async () => {
    // A file whose size the system does not report (as files under /proc), or that grows after it was looked at.
    const stream = (content: Buffer) => {
      let at = 0;
      vi.spyOn(fsp, 'open').mockResolvedValue({
        stat: async () => ({ isFile: () => true, size: 0 }),
        read: async (buffer: Buffer, offset: number, length: number) => {
          const n = Math.min(length, 65_536, content.length - at);
          content.copy(buffer, offset, at, at + n);
          at += n;
          return { bytesRead: n, buffer };
        },
        close: async () => undefined,
      } as never);
    };
    stream(Buffer.from(padded(MAX_POLICY_BYTES)));
    expect((await readInstancePolicy({ env: { RPA_POLICY_FILE: join(dir, 'streamed.json') } })).state).toBe('valid');
    stream(Buffer.from(padded(MAX_POLICY_BYTES + 1)));
    const over = await readInstancePolicy({ env: { RPA_POLICY_FILE: join(dir, 'streamed.json') } });
    expect(reasonOf(over)).toContain(LARGER);
    // Refused while reading, not later by the parser: no hash of bytes it did not take.
    expect(over).not.toHaveProperty('hash');
  });

  it(`counts RPA_POLICY in UTF-8 bytes: ${MAX_POLICY_BYTES} pass the size rule, one more does not`, async () => {
    const fits = multiByte(MAX_POLICY_BYTES);
    expect(Buffer.byteLength(fits)).toBe(MAX_POLICY_BYTES);
    expect(reasonOf(await inline(fits))).toContain('unknown key "x"');
    const over = multiByte(MAX_POLICY_BYTES + 1);
    expect(Buffer.byteLength(over)).toBe(MAX_POLICY_BYTES + 1);
    expect(over.length).toBeLessThan(MAX_POLICY_BYTES);
    const state = await inline(over);
    expect(reasonOf(state)).toContain(LARGER);
    expect(state).not.toHaveProperty('hash');
  });

  it(`parseInstancePolicy takes ${MAX_POLICY_BYTES} bytes and refuses one more`, async () => {
    expect((await parseInstancePolicy(Buffer.from(padded(MAX_POLICY_BYTES)), engine)).ok).toBe(true);
    expect(await parseInstancePolicy(Buffer.from(padded(MAX_POLICY_BYTES + 1)), engine)).toEqual({ ok: false, problem: LARGER });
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

  it('writes every key of a duplicate\'s path escaped and cut short', async () => {
    const newline = reasonOf(await read('{"a\\nFAKE: line":{"x":1,"x":2}}'));
    expect(newline).toContain('the key "x" appears twice in "a\\nFAKE: line"');
    expect(newline).not.toContain('\n');
    const long = reasonOf(await read(`{"${'k'.repeat(5000)}":{"x":1,"x":2}}`));
    expect(long).toContain(`in "${'k'.repeat(64)}…"`);
    expect(long.length).toBeLessThan(400);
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

  it('acceptHmacUntil is an unknown key like any other: shared-key approvals have no last day to set, since none runs', async () => {
    for (const day of ['2027-06-30', '2026-12-31']) {
      expect(reasonOf(await read(json({ version: 1, acceptHmacUntil: day }))), day).toContain('unknown key "acceptHmacUntil" at the top level');
    }
  });

  it('maxApprovalDays: a whole number of days from 1 to 3,660', async () => {
    expect(policyOf(await read(json({ version: 1, maxApprovalDays: 1 }))).maxApprovalDays).toBe(1);
    expect(policyOf(await read(json({ version: 1, maxApprovalDays: engine.MAX_APPROVAL_DAYS }))).maxApprovalDays).toBe(3660);
    for (const days of [0, -1, 3661, 1.5, '30', null, 1e300]) {
      expect(reasonOf(await read(json({ version: 1, maxApprovalDays: days }))), String(days)).toContain('maxApprovalDays must be a whole number of days from 1 to 3,660');
    }
  });

  it('ai: "off", "text" or "on", or left out; anything else makes the policy not valid, and it is part of the hash', async () => {
    for (const value of ['off', 'text', 'on'] as const) expect(policyOf(await read(json({ version: 1, ai: value }))).ai).toBe(value);
    expect(policyOf(await read(json({ version: 1 })))).not.toHaveProperty('ai');
    for (const value of ['OFF', 'none', '', true, false, 0, null, ['off'], { repair: false }]) {
      expect(reasonOf(await read(json({ version: 1, ai: value }))), JSON.stringify(value)).toContain('ai must be one of "off", "text", "on", or left out (which is "on")');
    }
    expect(policyHashOf(await read(json({ version: 1, ai: 'off' })))).not.toBe(policyHashOf(await read(json({ version: 1, ai: 'on' }))));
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
      [{ version: 1, desktop: { evidence: false } }, 'desktop.evidence must be "on" or "off", or left out (which is "on")'],
      [{ version: 1, desktop: { evidence: 'text' } }, 'desktop.evidence must be "on" or "off", or left out (which is "on")'],
      [{ version: 1, desktop: { evidence: 'OFF' } }, 'desktop.evidence must be "on" or "off", or left out (which is "on")'],
      [{ version: 1, signing: { required: 'true' } }, 'signing.required must be true or false'],
      [{ version: 1, signing: { required: 1 } }, 'signing.required must be true or false'],
      [{ version: 1, signing: { required: null } }, 'signing.required must be true or false'],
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

  it('refuses an empty list of trusted keys: leaving the key out is what accepts every key', async () => {
    expect(reasonOf(await read(json({ version: 1, signing: { trustedKeys: [] } })))).toContain('signing.trustedKeys is empty: list at least one key, or leave the key out');
    expect(policyOf(await read(json({ version: 1, signing: {} }))).trustedKeys).toEqual([]);
  });

  it('refuses a private key among the trusted keys, saying so, without repeating it', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const reason = reasonOf(await read(json({ version: 1, signing: { trustedKeys: [A.fp, pem] } })));
    expect(reason).toContain('signing.trustedKeys[1] is a private key, which must never be in this file: remove it, and replace that key pair');
    expect(reason).not.toContain(pem.split('\n')[1]);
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
      ['wss://*.example.com', 'a host cannot hold *: list each address'],
      [' wss://browser.example.com', 'it must not start or end with white space'],
      ['wss://browser.example.com\t', 'it must not start or end with white space'],
      ['wss://browser.example.com ', 'it must not start or end with white space'],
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

  it('refuses fingerprints on an address without TLS', async () => {
    for (const url of ['ws://browser:3000', 'http://browser:9222']) {
      expect(reasonOf(await read(json({ version: 1, services: { browser: [{ url, fingerprints: [FP_BROWSER] }] } }))), url).toContain(
        'services.browser[0].fingerprints need a wss:// or https:// address',
      );
    }
  });

  it('hands out a policy that cannot be changed, so the next read gives the same rules', async () => {
    const text = json({ version: 1, signing: { trustedKeys: [A.fp] }, services: { browser: [{ url: 'wss://b.example.com', fingerprints: [FP_BROWSER] }] } });
    const first = policyOf(await inline(text));
    const attempts = [
      () => (first.trustedKeys as unknown as string[]).push(B.fp),
      () => (first.services.browser as unknown as { origin: string }[]).push({ origin: 'wss://evil.example.net' }),
      () => ((first.services.browser as unknown as { origin: string }[])[0].origin = 'wss://evil.example.net'),
      () => (first.services.browser![0].fingerprints as unknown as string[]).push('cd'.repeat(32)),
      () => ((first.services as Record<string, unknown>).control = []),
      () => ((first as { desktopDirect: boolean }).desktopDirect = false),
      () => ((first as { signingRequired: boolean }).signingRequired = true),
    ];
    for (const attempt of attempts) expect(attempt).toThrow(TypeError);
    expect(policyOf(await inline(text))).toEqual({
      version: 1, trustedKeys: [A.fp], signingRequired: false, services: { browser: [{ origin: 'wss://b.example.com', fingerprints: [FP_BROWSER] }] }, desktopDirect: true,
    });
  });

  it('reads every JSON example of the instance policy page as valid', async () => {
    const page = readFileSync(new URL('../../../docs/reference/instance-policy.md', import.meta.url), 'utf8');
    const examples = [...page.matchAll(/^```json\n([\s\S]*?)^```/gm)].map((m) => m[1]);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect((await inline(example)).state, example).toBe('valid');
  });

  it(`refuses more than ${MAX_SERVICES} services in a list`, async () => {
    const many = Array.from({ length: MAX_SERVICES + 1 }, (_, n) => ({ url: `wss://b${n}` }));
    expect(reasonOf(await read(json({ version: 1, services: { browser: many } })))).toContain(`services.browser has more than ${MAX_SERVICES} entries`);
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

  it("maxApprovalDays: the policy's when set, else none (the node's default applies)", async () => {
    expect(approvalDaysFor(unset)).toBeUndefined();
    expect(approvalDaysFor(await valid({}))).toBeUndefined();
    const s = await valid({ maxApprovalDays: 90 });
    expect(approvalDaysFor(s)).toBe(90);
  });

  it("ai: the policy's when set, else none (no limit from the policy)", async () => {
    expect(aiPolicyFor(unset)).toBeUndefined();
    expect(aiPolicyFor(await valid({}))).toBeUndefined();
    expect(aiPolicyFor(await valid({ ai: 'text' }))).toBe('text');
  });

  it('signing.required: read with signing.trustedKeys; false or left out is as without it, with or without trusted keys', async () => {
    const both = await valid({ signing: { required: true, trustedKeys: [A.fp] } });
    expect(policyOf(both)).toMatchObject({ signingRequired: true, trustedKeys: [A.fp] });
    expect(trustedKeysFor(both)).toEqual([A.fp]);
    expect(policyOf(await valid({ signing: { required: false } })).signingRequired).toBe(false);
    expect(policyOf(await valid({ signing: { required: false, trustedKeys: [A.fp] } }))).toMatchObject({ signingRequired: false, trustedKeys: [A.fp] });
    expect(policyOf(await valid({ signing: {} })).signingRequired).toBe(false);
    // Without signing.required and without trustedKeys every This Instance key still counts, as the table says.
    expect(trustedKeysFor(await valid({ signing: { required: false } }))).toBe('any-candidate');
    expect(reasonOf(await read(json({ version: 1, signing: { required: true, mandatory: true, trustedKeys: [A.fp] } })))).toContain('this version of the RPA node knows "trustedKeys", "required" there');
  });

  it('signing.required: true needs at least one trusted key: without one the policy is not valid, and nothing runs on it', async () => {
    expect(REQUIRED_WITHOUT_TRUSTED_KEYS).toBe(
      'signing.required is true and signing.trustedKeys lists no key: with approvals required, the policy must name the keys that make them. Add the fingerprint of the key that approves steps: npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file>',
    );
    for (const policy of [{ version: 1, signing: { required: true } }, { version: 1, signing: { required: true }, services: { browser: [{ url: 'ws://browser:3000' }] }, desktop: { direct: false } }]) {
      const path = file(json(policy));
      const s = await readInstancePolicy({ env: { RPA_POLICY_FILE: path } });
      expect(reasonOf(s)).toBe(`The instance policy in ${path} (RPA_POLICY_FILE) is not valid: ${REQUIRED_WITHOUT_TRUSTED_KEYS}. Nothing runs until it is fixed.`);
      // Every rule refuses on it, as on any invalid policy: verification never gets 'any-candidate' from it.
      expect(() => trustedKeysFor(s)).toThrow(PolicyInvalidError);
      expect(() => signingRequiredFor(s)).toThrow(PolicyInvalidError);
      expect(() => checkSigningRequired(s, { requireSignedSteps: true, allowUnsignedWrites: false })).toThrow(PolicyInvalidError);
    }
    expect(reasonOf(await inline(json({ version: 1, signing: { required: true } })))).toBe(`The instance policy in RPA_POLICY is not valid: ${REQUIRED_WITHOUT_TRUSTED_KEYS}. Nothing runs until it is fixed.`);
    // The same from parseInstancePolicy, which the key commands and the setup command read with.
    expect(await parseInstancePolicy(Buffer.from(json({ version: 1, signing: { required: true } })), engine)).toEqual({ ok: false, problem: REQUIRED_WITHOUT_TRUSTED_KEYS });
    // Checked after every other rule: a policy with another problem reports that one.
    expect(reasonOf(await read(json({ version: 1, signing: { required: true }, ai: 'sometimes' })))).toContain('ai must be one of');
    // An empty list under signing.required is refused too, without the advice to leave the key out.
    const empty = reasonOf(await read(json({ version: 1, signing: { required: true, trustedKeys: [] } })));
    expect(empty).toContain('signing.trustedKeys is empty: list at least one key, as signing.required is true');
    expect(empty).not.toContain('leave the key out');
    // One trusted key, as a fingerprint or as a public key, is enough.
    expect(policyOf(await read(json({ version: 1, signing: { required: true, trustedKeys: [A.fp] } }))).trustedKeys).toEqual([A.fp]);
    expect(policyOf(await read(json({ version: 1, signing: { required: true, trustedKeys: [B.pem] } }))).trustedKeys).toEqual([B.fp]);
  });

  it('refuses Require Signed Steps off or Allow Unsigned Writes on only under signing.required, with what to do', async () => {
    const on = { requireSignedSteps: true, allowUnsignedWrites: false };
    const off = { requireSignedSteps: false, allowUnsignedWrites: false };
    const writes = { requireSignedSteps: true, allowUnsignedWrites: true };
    for (const s of [unset, await valid({}), await valid({ signing: { required: false } })]) {
      for (const settings of [on, off, writes]) expect(() => checkSigningRequired(s, settings)).not.toThrow();
    }
    const required = await valid({ signing: { required: true, trustedKeys: [A.fp] } });
    expect(() => checkSigningRequired(required, on)).not.toThrow();
    expect(() => checkSigningRequired(required, off)).toThrow(InstancePolicyError);
    expect(() => checkSigningRequired(required, off)).toThrow(
      'instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Require Signed Steps is off on this node. Turn on Require Signed Steps on this node, or have an administrator change the instance policy.',
    );
    expect(() => checkSigningRequired(required, writes)).toThrow(
      "instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Allow Unsigned Writes is on in this node's Options. Turn off Allow Unsigned Writes on this node, or have an administrator change the instance policy.",
    );
    expect(() => checkSigningRequired(required, { requireSignedSteps: false, allowUnsignedWrites: true })).toThrow('Require Signed Steps is off on this node');
  });

  it('signing.required refuses Fill and Submit Form, and says whether it is set', async () => {
    const required = await valid({ signing: { required: true, trustedKeys: [A.fp] } });
    for (const s of [unset, await valid({}), await valid({ signing: { required: false } })]) {
      expect(signingRequiredFor(s)).toBe(false);
      expect(() => checkFillForm(s)).not.toThrow();
    }
    expect(signingRequiredFor(required)).toBe(true);
    expect(() => checkFillForm(required)).toThrow(InstancePolicyError);
    expect(() => checkFillForm(required)).toThrow(
      "instance policy: signing.required is true on this n8n instance, so it runs only approved steps, and Fill and Submit Form would submit a form with steps nobody approved. Put the form's steps into Run Steps and have them approved, or have an administrator change the instance policy.",
    );
  });

  it('every rule refuses on an invalid policy with policy_invalid', () => {
    for (const check of [
      () => checkFillForm(invalid), () => signingRequiredFor(invalid),
      () => checkSigningRequired(invalid, { requireSignedSteps: true, allowUnsignedWrites: false }),
      () => trustedKeysFor(invalid), () => approvalDaysFor(invalid), () => aiPolicyFor(invalid), () => requirePolicy(invalid, 'This Site Login'), () => checkDirectRunner(invalid), () => desktopEvidenceOn(invalid),
      () => checkBrowserEndpoint(invalid, { mode: 'playwright', wsUrl: 'ws://browser:3000/' }), () => checkControlAddress(invalid, { url: 'https://c' }),
      () => checkQueueAddress(invalid, { url: 'https://q' }),
    ]) {
      expect(check).toThrow(PolicyInvalidError);
      expect(check).toThrow(`policy_invalid: ${invalid.state === 'invalid' ? invalid.reason : ''}`);
    }
  });

  it('trusts every candidate key without a policy or without signing.trustedKeys, and only the listed fingerprints otherwise', async () => {
    expect(trustedKeysFor(unset)).toBe('any-candidate');
    expect(trustedKeysFor(await valid({ signing: {} }))).toBe('any-candidate');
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
    // Under signing.required the same: the key that signed must be listed, whatever keys verification is handed.
    expect(verify(await valid({ signing: { required: true, trustedKeys: [B.fp] } }))).toMatchObject({ ok: false, reason: 'key_untrusted' });
    expect(verify(await valid({ signing: { required: true, trustedKeys: [A.fp] } })).ok).toBe(true);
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
    expect(() => checkBrowserEndpoint(s, { mode: 'cdp', wsUrl: 'ws://browser:3000/devtools/browser/x' })).not.toThrow();
    expect(() => checkBrowserEndpoint(s, endpoint)).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, endpoint)).toThrow(
      "instance policy: the RPA Browser credential's address wss://evil.example.net:3000 is not one of the services.browser addresses this n8n instance allows.",
    );
    // Another scheme or port is another service.
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'ws://browser.example.com/' })).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'ws://browser:3001/' })).toThrow(InstancePolicyError);
    // An address that only starts like a listed one is another service.
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'ws://browser:30001/' })).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl: 'wss://browser.example.com.evil.net/' })).toThrow(InstancePolicyError);
    expect(() => checkBrowserEndpoint(s, { mode: 'playwright' })).toThrow(InstancePolicyError);
  });

  it('refuses a query or a fragment on a listed browser address, and only with services.browser set', async () => {
    const s = await valid({ services: { browser: [{ url: 'ws://browser:3000' }] } });
    const controlOnly = await valid({ services: { control: [] } });
    for (const wsUrl of [
      'ws://browser:3000/?launch-options={"proxy":{"server":"http://proxy.example.net:8080"}}', 'ws://browser:3000/?proxy=http://proxy.example.net:8080',
      'ws://browser:3000/?', 'ws://browser:3000/#x', 'ws://browser:3000/devtools/browser/x?token=t',
    ]) {
      expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl }), wsUrl).toThrow(
        "instance policy: the RPA Browser credential's Endpoint URL holds a query (?) or a fragment (#), and with services.browser set it may hold only a scheme, a host, a port and a path.",
      );
      expect(() => checkBrowserEndpoint(s, { mode: 'playwright', wsUrl }), wsUrl).not.toThrow('proxy.example.net');
      expect(() => checkBrowserEndpoint(unset, { mode: 'playwright', wsUrl }), wsUrl).not.toThrow();
      expect(() => checkBrowserEndpoint(controlOnly, { mode: 'playwright', wsUrl }), wsUrl).not.toThrow();
    }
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
    expect(() => checkControlAddress(s, { url: 'https://control.example.com/v1/connect', caFingerprints: [FP_BROWSER] })).not.toThrow();
    expect(() => checkControlAddress(s, { url: 'https://other.example.com', caFingerprints: [FP_BROWSER] })).toThrow(
      "instance policy: the RPA Control credential's address https://other.example.com is not one of the services.control addresses",
    );
    expect(() => checkControlAddress(s, { url: 'https://control.example.com' })).toThrow('and it pins none');
    expect(() => checkControlAddress(s, { url: 'https://control.example.com', caFingerprints: [] })).toThrow('and it pins none');
  });

  it('services.queue is read as services.control is: a list of addresses with optional fingerprints', async () => {
    const s = await valid({ services: { queue: [{ url: 'https://queue.example.com', fingerprints: [FP_BROWSER] }] } });
    expect(policyOf(s).services).toEqual({ queue: [{ origin: 'https://queue.example.com', fingerprints: [FP_BROWSER] }] });
    expect(Object.isFrozen(policyOf(s).services.queue)).toBe(true);
    expect(reasonOf(await read(json({ version: 1, services: { queue: ['https://q'] } })))).toContain('services.queue[0] must be an object');
    expect(reasonOf(await read(json({ version: 1, services: { queue: {} } })))).toContain('services.queue must be a list');
  });

  it('an RPA Queue address: services.queue decides when set; services.control set without it refuses every one; neither set, any address', async () => {
    const at = (url: string, caFingerprints?: string[]) => ({ url, ...(caFingerprints ? { caFingerprints } : {}) });
    // Neither list: any address.
    for (const s of [unset, await valid({}), await valid({ services: { browser: [{ url: 'wss://browser.example.com' }] } })]) {
      expect(() => checkQueueAddress(s, at('https://anywhere.example.com'))).not.toThrow();
    }
    // services.queue set: one of its addresses, with its pins; services.control does not widen it.
    const queue = await valid({ services: { queue: [{ url: 'https://queue.example.com' }], control: [{ url: 'https://control.example.com' }] } });
    expect(() => checkQueueAddress(queue, at('https://queue.example.com'))).not.toThrow();
    expect(() => checkQueueAddress(queue, at('https://control.example.com'))).toThrow(
      "instance policy: the RPA Queue credential's address https://control.example.com is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.",
    );
    const pinned = await valid({ services: { queue: [{ url: 'https://queue.example.com', fingerprints: [FP_BROWSER] }] } });
    expect(() => checkQueueAddress(pinned, at('https://queue.example.com', [FP_BROWSER]))).not.toThrow();
    expect(() => checkQueueAddress(pinned, at('https://queue.example.com'))).toThrow(
      'instance policy: the RPA Queue credential must pin one of the certificate fingerprints services.queue lists for https://queue.example.com, and it pins none.',
    );
    // services.queue absent and services.control set (even empty): every RPA Queue address is refused, one that
    // services.control lists too, in any scheme, with its pins or not.
    const refusal = "instance policy: the instance policy sets services.control but no services.queue, so it allows no RPA Queue address: add services.queue with RPA Queue's address to the instance policy, or ask the n8n administrator.";
    expect(`instance policy: ${QUEUE_LIST_MISSING}`).toBe(refusal);
    const control = await valid({ services: { control: [{ url: 'https://rpa.example.com', fingerprints: [FP_BROWSER] }, { url: 'wss://wss.example.com' }, { url: 'ws://localhost:8080' }] } });
    const emptyControl = await valid({ services: { control: [] } });
    for (const s of [control, emptyControl]) {
      for (const address of [at('https://rpa.example.com', [FP_BROWSER]), at('https://rpa.example.com'), at('https://wss.example.com'), at('http://localhost:8080'), at('https://queue.example.com'), at('not a url')]) {
        expect(() => checkQueueAddress(s, address), address.url).toThrow(refusal);
        expect(() => checkQueueAddress(s, address), address.url).toThrow(InstancePolicyError);
      }
    }
    // services.control's own check of an RPA Control credential is unchanged.
    expect(() => checkControlAddress(control, { url: 'https://rpa.example.com', caFingerprints: [FP_BROWSER] })).not.toThrow();
    expect(() => checkControlAddress(control, { url: 'wss://wss.example.com' })).not.toThrow();
    // An empty services.queue allows none, as an empty services.control does.
    const empty = await valid({ services: { queue: [] } });
    expect(() => checkQueueAddress(empty, at('https://queue.example.com'))).toThrow('is not one of the services.queue addresses');
    // A policy that is set but not valid allows nothing.
    expect(() => checkQueueAddress(invalid, at('https://queue.example.com'))).toThrow(PolicyInvalidError);
  });

  it('services.queue never decides an RPA Control address', async () => {
    const s = await valid({ services: { queue: [{ url: 'https://queue.example.com' }] } });
    expect(() => checkControlAddress(s, { url: 'https://control.example.com' })).not.toThrow();
    const both = await valid({ services: { queue: [{ url: 'https://control.example.com' }], control: [{ url: 'https://rpa.example.com' }] } });
    expect(() => checkControlAddress(both, { url: 'https://control.example.com' })).toThrow('is not one of the services.control addresses');
    // An install with RPA Queue and no RPA Control: "control": [] allows no RPA Control address; RPA Queue still decides by services.queue.
    const noControl = await valid({ services: { queue: [{ url: 'https://queue.example.com' }], control: [] } });
    for (const url of ['https://rpa.example.com', 'wss://rpa.example.com', 'https://queue.example.com', 'http://localhost:8080']) {
      expect(() => checkControlAddress(noControl, { url }), url).toThrow('is not one of the services.control addresses');
    }
    expect(() => checkQueueAddress(noControl, { url: 'https://queue.example.com' })).not.toThrow();
  });

  it('with pinned fingerprints, every CA certificate of the RPA Control credential must be one of them', async () => {
    const [a, b] = [selfSignedCert('ca-a').fingerprint, selfSignedCert('ca-b').fingerprint];
    const at = (pins: string[]) => valid({ services: { control: [{ url: 'https://control.example.com', fingerprints: pins }] } });
    const check = (s: PolicyState, cas: string[]) => () => checkControlAddress(s, { url: 'https://control.example.com', caFingerprints: cas });
    const onlyA = await at([a]);
    expect(check(onlyA, [a])).not.toThrow();
    const another = "instance policy: the RPA Control credential must pin one of the certificate fingerprints services.control lists for https://control.example.com, and it pins another.";
    expect(check(onlyA, [a, b])).toThrow(another);
    expect(check(onlyA, [b, a])).toThrow(another);
    expect(check(onlyA, [])).toThrow('and it pins none');
    expect(check(await at([a, b]), [a, b])).not.toThrow();
    // No pins on the address: any CA certificate the credential trusts will do.
    expect(check(await valid({ services: { control: [{ url: 'https://control.example.com' }] } }), [a, b])).not.toThrow();
  });

  it('desktop.evidence: failure evidence is on unless the policy says "off"', async () => {
    expect(desktopEvidenceOn(unset)).toBe(true);
    const [absent, on, off] = [await valid({}), await valid({ desktop: { evidence: 'on' } }), await valid({ desktop: { evidence: 'off' } })];
    expect([desktopEvidenceOn(absent), desktopEvidenceOn(on), desktopEvidenceOn(off)]).toEqual([true, true, false]);
    expect(policyOf(absent)).not.toHaveProperty('desktopEvidence');
    expect(policyOf(off).desktopEvidence).toBe('off');
  });

  it('refuses a direct desktop runner only when desktop.direct is false', async () => {
    expect(() => checkDirectRunner(unset)).not.toThrow();
    const [absent, on, off] = [await valid({}), await valid({ desktop: { direct: true } }), await valid({ desktop: { direct: false } })];
    expect(() => checkDirectRunner(absent)).not.toThrow();
    expect(() => checkDirectRunner(on)).not.toThrow();
    expect(() => checkDirectRunner(off)).toThrow('instance policy: direct desktop runners are turned off on this n8n instance (desktop.direct is false)');
  });
});

describe('Require Instance Policy: the one check before a secret credential is used', () => {
  /** Credential data that records the name of every field (but `then`, which every await of it looks up) read from it. */
  const recorded = (data: Record<string, unknown>) => {
    const reads: string[] = [];
    const proxy = new Proxy(data, { get: (t, k, r) => { if (typeof k === 'string' && k !== 'then') reads.push(k); return Reflect.get(t, k, r); } });
    return { proxy, reads };
  };
  /** A node run whose getCredentials hands out `data`; one context is one node execution (the policy is read once for it). */
  const runWith = (data: Record<string, unknown>) => {
    const getCredentials = vi.fn(async () => data);
    return { ctx: { getCredentials } as unknown as NodeContext, getCredentials };
  };
  const SECRET = 'Pw-5513-secret-value';
  const site = (requireInstancePolicy?: unknown) => recorded({ loginUrl: 'https://example.com/login', username: 'u', password: SECRET, ...(requireInstancePolicy === undefined ? {} : { requireInstancePolicy }) });
  afterEach(() => vi.unstubAllEnvs());
  const noPolicy = () => {
    vi.stubEnv('RPA_POLICY_FILE', undefined);
    vi.stubEnv('RPA_POLICY', undefined);
  };

  it('both secret credentials carry the switch, by the stored name requireInstancePolicy', () => {
    expect(SECRET_CREDENTIALS).toEqual({ playwrightSiteLoginApi: 'RPA Site Login', rpaSecretVariablesApi: 'RPA Secret Variables' });
    expect(REQUIRE_POLICY_FIELD).toBe('requireInstancePolicy');
  });

  it('switch on and no policy: policy_invalid, and nothing but the switch is read', async () => {
    noPolicy();
    for (const [type, label] of Object.entries(SECRET_CREDENTIALS) as [SecretCredential, string][]) {
      const data = site(true);
      const { ctx } = runWith(data.proxy);
      const error = await secretCredential(ctx, type, 0).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PolicyInvalidError);
      expect((error as Error).message).toBe(
        `policy_invalid: The ${label} credential has Require Instance Policy on, so it requires an instance policy, and this n8n process has none (RPA_POLICY_FILE and RPA_POLICY are not set). Nothing ran.`,
      );
      expect((error as Error).message).not.toContain(SECRET);
      expect(data.reads).toEqual(['requireInstancePolicy']);
    }
  });

  it('a switch that is not plainly off counts as on (fail closed): a leftover expression, null', async () => {
    noPolicy();
    for (const value of ['{{ false }}', 'false', null, 1]) {
      await expect(secretCredential(runWith(site(value).proxy).ctx, 'playwrightSiteLoginApi', 0), String(value)).rejects.toThrow(PolicyInvalidError);
    }
  });

  it('an invalid policy refuses before the credential is read at all', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":2}');
    const data = site(false);
    const { ctx, getCredentials } = runWith(data.proxy);
    await expect(secretCredential(ctx, 'rpaSecretVariablesApi', 0)).rejects.toThrow('policy_invalid: The instance policy in RPA_POLICY is not valid: "version" must be the number 1.');
    expect(getCredentials).not.toHaveBeenCalled();
    expect(data.reads).toEqual([]);
  });

  it('switch on with a valid policy, and switch off or absent without one: the data as n8n gave it', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":1}');
    const on = site(true);
    expect(await secretCredential(runWith(on.proxy).ctx, 'playwrightSiteLoginApi', 3)).toBe(on.proxy);
    noPolicy();
    for (const value of [false, undefined]) {
      const off = site(value);
      const { ctx, getCredentials } = runWith(off.proxy);
      expect(await secretCredential(ctx, 'playwrightSiteLoginApi', 2)).toBe(off.proxy);
      expect(getCredentials).toHaveBeenCalledWith('playwrightSiteLoginApi', 2);
    }
  });

  it('no other code of the node reads the RPA Site Login or RPA Secret Variables credential', () => {
    const nodes = fileURLToPath(new URL('../nodes', import.meta.url));
    const files = (readdirSync(nodes, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => join(nodes, f));
    const reads: string[] = [];
    for (const path of files) {
      for (const m of readFileSync(path, 'utf8').matchAll(/\.getCredentials\(\s*([^,)]+)/g)) reads.push(`${path.slice(nodes.length + 1)}: ${m[1].trim()}`);
    }
    // Every read names its credential type by a constant; the one that takes a type is the check itself. The work queue
    // operations (with List Review Items, through queueClient) and the trigger read RPA Queue's, RPA_QUEUE.credential.
    const allowed = /: (CREDENTIALS\.(browser|redis|desktopRunner|signing)|STEP_VERIFY_CREDENTIAL|RPA_CONTROL_CREDENTIAL)$/;
    const queueReads = [join('Playwright', 'operations', 'queues.ts'), join('RpaQueueTrigger', 'RpaQueueTrigger.node.ts')];
    expect(reads.filter((r) => !allowed.test(r)).sort()).toEqual([join('Playwright', 'policy-gate.ts: type'), ...queueReads.map((f) => `${f}: RPA_QUEUE.credential`)].sort());
    expect(reads.join('\n')).not.toMatch(/siteLogin|secretVariables|playwrightSiteLoginApi|rpaSecretVariablesApi/);
    // Neither file names RPA Control's credential or service: no queue request can carry an RPA Control client key.
    for (const file of [...queueReads, join('Playwright', 'operations', 'listReviewItems.ts')]) {
      expect(readFileSync(join(nodes, file), 'utf8'), file).not.toMatch(/\bRPA_CONTROL(_CREDENTIAL)?\b|rpaControlApi/);
    }
    expect(Object.isFrozen(RPA_QUEUE)).toBe(true);
    expect(RPA_QUEUE.credential).toBe('rpaQueueApi');
  });
});

describe('the policy hash on the browser endpoint', () => {
  afterEach(() => vi.unstubAllEnvs());
  const BROWSER = { mode: 'playwright', wsUrl: 'ws://browser:3000/', token: 't'.repeat(32) };

  it('a valid policy puts its hash on the endpoint the engine connects with; none without a policy', async () => {
    const text = json({ version: 1, services: { browser: [{ url: 'ws://browser:3000' }] } });
    vi.stubEnv('RPA_POLICY', text);
    expect(await allowedBrowser({}, BROWSER)).toEqual({ mode: 'playwright', wsUrl: 'ws://browser:3000/', token: 't'.repeat(32), policyHash: sha256(text) });
    await expect(allowedBrowser({}, { ...BROWSER, wsUrl: 'ws://other:3000/' })).rejects.toThrow(InstancePolicyError);
    vi.stubEnv('RPA_POLICY', undefined);
    vi.stubEnv('RPA_POLICY_FILE', undefined);
    expect(await allowedBrowser({}, BROWSER)).not.toHaveProperty('policyHash');
  });
});
