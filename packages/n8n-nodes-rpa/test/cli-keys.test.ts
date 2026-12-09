// `npx n8n-nodes-rpa keys rotate|trust|retire|revoke` (setup/keys.mts): a key pair made into a new file only this user
// may read, and signing.trustedKeys of the instance policy file. Files only: nothing is sent to n8n. Each command says
// what it changed and what is still to do; no private key is ever printed or taken on the command line.
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { keyFingerprintOf } from 'n8n-rpa-engine';
import { EXIT, respond } from '../setup/cli.mjs';
import { keysCommand } from '../setup/keys.mjs';
import { newKeyPair, privateKeyParts } from '../setup/keypair.mjs';

const CLI = new URL('../dist/setup.mjs', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'rpa-keys-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => join(dir, `${++n}-${name}`);
const NOW = new Date('2026-12-03T09:00:00.000Z');

// Made here, PEM text at run time: no file holds a key block (the secret scan reads every literal).
const publicKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) as string;
const A = publicKey();
const B = publicKey();
const C = publicKey();
const fp = (pem: string) => keyFingerprintOf(pem);
const policyFile = (policy: unknown, mode = 0o640) => {
  const file = fresh('policy.json');
  writeFileSync(file, `${JSON.stringify(policy)}\n`, { mode });
  chmodSync(file, mode);
  return file;
};
const trusted = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { signing?: { trustedKeys?: string[] } }).signing?.trustedKeys;

/** Runs `keys …` in process as the command line would: the exit code, what it printed, and its envelope with --json. */
async function keys(argv: string[], env: Record<string, string> = {}) {
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
  const outcome = await keysCommand(argv, env, () => NOW);
  const code = respond(outcome.env, argv.includes('--json'), outcome.text);
  vi.restoreAllMocks();
  return { code, out, err, env: outcome.env as { ok: boolean; command: string; data?: Record<string, unknown>; error?: { code: string; message: string; fix: string; decidedBy: string } } };
}
afterEach(() => vi.restoreAllMocks());

