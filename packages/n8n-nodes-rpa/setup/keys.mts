// `keys rotate|trust|retire|revoke`: the approval keys an operator manages outside n8n. rotate makes a key pair and
// writes its private key to a new file only this user may read; trust, retire and revoke change signing.trustedKeys in
// the instance policy file. Each says what it changed and what is still to do by hand in n8n: n8n's API never gives a
// credential's data back, so no command here reads or changes RPA Step Signing or RPA Step Verification. No private
// key is ever printed or taken on the command line.
//
// Each change is an audit event (key.rotate, key.trust, key.retire, key.revoke) sent to the receiver of the instance
// policy's `audit` key, signed with the key of its audit.hmacKeyFile, as the RPA node sends its own: the same policy
// file the command is given (--policy-file, or RPA_POLICY_FILE), nothing else to set. The command waits for it up to
// REQUIRED_WAIT_MS and says in one line whether it was audited. It never refuses or undoes a change for it: the change
// is made first (a revoke must never wait on a receiver), and whoever runs these commands can write the policy anyway.
import { chmodSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AI_POLICY_VALUES } from '../../engine/src/ai-setting.js';
import { KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS, MAX_TRUSTED_KEYS } from '../../engine/src/sign3.js';
import { auditTarget, directRoute } from '../nodes/Playwright/audit/direct.js';
import { AUDIT_EVENT_VERSION, REQUIRED_WAIT_MS, scrub } from '../nodes/Playwright/audit/format.js';
import { loadControlProtocol } from '../nodes/Playwright/control.js';
import { MAX_POLICY_BYTES, parseInstancePolicy, POLICY_FILE_ENV, readAuditSecret, REQUIRED_WITHOUT_TRUSTED_KEYS, type AuditPolicy, type PolicyEngine } from '../nodes/Playwright/policy.js';
import { failure, isObj, readArgs, readTextFile, usageAnswer, type Obj } from './command.mjs';
import { PROTOCOL_DIR } from './control.mjs';
import { usageError, type Outcome } from './envelope.mjs';
import { newKeyPair } from './keypair.mjs';
import { KEYS_USAGE } from './options.mjs';

const ENGINE: PolicyEngine = { keyFingerprintOf, KeyInputError, MAX_TRUSTED_KEYS, MAX_APPROVAL_DAYS, AI_POLICY_VALUES };
const FINGERPRINT = /^[0-9a-f]{64}$/i;

const answer = (command: string, data: Obj & { changed: string; next: string[] }, audited?: Audited): Outcome => ({
  env: { ok: true, command, data: audited ? { ...data, audit: audited.data } : data },
  text: [`Changed: ${data.changed}`, ...(audited ? [audited.line] : []), 'Still to do:', ...data.next.map((n, i) => `  ${i + 1}. ${n}`)].join('\n'),
});

// ---------------------------------------------------------------------------------------------------------------------
// Audit events

/** The events the key commands send, and when. docs/reference/audit-events.md has one row for each (a test holds the page to it). */
export const CLI_AUDIT_EVENTS = Object.freeze({
  'key.rotate': 'keys rotate made a key pair',
  'key.trust': 'keys trust added a key to signing.trustedKeys',
  'key.retire': 'keys retire took a key out of signing.trustedKeys',
  'key.revoke': 'keys revoke took a key out of signing.trustedKeys at once',
});
type CliAuditEvent = keyof typeof CLI_AUDIT_EVENTS;
/** The source of the command line's events. */
export const CLI_AUDIT_SOURCE = 'rpa-cli';
/** This command's instance: a random UUID per run, its events numbered from 0. */
const CLI_INSTANCE = randomUUID();
let nextSeq = 0;

/** What became of a change's event: one line for the text, and the same as data for --json. */
interface Audited {
  line: string;
  data: Obj;
}

