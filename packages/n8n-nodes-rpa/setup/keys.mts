// `keys rotate|trust|retire|revoke`: the approval keys an operator manages outside n8n. rotate makes a key pair and
// writes its private key to a new file only this user may read; trust, retire and revoke change signing.trustedKeys in
// the instance policy file. Each says what it changed and what is still to do by hand in n8n: n8n's API never gives a
// credential's data back, so no command here reads or changes RPA Step Signing or RPA Step Verification. No private
// key is ever printed or taken on the command line.
import { chmodSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ACCEPT_HMAC_UNTIL } from '../../engine/src/lane/trust.js';
import { KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS, MAX_TRUSTED_KEYS } from '../../engine/src/sign3.js';
import { MAX_POLICY_BYTES, parseInstancePolicy, POLICY_FILE_ENV, type PolicyEngine } from '../nodes/Playwright/policy.js';
import { failure, isObj, readArgs, readTextFile, usageAnswer, type Obj } from './command.mjs';
import { usageError, type Outcome } from './envelope.mjs';
import { keyIdFor, newKeyPair } from './keypair.mjs';
import { KEYS_USAGE } from './options.mjs';

const ENGINE: PolicyEngine = { keyFingerprintOf, KeyInputError, MAX_TRUSTED_KEYS, ACCEPT_HMAC_UNTIL, MAX_APPROVAL_DAYS };
const FINGERPRINT = /^[0-9a-f]{64}$/i;

/** What the operator must still do: always the Legacy HMAC Key sentence, last. */
const LEGACY =
  'While the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that (RPA: Approve by email, Re-sign 0.2 approvals); so does an earlier acceptHmacUntil in the policy, or Revoked Versions.';

const answer = (command: string, data: Obj & { changed: string; next: string[] }): Outcome => ({
  env: { ok: true, command, data },
  text: [`Changed: ${data.changed}`, 'Still to do:', ...data.next.map((n, i) => `  ${i + 1}. ${n}`)].join('\n'),
});

export async function keysCommand(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env, now: () => Date = () => new Date()): Promise<Outcome> {
  const [sub] = argv;
  if (sub === 'rotate') return rotate(argv.slice(1), now());
  if (sub === 'trust' || sub === 'retire' || sub === 'revoke') return editPolicy(sub, argv.slice(1), env);
  const read = readArgs('keys', argv, KEYS_USAGE);
  if ('env' in read) return read;
  if (read.values.help) return usageAnswer('keys', KEYS_USAGE);
  return usageError('keys', 'Unknown command: the keys commands are keys rotate, keys trust, keys retire and keys revoke.', KEYS_USAGE);
}