describe('keys rotate', () => {
  it('makes a key pair: the private key only in the new file, readable by this user only; prints the Key ID, fingerprint, public key and what is left to do', async () => {
    const out = fresh('approvals.pem');
    const r = await keys(['rotate', '--out', out]);
    expect(r.code, r.err).toBe(EXIT.ok);
    const pem = readFileSync(out, 'utf8');
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const key = createPrivateKey(pem);
    expect(key.asymmetricKeyType).toBe('ed25519');
    const pub = createPublicKey(key).export({ format: 'pem', type: 'spki' }) as string;
    // The Key ID is the day and the first 6 hex characters of the fingerprint of the key made.
    const keyId = `approvals-2026-12-03-${fp(pub).slice(0, 6)}`;
    expect(r.out).toContain(`Changed: made the key pair ${keyId} (fingerprint ${fp(pub)}); its private key is in ${out}, readable by this user only. Nothing in n8n or in the policy changed.`);
    expect(r.out).toContain(`Still to do:\n  1. In n8n, RPA Step Verification → Public Keys: add Key ID ${keyId}, Use This Instance, and this public key:`);
    expect(r.out).toContain(pub.trim());
    expect(r.out).toContain(`keys trust ${fp(pub)} --policy-file <the policy file>`);
    expect(r.out).toContain(`  3. In n8n, RPA Step Signing: Key ID ${keyId}, and as Private Key the text of ${out}. Then delete that file. Approvals made from then on use the new key.\n`);
    // The last step: approve again with the new key, then retire the old one. Nothing after it.
    expect(r.out).toContain('  4. Approve the bots again with the new key (the import form), then retire the old key: npx n8n-nodes-rpa keys retire <its fingerprint>.');
    expect(r.out.trimEnd().endsWith('npx n8n-nodes-rpa keys retire <its fingerprint>.')).toBe(true);
    for (const part of privateKeyParts(pem)) expect(r.out + r.err).not.toContain(part);
    // With --json: the same, as data; never the private key.
    const json = await keys(['rotate', '--out', fresh('approvals.pem'), '--json']);
    expect(json.env).toMatchObject({ ok: true, command: 'keys rotate', data: { keyId: expect.stringMatching(/^approvals-2026-12-03-[0-9a-f]{6}$/), fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(fp(String(json.env.data?.publicKey))).toBe(json.env.data?.fingerprint);
    expect(json.env.data?.keyId).toBe(`approvals-2026-12-03-${String(json.env.data?.fingerprint).slice(0, 6)}`);
    expect(json.env.data?.keyId).not.toBe(keyId);
    for (const part of privateKeyParts(readFileSync(String(json.env.data?.privateKeyFile), 'utf8'))) expect(json.out).not.toContain(part);
  });

  it('gives two key pairs made at the same instant two Key IDs, each of letters, digits and "-" within 64 characters', () => {
    const a = newKeyPair(NOW);
    const b = newKeyPair(NOW);
    expect(a.keyId).not.toBe(b.keyId);
    for (const k of [a, b]) {
      expect(k.keyId).toBe(`approvals-2026-12-03-${k.fingerprint.slice(0, 6)}`);
      expect(k.keyId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
  });

  it('never writes over a file, needs --out, and takes no key', async () => {
    const there = fresh('there.pem');
    writeFileSync(there, 'keep me');
    const r = await keys(['rotate', '--out', there]);
    expect(r.code).toBe(EXIT.problems);
    expect(r.env.error).toMatchObject({ code: 'FILE_EXISTS', decidedBy: 'person' });
    expect(readFileSync(there, 'utf8')).toBe('keep me');
    expect((await keys(['rotate'])).env.error?.code).toBe('USAGE');
    expect((await keys(['rotate', 'some-key', '--out', fresh('x.pem')])).env.error?.code).toBe('USAGE');
    expect((await keys(['rotate', '--out', join(dir, 'no-such-folder', 'k.pem')])).env.error?.code).toBe('FILE_NOT_WRITTEN');
    expect((await keys(['rotate', '--private-key', 'x'])).env.error?.code).toBe('USAGE');
  });
});

describe('keys trust, retire and revoke: signing.trustedKeys of the instance policy file', () => {
  it('trust adds a key; the file stays a valid policy, keeps its other settings and its mode; again, nothing changes', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [fp(A)] }, maxApprovalDays: 90 });
    const r = await keys(['trust', fp(B), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(r.out).toContain(`Changed: added the key ${fp(B)} to signing.trustedKeys in ${file} (2 trusted keys now). n8n reads the policy again on the next RPA node run: no restart.`);
    expect(r.out).toContain('Still to do:\n  1. Make sure RPA Step Verification → Public Keys in n8n holds this key');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, signing: { trustedKeys: [fp(A), fp(B)] }, maxApprovalDays: 90 });
    expect(statSync(file).mode & 0o777).toBe(0o640);
    const again = await keys(['trust', fp(B).toUpperCase(), '--policy-file', file, '--json']);
    expect(again.env).toMatchObject({ ok: true, data: { changed: 'nothing: the policy lists this key already.' } });
    expect(trusted(file)).toEqual([fp(A), fp(B)]);
  });

  it('reads a policy with the ai key as the node does: a known value is kept, an unknown one leaves the file as it is', async () => {
    const file = policyFile({ version: 1, ai: 'text', signing: { trustedKeys: [fp(A)] } });
    const r = await keys(['trust', fp(B), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, ai: 'text', signing: { trustedKeys: [fp(A), fp(B)] } });
    const wrong = policyFile({ version: 1, ai: 'sometimes', signing: { trustedKeys: [fp(A)] } });
    const before = readFileSync(wrong, 'utf8');
    const refused = await keys(['trust', fp(B), '--policy-file', wrong]);
    expect(refused.code).not.toBe(EXIT.ok);
    expect(`${refused.out}${refused.err}`).toContain('ai must be one of "off", "text", "on"');
    expect(readFileSync(wrong, 'utf8')).toBe(before);
  });

  it('reads a policy with signing.required as the node does: trust and retire keep it, a wrong value leaves the file as it is', async () => {
    const file = policyFile({ version: 1, signing: { required: true, trustedKeys: [fp(A)] } });
    const r = await keys(['trust', fp(B), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [fp(A), fp(B)] } });
    const retired = await keys(['retire', fp(A), '--policy-file', file]);
    expect(retired.code, retired.err).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [fp(B)] } });
    const wrong = policyFile({ version: 1, signing: { required: 'yes', trustedKeys: [fp(A)] } });
    const before = readFileSync(wrong, 'utf8');
    const refused = await keys(['trust', fp(B), '--policy-file', wrong]);
    expect(refused.code).not.toBe(EXIT.ok);
    expect(`${refused.out}${refused.err}`).toContain('signing.required must be true or false');
    expect(readFileSync(wrong, 'utf8')).toBe(before);
  });

  it('trust adds the first key to a policy that lists none, and says that from then on only the listed keys approve', async () => {
    const file = policyFile({ version: 1, maxApprovalDays: 30 });
    const r = await keys(['trust', fp(A), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(r.out).toContain(`Changed: added the key ${fp(A)} to signing.trustedKeys in ${file} (1 trusted keys now). It is the first trusted key: from now on only approvals made with a listed key count, so bots approved with any other key stop with script_untrusted until they are approved again or that key is trusted too. n8n reads the policy again on the next RPA node run: no restart.`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, maxApprovalDays: 30, signing: { trustedKeys: [fp(A)] } });
    // A signing object without trustedKeys gets the list in it, beside what it holds.
    const off = policyFile({ version: 1, signing: { required: false } });
    expect((await keys(['trust', fp(B), '--policy-file', off])).code).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(off, 'utf8'))).toEqual({ version: 1, signing: { required: false, trustedKeys: [fp(B)] } });
  });

  it('trust fixes a policy that requires approvals and lists no trusted key, which is not valid, with one command', async () => {
    const file = policyFile({ version: 1, signing: { required: true }, desktop: { direct: false } }, 0o644);
    const r = await keys(['trust', fp(A), '--policy-file', file, '--json']);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(r.env).toMatchObject({ ok: true, command: 'keys trust', data: { fingerprint: fp(A), trustedKeys: 1 } });
    expect(String(r.env.data?.changed)).toBe(`added the key ${fp(A)} to signing.trustedKeys in ${file} (1 trusted keys now). It is the first trusted key of a policy that requires approvals, which was not valid without one: RPA nodes run under it again, and only approvals made with a listed key count. n8n reads the policy again on the next RPA node run: no restart.`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [fp(A)] }, desktop: { direct: false } });
    expect(statSync(file).mode & 0o777).toBe(0o644);
    // A policy with another problem besides is left as it is, by trust and by the others.
    const broken = policyFile({ version: 1, signing: { required: true }, ai: 'sometimes' });
    const before = readFileSync(broken, 'utf8');
    for (const sub of ['trust', 'retire', 'revoke']) {
      expect((await keys([sub, fp(A), '--policy-file', broken])).env.error, sub).toMatchObject({ code: 'POLICY_INVALID' });
    }
    expect(readFileSync(broken, 'utf8')).toBe(before);
    // retire and revoke never fix it: they say what is wrong and that nothing changed.
    const open = policyFile({ version: 1, signing: { required: true } });
    const openBefore = readFileSync(open, 'utf8');
    for (const sub of ['retire', 'revoke']) {
      const refused = await keys([sub, fp(A), '--policy-file', open]);
      expect(refused.env.error, sub).toMatchObject({ code: 'POLICY_INVALID' });
      expect(refused.env.error?.message, sub).toContain('signing.required is true and signing.trustedKeys lists no key');
      expect(refused.env.error?.message, sub).toContain('Nothing was changed.');
    }
    expect(readFileSync(open, 'utf8')).toBe(openBefore);
  });

  it('retire and revoke never take the last trusted key out of a policy that requires approvals: they say why, and nothing changes', async () => {
    const file = policyFile({ version: 1, signing: { required: true, trustedKeys: [fp(A)] } });
    const before = readFileSync(file, 'utf8');
    const retired = await keys(['retire', fp(A), '--policy-file', file]);
    expect(retired.code).toBe(EXIT.problems);
    expect(retired.env.error).toMatchObject({
      code: 'LAST_KEY', decidedBy: 'person',
      message: 'This is the only key the policy trusts, and signing.required is true, which needs at least one trusted key: without it the policy would not be valid and nothing would run. Nothing was changed.',
      fix: 'Make a new key pair and trust it first (npx n8n-nodes-rpa keys rotate, then keys trust), then run this again.',
    });
    const revoked = await keys(['revoke', fp(A), '--policy-file', file]);
    expect(revoked.code).toBe(EXIT.problems);
    expect(revoked.env.error).toMatchObject({
      code: 'LAST_KEY',
      fix: 'To end its approvals now, remove the key from RPA Step Verification → Public Keys in n8n. Make a new key pair and trust it first (npx n8n-nodes-rpa keys rotate, then keys trust), then run this again.',
    });
    expect(readFileSync(file, 'utf8')).toBe(before);
    // With a second key trusted first, the old one goes, and the policy stays valid.
    expect((await keys(['trust', fp(B), '--policy-file', file])).code).toBe(EXIT.ok);
    expect((await keys(['revoke', fp(A), '--policy-file', file])).code).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [fp(B)] } });
  });

  it('retire takes a key out, also one the policy lists as a public key; never the last key', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [A, fp(B)] } });
    const r = await keys(['retire', fp(A), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(r.out).toContain(`Changed: took the key ${fp(A)} out of signing.trustedKeys in ${file} (1 trusted keys left).`);
    expect(r.out).toContain('Bots approved with it, and not approved again since, now stop with script_untrusted until they are approved again.');
    expect(r.out).toContain('1. In n8n, remove the key from RPA Step Verification → Public Keys.');
    expect(trusted(file)).toEqual([fp(B)]);
    const last = await keys(['retire', fp(B), '--policy-file', file]);
    expect(last.code).toBe(EXIT.problems);
    expect(last.env.error).toMatchObject({ code: 'LAST_KEY', decidedBy: 'person' });
    expect(trusted(file)).toEqual([fp(B)]);
    // A key the policy does not list: nothing to take out.
    expect((await keys(['retire', fp(C), '--policy-file', file])).out).toContain('Changed: nothing: the policy does not list this key.');
    // No trusted keys listed: only RPA Step Verification can end it.
    const open = policyFile({ version: 1 });
    expect((await keys(['retire', fp(A), '--policy-file', open])).env.error).toMatchObject({ code: 'NOT_LISTED', fix: 'In n8n, remove the key from RPA Step Verification → Public Keys: that ends its approvals.' });
  });

  it('revoke takes a key out now, and says every bot approved with it stops and what to replace', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [fp(A), fp(B)] } });
    const r = await keys(['revoke', fp(A), '--policy-file', file]);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(r.out).toContain('Every bot approved with it stops with script_untrusted from now on, until it is approved again with a trusted key.');
    expect(r.out).toContain('1. In n8n, remove the key from RPA Step Verification → Public Keys now, also on every other n8n that trusts it.');
    expect(r.out).toContain('2. If RPA Step Signing holds this key, replace it at once: npx n8n-nodes-rpa keys rotate, then keys trust the new key.');
    expect(trusted(file)).toEqual([fp(B)]);
  });

  it('the policy file: --policy-file, else RPA_POLICY_FILE; a file that is not a valid policy is left as it is', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [fp(A)] } });
    expect((await keys(['trust', fp(B)], { RPA_POLICY_FILE: file })).code).toBe(EXIT.ok);
    expect(trusted(file)).toEqual([fp(A), fp(B)]);
    expect((await keys(['trust', fp(C)])).env.error?.code).toBe('USAGE');
    const bad = fresh('policy.json');
    writeFileSync(bad, '{"version": 1, "signing": {"trustedKeys": []}}');
    const r = await keys(['trust', fp(A), '--policy-file', bad]);
    expect(r.env.error).toMatchObject({ code: 'POLICY_INVALID' });
    expect(readFileSync(bad, 'utf8')).toBe('{"version": 1, "signing": {"trustedKeys": []}}');
    expect((await keys(['trust', fp(A), '--policy-file', join(dir, 'missing.json')])).env.error?.code).toBe('POLICY_NOT_READ');
  });

  it('takes a fingerprint only: a key on the command line is refused and never printed', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [fp(A)] } });
    const privatePem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    // As an option (it starts with -----) it is an unknown option; after -- it is named for what it is. Never printed.
    const asOption = await keys(['trust', privatePem, '--policy-file', file]);
    expect(asOption.env.error?.code).toBe('USAGE');
    const r = await keys(['trust', '--policy-file', file, '--', privatePem]);
    expect(r.env.error).toMatchObject({ code: 'PRIVATE_KEY', decidedBy: 'person' });
    for (const part of privateKeyParts(privatePem)) expect(r.out + r.err + asOption.out + asOption.err).not.toContain(part);
    expect((await keys(['trust', 'abc', '--policy-file', file])).env.error?.code).toBe('USAGE');
    expect((await keys(['trust', '--policy-file', file])).env.error?.code).toBe('USAGE');
    expect(trusted(file)).toEqual([fp(A)]);
  });

  it('help names every command', async () => {
    const r = await keys(['--help']);
    expect(r.code).toBe(EXIT.ok);
    for (const line of ['keys rotate --out <file>', 'keys trust <fingerprint>', 'keys retire <fingerprint>', 'keys revoke <fingerprint>']) expect(r.out).toContain(line);
    expect(r.out.replace(/\n/g, ' ')).toContain('A private key is never printed, and never taken on the command line. The last trusted key is never taken out.');
    expect((await keys(['nope'])).env.error?.code).toBe('USAGE');
  });
});