/** Who ran the command: `operator:<user>@<computer>`, as the operating system names them. */
function operator(): string {
  const read = (get: () => string) => {
    try {
      return get() || 'unknown';
    } catch {
      return 'unknown';
    }
  };
  return `operator:${read(() => userInfo().username)}@${read(() => hostname())}`;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const notSent = (event: CliAuditEvent, why: string, reason: string, more = ''): Audited => ({
  line: `Not audited: ${why}, so no ${event} event was sent.${more}`,
  data: { event, sent: false, reason },
});

/**
 * Sends one event by the route of the policy's audit key (to the receiver, signed with the key in audit.hmacKeyFile, or
 * through RPA Control with the audit key in audit.clientKeyFile), as the node sends its own, and waits up to
 * REQUIRED_WAIT_MS for it to be accepted. Never throws, and never fails the command: the line says what happened. The
 * fields name keys by fingerprint and id, files by path, policies by hash: never a key, a key file's text or a policy's
 * content.
 */
async function sendAudit(event: CliAuditEvent, audit: AuditPolicy | undefined, fields: Obj): Promise<Audited> {
  if (!audit) return notSent(event, 'the instance policy has no audit key', 'no_audit');
  const key = await readAuditSecret(audit, () => loadControlProtocol(PROTOCOL_DIR));
  if (typeof key !== 'string') {
    return notSent(event, key.problem, 'key_not_read', ' Run this where n8n reads that key file, or record the change in the audit trail by hand.');
  }
  const body: Obj = {
    ...(scrub({ actor: operator(), outcome: 'ok', ...fields }) as Obj),
    v: AUDIT_EVENT_VERSION, id: randomUUID(), time: new Date().toISOString(), source: CLI_AUDIT_SOURCE, instance: CLI_INSTANCE, seq: nextSeq++, event,
  };
  const id = body.id as string;
  let accepted = false;
  try {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), REQUIRED_WAIT_MS);
      timer.unref?.();
    });
    const target = auditTarget(audit.url, audit.host, key, { via: audit.via, ...(audit.pins ? { pins: audit.pins } : {}) });
    accepted = await Promise.race([directRoute().send(target, body, { now: true }), late]);
    clearTimeout(timer);
  } catch {
    accepted = false;
  }
  if (accepted) return { line: `Audited: the ${event} event ${id} was accepted by ${audit.host}.`, data: { event, sent: true, accepted: true, id, host: audit.host } };
  return {
    line: `Not audited: ${audit.via === 'control' ? 'RPA Control' : 'the audit receiver'} at ${audit.host} did not accept the ${event} event within ${REQUIRED_WAIT_MS / 1000} seconds. Record the change in the audit trail by hand.`,
    data: { event, sent: true, accepted: false, id, host: audit.host },
  };
}

/** keys rotate's event: the policy is optional there (--policy-file, else RPA_POLICY_FILE), and read only for its audit key. */
async function auditRotate(given: string | undefined, env: Readonly<Record<string, string | undefined>>, key: Obj): Promise<Audited> {
  const event = 'key.rotate';
  const path = given?.trim() || env[POLICY_FILE_ENV]?.trim();
  if (!path) return notSent(event, `no instance policy was given (--policy-file, or ${POLICY_FILE_ENV})`, 'no_policy');
  const unread: Outcome = { env: { ok: true, command: 'keys rotate', data: {} } };
  const text = readTextFile(path, MAX_POLICY_BYTES, { notFile: unread, tooLarge: unread, unreadable: unread });
  if (typeof text !== 'string') return notSent(event, 'the policy file could not be read (not a file, too large, or this user may not read it)', 'policy_not_read');
  const parsed = await parseInstancePolicy(Buffer.from(text, 'utf8'), ENGINE);
  if (!parsed.ok) return notSent(event, `the policy file is not a valid instance policy (${parsed.problem})`, 'policy_invalid');
  return sendAudit(event, parsed.policy.audit, { key, policyFile: path, policyHash: sha256(text) });
}