/** keys rotate --out <file>: a new key pair; the private key goes only into the new file, mode 0600. */
function rotate(argv: string[], at: Date): Outcome {
  const command = 'keys rotate';
  const read = readArgs(command, argv, KEYS_USAGE, { out: { type: 'string' } });
  if ('env' in read) return read;
  if (read.values.help) return usageAnswer(command, KEYS_USAGE);
  if (read.positionals.length) return usageError(command, 'keys rotate takes no key: it makes one.', KEYS_USAGE);
  const out = read.values.out?.trim();
  if (!out) return usageError(command, 'keys rotate needs --out <file>: the new file its private key is written to.', KEYS_USAGE);
  const pair = newKeyPair(keyIdFor(at));
  try {
    // Created only if nothing is there, readable by this user only; never written over a file.
    writeFileSync(out, pair.privateKey, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return failure(command, 'FILE_EXISTS', 'The --out file is there already: keys rotate never writes over a file.', 'Give the name of a new file.', 'person');
    return failure(command, 'FILE_NOT_WRITTEN', 'The --out file could not be written: its folder is missing, or this user may not write there.', 'Give a file in a folder this user may write to.', 'person');
  }
  return answer(command, {
    changed: `made the key pair ${pair.keyId} (fingerprint ${pair.fingerprint}); its private key is in ${out}, readable by this user only. Nothing in n8n or in the policy changed.`,
    keyId: pair.keyId,
    fingerprint: pair.fingerprint,
    publicKey: pair.publicKey,
    privateKeyFile: out,
    next: [
      `In n8n, RPA Step Verification → Public Keys: add Key ID ${pair.keyId}, Use This Instance, and this public key:\n${pair.publicKey.trim()}\n     Keep the old key there until every bot it approved is approved again.`,
      `If the instance policy lists trusted keys: npx n8n-nodes-rpa keys trust ${pair.fingerprint} --policy-file <the policy file>.`,
      `In n8n, RPA Step Signing: Key Type Ed25519, Key ID ${pair.keyId}, and as Private Key the text of ${out}. Then delete that file. Approvals made from then on use the new key.`,
      'Approve the bots again with the new key (the import form, or for 0.2 approvals the Re-sign 0.2 approvals page), then retire the old key: npx n8n-nodes-rpa keys retire <its fingerprint>.',
      LEGACY,
    ],
  });
}

/** The policy file's path: --policy-file, else RPA_POLICY_FILE (as n8n has it set). */
function policyPath(command: string, given: string | undefined, env: Readonly<Record<string, string | undefined>>): string | Outcome {
  const path = given?.trim() || env[POLICY_FILE_ENV]?.trim();
  if (!path) return usageError(command, `${command} needs the instance policy file: --policy-file <file>, or ${POLICY_FILE_ENV} set as n8n has it.`, KEYS_USAGE);
  return path;
}

/** keys trust|retire|revoke <fingerprint>: signing.trustedKeys with that key added, or taken out. */
async function editPolicy(sub: 'trust' | 'retire' | 'revoke', argv: string[], env: Readonly<Record<string, string | undefined>>): Promise<Outcome> {
  const command = `keys ${sub}`;
  const read = readArgs(command, argv, KEYS_USAGE, { 'policy-file': { type: 'string' } });
  if ('env' in read) return read;
  if (read.values.help) return usageAnswer(command, KEYS_USAGE);
  const [given, ...more] = read.positionals;
  if (!given || more.length) return usageError(command, `${command} takes one key fingerprint (64 hexadecimal digits).`, KEYS_USAGE);
  // A private key is refused before anything else is read: it must never be typed.
  if (/PRIVATE|BEGIN/.test(given)) return failure(command, 'PRIVATE_KEY', `${command} takes a key fingerprint, never a key.`, 'Give the fingerprint keys rotate or the setup command printed. If a private key was typed, replace that key pair.', 'person');
  if (!FINGERPRINT.test(given)) return usageError(command, `${command} takes a key fingerprint: 64 hexadecimal digits, as keys rotate and the setup command print it.`, KEYS_USAGE);
  const fingerprint = given.toLowerCase();
  const path = policyPath(command, read.values['policy-file'], env);
  if (typeof path !== 'string') return path;
  const notRead = (what: string): Outcome => failure(command, 'POLICY_NOT_READ', `The policy file ${what}.`, 'Give the file n8n reads as its instance policy (RPA_POLICY_FILE).', 'person');
  const text = readTextFile(path, MAX_POLICY_BYTES, { notFile: notRead('is not a file'), tooLarge: notRead('is too large'), unreadable: notRead('could not be read: no such file, or this user may not read it') });
  if (typeof text !== 'string') return text;
  const before = await parseInstancePolicy(Buffer.from(text, 'utf8'), ENGINE);
  if (!before.ok) return failure(command, 'POLICY_INVALID', `The policy file is not a valid instance policy: ${before.problem}. Nothing was changed.`, 'Fix the file first: n8n runs nothing on it as it is.', 'person');
  const policy = JSON.parse(text) as Obj;
  const signing = isObj(policy.signing) ? policy.signing : undefined;
  const listed = Array.isArray(signing?.trustedKeys) ? (signing.trustedKeys as unknown[]) : undefined;
  const fingerprintOf = (entry: unknown) => (typeof entry === 'string' && FINGERPRINT.test(entry) ? entry.toLowerCase() : keyFingerprintOf(String(entry)));
  const at = listed ? listed.findIndex((entry) => fingerprintOf(entry) === fingerprint) : -1;
  const unchanged = (why: string, next: string[]): Outcome => answer(command, { changed: `nothing: ${why}`, policyFile: path, fingerprint, next: [...next, LEGACY] });

  if (sub === 'trust') {
    if (!listed) {
      return unchanged('the policy lists no trusted keys (signing.trustedKeys), so every key RPA Step Verification holds is trusted already. Adding one would leave every other key untrusted.', [
        'Make sure RPA Step Verification → Public Keys in n8n holds this key.',
      ]);
    }
    if (at >= 0) return unchanged('the policy lists this key already.', ['Make sure RPA Step Verification → Public Keys in n8n holds this key.']);
    listed.push(fingerprint);
  } else {
    if (!listed) {
      return failure(command, 'NOT_LISTED', 'The policy lists no trusted keys (signing.trustedKeys): every key RPA Step Verification holds is trusted, so the policy cannot take this one out. Nothing was changed.',
        `In n8n, remove the key from RPA Step Verification → Public Keys${sub === 'revoke' ? ' now' : ''}: that ends its approvals.`, 'person');
    }
    if (at < 0) return unchanged('the policy does not list this key.', [`In n8n, remove the key from RPA Step Verification → Public Keys${sub === 'revoke' ? ' now' : ''}, if it is there.`]);
    if (listed.length === 1) {
      return failure(command, 'LAST_KEY', 'This is the only key the policy trusts: without it no approval would run. Nothing was changed.',
        'Make a new key pair and trust it first (npx n8n-nodes-rpa keys rotate, then keys trust), then run this again.', 'person');
    }
    listed.splice(at, 1);
  }
  const bytes = `${JSON.stringify(policy, null, 2)}\n`;
  const after = await parseInstancePolicy(Buffer.from(bytes, 'utf8'), ENGINE);
  if (!after.ok) return failure(command, 'POLICY_INVALID', `The changed policy would not be valid: ${after.problem}. Nothing was changed.`, 'Change the file by hand.', 'person');
  const written = replaceFile(path, bytes);
  if (written) return failure(command, 'POLICY_NOT_WRITTEN', `The policy file could not be written (${written}). Nothing was changed.`, 'Change the file where it comes from (for example its ConfigMap or Secret), or run this as a user who may write it.', 'person');

  const count = listed.length;
  const takes = 'n8n reads the policy again on the next RPA node run: no restart.';
  if (sub === 'trust') {
    return answer(command, {
      changed: `added the key ${fingerprint} to signing.trustedKeys in ${path} (${count} trusted keys now). ${takes}`, policyFile: path, fingerprint, trustedKeys: count,
      next: ['Make sure RPA Step Verification → Public Keys in n8n holds this key: a run checks approvals with the keys it holds that the policy trusts.', LEGACY],
    });
  }
  const what = `took the key ${fingerprint} out of signing.trustedKeys in ${path} (${count} trusted keys left). ${takes}`;
  if (sub === 'retire') {
    return answer(command, {
      changed: `${what} Bots approved with it, and not approved again since, now stop with script_untrusted until they are approved again.`, policyFile: path, fingerprint, trustedKeys: count,
      next: ['In n8n, remove the key from RPA Step Verification → Public Keys.', 'If RPA Step Signing still holds this key, give it the new one (keys rotate): it would make approvals no run accepts.', LEGACY],
    });
  }
  return answer(command, {
    changed: `${what} Every bot approved with it stops with script_untrusted from now on, until it is approved again with a trusted key.`, policyFile: path, fingerprint, trustedKeys: count,
    next: [
      'In n8n, remove the key from RPA Step Verification → Public Keys now, also on every other n8n that trusts it.',
      'If RPA Step Signing holds this key, replace it at once: npx n8n-nodes-rpa keys rotate, then keys trust the new key.',
      'Approve the stopped bots again with the new key, after reading their steps: whoever held this key could have approved steps.',
      LEGACY,
    ],
  });
}

/**
 * Writes `bytes` in place of the file at `path` (its real path, followed as n8n follows a link) in one step: a new file
 * beside it with the same mode, renamed over it. The error's code when it could not; undefined when it did.
 */
function replaceFile(path: string, bytes: string): string | undefined {
  let real: string;
  let mode: number;
  try {
    real = realpathSync(path);
    mode = statSync(real).mode & 0o777;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'unknown';
  }
  const temp = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode });
    chmodSync(temp, mode);
    renameSync(temp, real);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // Not made, or renamed already.
    }
    return (err as NodeJS.ErrnoException).code ?? 'unknown';
  }
  return undefined;
}