describe('keys through the built command (dist/setup.mjs), as shipped', () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [CLI, 'keys', ...args], { cwd: dir, env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

  it('rotate writes the key file where it is told and prints no private key; trust edits the file RPA_POLICY_FILE names', () => {
    const out = fresh('built.pem');
    const made = run(['rotate', '--out', out, '--json']);
    expect(made.status, made.stderr).toBe(0);
    const env = JSON.parse(made.stdout) as { ok: boolean; data: { fingerprint: string; privateKeyFile: string } };
    expect(env).toMatchObject({ ok: true, data: { privateKeyFile: out } });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    for (const part of privateKeyParts(readFileSync(out, 'utf8'))) expect(made.stdout + made.stderr).not.toContain(part);
    const file = policyFile({ version: 1, signing: { trustedKeys: [fp(A)] } });
    const trust = run(['trust', env.data.fingerprint], { RPA_POLICY_FILE: file });
    expect(trust.status, trust.stderr).toBe(0);
    expect(trust.stdout).toContain(`Changed: added the key ${env.data.fingerprint} to signing.trustedKeys in ${file}`);
    expect(trusted(file)).toEqual([fp(A), env.data.fingerprint]);
    const last = run(['retire', fp(A), '--policy-file', file]);
    expect(last.status).toBe(0);
    expect(run(['revoke', env.data.fingerprint, '--policy-file', file]).status).toBe(EXIT.problems);
  });
});