export async function keysCommand(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env, now: () => Date = () => new Date()): Promise<Outcome> {
  const [sub] = argv;
  if (sub === 'rotate') return rotate(argv.slice(1), now(), env);
  if (sub === 'trust' || sub === 'retire' || sub === 'revoke') return editPolicy(sub, argv.slice(1), env);
  const read = readArgs('keys', argv, KEYS_USAGE);
  if ('env' in read) return read;
  if (read.values.help) return usageAnswer('keys', KEYS_USAGE);
  return usageError('keys', 'Unknown command: the keys commands are keys rotate, keys trust, keys retire and keys revoke.', KEYS_USAGE);
}

/** keys rotate --out <file>: a new key pair; the private key goes only into the new file, mode 0600. */
async function rotate(argv: string[], at: Date, env: Readonly<Record<string, string | undefined>>): Promise<Outcome> {
  const command = 'keys rotate';
  const read = readArgs(command, argv, KEYS_USAGE, { out: { type: 'string' }, 'policy-file': { type: 'string' } });
  if ('env' in read) return read;
  if (read.values.help) return usageAnswer(command, KEYS_USAGE);
  if (read.positionals.length) return usageError(command, 'keys rotate takes no key: it makes one.', KEYS_USAGE);
  const out = read.values.out?.trim();
  if (!out) return usageError(command, 'keys rotate needs --out <file>: the new file its private key is written to.', KEYS_USAGE);
  const pair = newKeyPair(at);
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
      `In n8n, RPA Step Signing: Key ID ${pair.keyId}, and as Private Key the text of ${out}. Then delete that file. Approvals made from then on use the new key.`,
      'Approve the bots again with the new key (the import form), then retire the old key: npx n8n-nodes-rpa keys retire <its fingerprint>.',
    ],
  }, await auditRotate(read.values['policy-file'], env, { id: pair.keyId, fingerprint: pair.fingerprint }));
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
  // A policy that requires approvals and lists no key has no other problem (the reader checks that last): keys trust
  // adds its first key. Every other invalid policy is left as it is.
  const firstKey = !before.ok && sub === 'trust' && before.problem === REQUIRED_WITHOUT_TRUSTED_KEYS;
  if (!before.ok && !firstKey) return failure(command, 'POLICY_INVALID', `The policy file is not a valid instance policy: ${before.problem}. Nothing was changed.`, 'Fix the file first: n8n runs nothing on it as it is.', 'person');
  const policy = JSON.parse(text) as Obj;
  const signing = isObj(policy.signing) ? policy.signing : undefined;
  const listed = Array.isArray(signing?.trustedKeys) ? (signing.trustedKeys as unknown[]) : undefined;
  const requires = signing?.required === true;
  const fingerprintOf = (entry: unknown) => (typeof entry === 'string' && FINGERPRINT.test(entry) ? entry.toLowerCase() : keyFingerprintOf(String(entry)));
  const at = listed ? listed.findIndex((entry) => fingerprintOf(entry) === fingerprint) : -1;
  const unchanged = (why: string, next: string[]): Outcome => answer(command, { changed: `nothing: ${why}`, policyFile: path, fingerprint, next });

  if (sub === 'trust') {
    if (!listed) {
      // The first key: signing.trustedKeys is made with this one key in it.
      if (signing) signing.trustedKeys = [fingerprint];
      else policy.signing = { trustedKeys: [fingerprint] };
    } else {
      if (at >= 0) return unchanged('the policy lists this key already.', ['Make sure RPA Step Verification → Public Keys in n8n holds this key.']);
      listed.push(fingerprint);
    }
  } else {
    if (!listed) {
      return failure(command, 'NOT_LISTED', 'The policy lists no trusted keys (signing.trustedKeys): every key RPA Step Verification holds is trusted, so the policy cannot take this one out. Nothing was changed.',
        `In n8n, remove the key from RPA Step Verification → Public Keys${sub === 'revoke' ? ' now' : ''}: that ends its approvals.`, 'person');
    }
    if (at < 0) return unchanged('the policy does not list this key.', [`In n8n, remove the key from RPA Step Verification → Public Keys${sub === 'revoke' ? ' now' : ''}, if it is there.`]);
    if (listed.length === 1) {
      // The list is never left empty: an empty list is not a valid policy, and with signing.required neither is none.
      const without = requires
        ? 'This is the only key the policy trusts, and signing.required is true, which needs at least one trusted key: without it the policy would not be valid and nothing would run. Nothing was changed.'
        : 'This is the only key the policy trusts: without it no approval would run. Nothing was changed.';
      const first = 'Make a new key pair and trust it first (npx n8n-nodes-rpa keys rotate, then keys trust), then run this again.';
      return failure(command, 'LAST_KEY', without,
        sub === 'revoke' ? `To end its approvals now, remove the key from RPA Step Verification → Public Keys in n8n. ${first}` : first, 'person');
    }
    listed.splice(at, 1);
  }
  const bytes = `${JSON.stringify(policy, null, 2)}\n`;
  const after = await parseInstancePolicy(Buffer.from(bytes, 'utf8'), ENGINE);
  if (!after.ok) return failure(command, 'POLICY_INVALID', `The changed policy would not be valid: ${after.problem}. Nothing was changed.`, 'Change the file by hand.', 'person');
  const written = replaceFile(path, bytes);
  if (written) return failure(command, 'POLICY_NOT_WRITTEN', `The policy file could not be written (${written}). Nothing was changed.`, 'Change the file where it comes from (for example its ConfigMap or Secret), or run this as a user who may write it.', 'person');

  const count = after.policy.trustedKeys.length;
  // The change is made: its event, under the policy as it is now.
  const audited = await sendAudit(`key.${sub}` as const, after.policy.audit, {
    key: { fingerprint }, policyFile: path, policyHash: sha256(bytes), previousPolicyHash: sha256(text), trustedKeys: count,
  });
  const takes = 'n8n reads the policy again on the next RPA node run: no restart.';
  if (sub === 'trust') {
    // The first key: until now every This Instance key of RPA Step Verification counted (or, under signing.required,
    // the policy was not valid); from now on only the keys the list names.
    const first = listed ? ''
      : firstKey ? ' It is the first trusted key of a policy that requires approvals, which was not valid without one: RPA nodes run under it again, and only approvals made with a listed key count.'
        : ' It is the first trusted key: from now on only approvals made with a listed key count, so bots approved with any other key stop with script_untrusted until they are approved again or that key is trusted too.';
    return answer(command, {
      changed: `added the key ${fingerprint} to signing.trustedKeys in ${path} (${count} trusted keys now).${first} ${takes}`, policyFile: path, fingerprint, trustedKeys: count,
      next: ['Make sure RPA Step Verification → Public Keys in n8n holds this key: a run checks approvals with the keys it holds that the policy trusts.'],
    }, audited);
  }
  const what = `took the key ${fingerprint} out of signing.trustedKeys in ${path} (${count} trusted keys left). ${takes}`;
  if (sub === 'retire') {
    return answer(command, {
      changed: `${what} Bots approved with it, and not approved again since, now stop with script_untrusted until they are approved again.`, policyFile: path, fingerprint, trustedKeys: count,
      next: ['In n8n, remove the key from RPA Step Verification → Public Keys.', 'If RPA Step Signing still holds this key, give it the new one (keys rotate): it would make approvals no run accepts.'],
    }, audited);
  }
  return answer(command, {
    changed: `${what} Every bot approved with it stops with script_untrusted from now on, until it is approved again with a trusted key.`, policyFile: path, fingerprint, trustedKeys: count,
    next: [
      'In n8n, remove the key from RPA Step Verification → Public Keys now, also on every other n8n that trusts it.',
      'If RPA Step Signing holds this key, replace it at once: npx n8n-nodes-rpa keys rotate, then keys trust the new key.',
      'Approve the stopped bots again with the new key, after reading their steps: whoever held this key could have approved steps.',
    ],
  }, audited);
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
