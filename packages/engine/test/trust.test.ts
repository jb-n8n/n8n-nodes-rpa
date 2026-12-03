import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkDesktopTrust } from '../src/desktop/task.js';
import { ACCEPT_HMAC_UNTIL, approvalFromElsewhere, checkTrust, hasSignature, isEmptySteps, unsignedWrites, verifyApproval, type TrustInput } from '../src/lane/trust.js';
import {
  approvalRefused, hmacDeprecated, hmacNoLongerAccepted, nameMismatch, PW3_WITHOUT_VERIFY, SIGNATURE_INVALID, SIGNATURE_WITHOUT_KEY, startSiteMismatch,
  UNSIGNED_REQUIRED, UNSIGNED_WRITES, versionMismatch, versionRevoked,
} from '../src/messages.js';
import { signApproval } from '../src/proposal/proposal.js';
import { scriptHash, signScript } from '../src/sign.js';
import { signStatement, statementFor, verifySignedSteps, type StatementFields } from '../src/sign3.js';
import { parseStepPrivateKey } from '../src/step-keys.js';
import type { Script, Step } from '../src/types.js';
import { APPROVER, baselineScript, policyFor, TEST_KEY } from './helpers.js';

const site = { url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' };
const policy = policyFor(site);
/** A fixed time before ACCEPT_HMAC_UNTIL, so that the HMAC cases below do not change with the calendar. */
const NOW = new Date('2026-12-02T10:00:00Z');
const RUN = { policy, firstRun: false, now: NOW };
const WAIT: Step = { intent: 'Wait for the table', waitFor: { target: { css: 'table.results' } } };
/** No signIn, submit or download: allowed unsigned. */
const readOnly = (over: Partial<Script> = {}): Script => ({ name: 'table', version: 1, startUrl: `${site.url}/public/table`, steps: [WAIT], ...over });
const sig = (doc: unknown, siteLoginId?: string) =>
  signScript(doc, TEST_KEY, { approvedBy: APPROVER, ...(siteLoginId ? { siteLoginId } : {}) }).signature;
const signedTrust = (doc: unknown, over: Partial<TrustInput> = {}): TrustInput => ({
  required: true, signature: sig(doc), approvedBy: APPROVER, key: TEST_KEY, ...over,
});
const refused = (message: string) => ({ ok: false, code: 'script_untrusted', message });
const BAD = 'a'.repeat(64);

describe('golden trust messages', () => {
  it('are verbatim', () => {
    expect(UNSIGNED_REQUIRED).toBe('The steps are not signed, or the signature is not valid, and Require Signed Steps is on. To sign a bot again, for example after the signing key changed, open the import form, leave Bot file empty and type the bot\'s name. Its steps may also have been changed in the Data Table after they were approved: read every step on the form before you approve. Steps used without the form: sign them with Sign Steps first.');
    expect(SIGNATURE_INVALID).toBe('The signature is not valid for these steps: it does not match their name, version, start site, Site Login or approver.');
    expect(SIGNATURE_WITHOUT_KEY).toBe(
      'an HMAC signature (pw-steps/2) is present but no key to check it is attached: fill the Legacy HMAC Key of the RPA Step Verification credential, or attach the HMAC RPA Step Signing credential that approved the steps',
    );
    expect(PW3_WITHOUT_VERIFY).toBe(
      'The steps carry a key-pair approval (pw-steps/3), and no RPA Step Verification credential is attached: attach the one that holds the public key of the RPA Step Signing credential that approved them.',
    );
    expect(approvalRefused('key_untrusted')).toBe(
      'The approval of these steps is not accepted (key_untrusted): the key that approved them is not trusted on this n8n instance: its fingerprint is not in signing.trustedKeys of the instance policy.',
    );
    expect(approvalRefused('bind_mismatch')).toBe('The approval of these steps is not accepted (bind_mismatch): it is for another RPA Site Login or another n8n instance.');
    expect(approvalRefused('statement_expired')).toBe('The approval of these steps is not accepted (statement_expired): it has expired: approve the steps again.');
    expect(approvalRefused('statement_not_yet_valid')).toBe(
      "The approval of these steps is not accepted (statement_not_yet_valid): it is dated more than 5 minutes after this n8n host's clock: check the clock here and where the steps were approved.",
    );
    expect(versionRevoked('orders', 2, 3)).toBe(
      'Version 2 of "orders" is revoked (version_revoked): the RPA Step Verification credential\'s Revoked Versions lets only version 3 and later run.',
    );
    expect(hmacNoLongerAccepted('2027-06-30')).toBe(
      'The steps carry an HMAC approval (pw-steps/2), which this n8n instance accepted until 2027-06-30 (acceptHmacUntil). Approve them again with a key pair: an RPA Step Signing credential with Key Type Ed25519.',
    );
    expect(hmacDeprecated('2027-06-30')).toBe(
      'These steps run on an HMAC approval (pw-steps/2), accepted until 2027-06-30 (acceptHmacUntil). Approve them again with a key pair (an RPA Step Signing credential with Key Type Ed25519) before then.',
    );
    expect(ACCEPT_HMAC_UNTIL).toBe('2027-06-30');
    expect(UNSIGNED_WRITES).toBe('Unsigned steps cannot sign in, submit a form or download through a form. Sign them with Sign Steps, or turn on Options → Allow Unsigned Writes.');
    expect(nameMismatch('prices', 'stock')).toBe('the signed steps are named "prices", not "stock"');
    expect(versionMismatch(3, 4)).toBe('the signed steps are version 3, but Expected Version is 4');
    expect(startSiteMismatch('a.example', 'b.example')).toBe('the signed steps start on a.example, but this run starts on b.example');
  });
});

describe('checkTrust: signatures', () => {
  it('unsigned steps run when Require Signed Steps is off', () => {
    expect(checkTrust(readOnly(), { required: false }, RUN)).toEqual({ ok: true, signed: false });
  });
  it('a missing signature fails when Require Signed Steps is on', () => {
    expect(checkTrust(readOnly(), { required: true, key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
  });
  it('a wrong signature is UNSIGNED_REQUIRED when required and SIGNATURE_INVALID when not', () => {
    expect(checkTrust(readOnly(), { required: true, signature: BAD, approvedBy: APPROVER, key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
    expect(checkTrust(readOnly(), { required: false, signature: BAD, approvedBy: APPROVER, key: TEST_KEY }, RUN)).toEqual(refused(SIGNATURE_INVALID));
  });
  it('a signature without a signing key fails, even when Require Signed Steps is off', () => {
    const doc = readOnly();
    for (const key of [undefined, '', '   ']) {
      expect(checkTrust(doc, { required: false, signature: sig(doc), approvedBy: APPROVER, key }, RUN)).toEqual(refused(SIGNATURE_WITHOUT_KEY));
      expect(checkTrust(doc, { required: true, signature: sig(doc), approvedBy: APPROVER, key }, RUN)).toEqual(refused(SIGNATURE_WITHOUT_KEY));
    }
  });
  it('a valid signature passes and reports signed, whatever the toggle', () => {
    const doc = readOnly();
    expect(checkTrust(doc, signedTrust(doc), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, signedTrust(doc, { required: false }), RUN)).toEqual({ ok: true, signed: true });
  });
  it('the approver is bound', () => {
    const doc = readOnly();
    expect(checkTrust(doc, signedTrust(doc, { approvedBy: 'mallory@example.com' }), RUN)).toEqual(refused(UNSIGNED_REQUIRED));
  });
});

describe('blank trust inputs from a Data Table bootstrap item', () => {
  it('undefined, empty and whitespace signatures are absent', () => {
    for (const signature of [undefined, '', '   ']) {
      expect(hasSignature({ required: false, signature })).toBe(false);
      expect(checkTrust(readOnly(), { required: false, signature, approvedBy: '', key: '' }, RUN)).toEqual({ ok: true, signed: false });
      expect(checkTrust(readOnly(), { required: true, signature, approvedBy: '', key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
    }
  });
  it("the strings 'null' and 'undefined' are present signatures and never valid", () => {
    for (const signature of ['null', 'undefined']) {
      expect(hasSignature({ required: false, signature })).toBe(true);
      expect(checkTrust(readOnly(), { required: false, signature, approvedBy: APPROVER, key: TEST_KEY }, RUN)).toEqual(refused(SIGNATURE_INVALID));
      expect(checkTrust(readOnly(), { required: true, signature, approvedBy: APPROVER, key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
      expect(checkTrust(readOnly(), { required: false, signature }, RUN)).toEqual(refused(SIGNATURE_WITHOUT_KEY));
    }
  });
  it('isEmptySteps: only absent, blank and empty step lists are empty', () => {
    for (const raw of [undefined, null, '', '  ', [], { steps: [] }, { name: 'x', steps: [] }]) expect(isEmptySteps(raw), String(JSON.stringify(raw))).toBe(true);
    // A JSON string is parsed by the node, never by the engine: '[]' is a non-empty string here.
    for (const raw of [{}, { steps: [WAIT] }, '[]', 0, false, { name: 'x' }]) expect(isEmptySteps(raw), String(JSON.stringify(raw))).toBe(false);
  });
  it('empty steps outside a first run: UNSIGNED_REQUIRED when required, otherwise left to the shape check', () => {
    for (const raw of [undefined, null, '', '  ', [], { steps: [] }]) {
      expect(checkTrust(raw, { required: true, key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
      expect(checkTrust(raw, { required: false }, RUN)).toEqual({ ok: true, signed: false });
    }
  });
  it('{} is not empty: unsigned and not required, it passes the gate (the shape check then fails it)', () => {
    expect(isEmptySteps({})).toBe(false);
    expect(checkTrust({}, { required: false }, RUN)).toEqual({ ok: true, signed: false });
    expect(checkTrust({}, { required: true, key: TEST_KEY }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
  });
});

describe('first-run exemption', () => {
  it('a first run passes whatever the trust input says', () => {
    const first = { policy, firstRun: true };
    expect(checkTrust(undefined, { required: true }, first)).toEqual({ ok: true, signed: false });
    expect(checkTrust('', { required: true, signature: 'null' }, first)).toEqual({ ok: true, signed: false });
    expect(checkTrust({ steps: [] }, { required: true, signature: BAD, approvedBy: APPROVER, key: TEST_KEY }, first)).toEqual({ ok: true, signed: false });
  });
});

describe('unsigned writes', () => {
  const PAGE = `${site.url}/public/form`;
  const submit: Step = { intent: 'Send the form', submit: { button: { role: 'button', name: 'Send' }, path: '/public/form/submit' } };
  const viaInPaginate: Step = {
    intent: 'Export every page',
    paginate: {
      next: { text: 'Next page' }, until: 'absent', max: 3,
      each: [{ intent: 'Export this page', download: { trigger: { role: 'button', name: 'Export via POST' }, via: { path: '/public/files/export' } } }],
    },
  };
  const plainDownload: Step = { intent: 'Download the CSV', download: { trigger: { css: '#csv' } } };
  it('lists signIn, submit and download-with-via intents, paginate bodies included', () => {
    expect(unsignedWrites(baselineScript(site.url).steps)).toEqual(['Sign in']);
    expect(unsignedWrites([WAIT, submit, viaInPaginate, plainDownload])).toEqual(['Send the form', 'Export this page']);
    expect(unsignedWrites([WAIT, plainDownload])).toEqual([]);
  });
  it('unsigned steps that write are refused unless Allow Unsigned Writes is on', () => {
    for (const steps of [baselineScript(site.url).steps, [WAIT, submit], [WAIT, viaInPaginate]]) {
      const doc = readOnly({ startUrl: PAGE, steps });
      expect(checkTrust(doc, { required: false }, RUN)).toEqual(refused(UNSIGNED_WRITES));
      expect(checkTrust(doc, { required: false, allowUnsignedWrites: true }, RUN)).toEqual({ ok: true, signed: false });
    }
  });
  it('signed steps may write', () => {
    const doc = readOnly({ startUrl: PAGE, steps: [WAIT, submit] });
    expect(checkTrust(doc, signedTrust(doc), RUN)).toEqual({ ok: true, signed: true });
  });
});

describe('bound values', () => {
  it('the Site Login id is bound: signed with one id and verified with another or none, it fails', () => {
    const doc = readOnly();
    const withA: TrustInput = { required: true, signature: sig(doc, 'cred-a'), approvedBy: APPROVER, key: TEST_KEY };
    expect(checkTrust(doc, { ...withA, expect: { siteLoginId: 'cred-a' } }, RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, { ...withA, expect: { siteLoginId: 'cred-b' } }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
    expect(checkTrust(doc, withA, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
    expect(checkTrust(doc, { ...withA, required: false }, RUN)).toEqual(refused(SIGNATURE_INVALID));
    // Signed without a Site Login, verified with one: fails too.
    expect(checkTrust(doc, { ...signedTrust(doc), expect: { siteLoginId: 'cred-a' } }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
  });
  it('Name and Expected Version must equal the signed values when set', () => {
    const doc = readOnly({ name: 'prices', version: 3 });
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: 'prices', version: 3 } }), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: '' } }), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: 'stock' } }), RUN)).toEqual(refused(nameMismatch('prices', 'stock')));
    // Expected Name is trimmed like Options → Name: spaces around it never refuse, blank means unset.
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: '  prices \t' } }), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: '   ' } }), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, signedTrust(doc, { expect: { name: ' stock ' } }), RUN)).toEqual(refused(nameMismatch('prices', 'stock')));
    expect(checkTrust(doc, signedTrust(doc, { expect: { version: 4 } }), RUN)).toEqual(refused(versionMismatch(3, 4)));
  });
  it('Expected Version compares numerically; non-numeric values refuse; empty is unset', () => {
    const doc = readOnly({ name: 'prices', version: 4 });
    const withV = (version: unknown) => checkTrust(doc, signedTrust(doc, { expect: { version: version as never } }), RUN);
    expect(withV('4')).toEqual({ ok: true, signed: true });
    expect(withV('5')).toEqual(refused(versionMismatch(4, '5' as never)));
    expect(withV('abc')).toEqual(refused(versionMismatch(4, 'abc' as never)));
    for (const unset of ['', '  ', null, undefined]) expect(withV(unset)).toEqual({ ok: true, signed: true });
  });
  it('a document with valid name and version but broken steps passes the gate when signed', () => {
    const doc = { name: 'broken', version: 1, startUrl: `${site.url}/public/table`, steps: 'nope' };
    expect(checkTrust(doc, signedTrust(doc), RUN)).toEqual({ ok: true, signed: true });
  });
  it('the signed start site must be the run start site', () => {
    const doc = readOnly();
    const elsewhere = { ...policy, startUrl: 'https://example.com/login', navHosts: ['example.com', site.host] };
    expect(checkTrust(doc, signedTrust(doc), { policy: elsewhere, firstRun: false })).toEqual(refused(startSiteMismatch(site.host, 'example.com')));
  });
});

// Key pairs are made here, and their PEM text at run time: no file holds a key block (the secret scan reads every literal).
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' }) as string;
  return { privateKey: privateKey as KeyObject, pem, fp: createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('hex') };
};
const A = keyPair();
const B = keyPair();
const INSTANCE = 'instance-a1b2';
const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
/** A pw3 envelope for `doc`, signed with A unless another key is given, approved at NOW for 30 days. */
const pw3 = (doc: unknown, over: Partial<StatementFields> = {}, signer = A) => {
  const at = seconds(NOW);
  const fields: StatementFields = { kid: 'approvals-2026', siteLogin: '', instance: INSTANCE, by: APPROVER, at, exp: at + 30 * 86_400, ai: { repair: true, pictures: false }, ...over };
  return signStatement(statementFor(doc, fields), signer.privateKey);
};
/** What Run Steps gives the engine with only the verify credential: its keys, the trusted set, the instance. No HMAC key. */
const pw3Trust = (doc: unknown, over: Partial<TrustInput> = {}, envelope = pw3(doc)): TrustInput => ({
  required: true, signature: envelope, approvedBy: APPROVER, verify: { keys: [A.pem], trusted: 'any-candidate', instance: INSTANCE }, ...over,
});
const at = (iso: string) => ({ ...RUN, now: new Date(iso) });

describe('key-pair approvals (pw-steps/3)', () => {
  it('run with only the verify credential: its public keys, no HMAC key and no signing key', () => {
    const doc = readOnly();
    expect(checkTrust(doc, pw3Trust(doc), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, pw3Trust(doc, { required: false }), RUN)).toEqual({ ok: true, signed: true });
    // Every key of the verify credential counts when the policy lists none ('any-candidate').
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [B.pem, A.pem], trusted: 'any-candidate', instance: INSTANCE } }), RUN)).toEqual({ ok: true, signed: true });
    // With signing.trustedKeys: a listed key runs.
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [A.pem], trusted: [A.fp], instance: INSTANCE } }), RUN)).toEqual({ ok: true, signed: true });
  });
  it('a pw3 signature without the verify credential refuses, even with an HMAC key: it is never checked as HMAC', () => {
    const doc = readOnly();
    for (const required of [true, false]) {
      expect(checkTrust(doc, pw3Trust(doc, { required, verify: undefined }), RUN)).toEqual(refused(PW3_WITHOUT_VERIFY));
      expect(checkTrust(doc, pw3Trust(doc, { required, verify: undefined, key: TEST_KEY }), RUN)).toEqual(refused(PW3_WITHOUT_VERIFY));
    }
  });
  it('a failed pw3 check never falls back to the HMAC key, and an HMAC signature is never checked with the public keys', () => {
    const doc = readOnly();
    // Signed by B, which the verify credential does not hold: refused although a valid HMAC key is there too.
    expect(checkTrust(doc, pw3Trust(doc, { key: TEST_KEY }, pw3(doc, {}, B)), RUN)).toEqual(refused(approvalRefused('signature_invalid')));
    // An HMAC signature with only the verify credential's keys: no key to check it.
    expect(checkTrust(doc, { ...pw3Trust(doc), signature: sig(doc) }, RUN)).toEqual(refused(SIGNATURE_WITHOUT_KEY));
  });
  it('an approval whose time is over refuses (statement_expired)', () => {
    const doc = readOnly();
    const exp = seconds(NOW) + 30 * 86_400;
    expect(checkTrust(doc, pw3Trust(doc), at(new Date((exp - 1) * 1000).toISOString()))).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, pw3Trust(doc), at(new Date(exp * 1000).toISOString()))).toEqual(refused(approvalRefused('statement_expired')));
  });
  it('a version below the floor of Revoked Versions refuses (version_revoked), with a valid approval', () => {
    const v2 = readOnly({ name: 'orders', version: 2 });
    expect(checkTrust(v2, pw3Trust(v2, { revokedBelow: 3 }), RUN)).toEqual(refused(versionRevoked('orders', 2, 3)));
    expect(checkTrust(v2, pw3Trust(v2, { revokedBelow: 2 }), RUN)).toEqual({ ok: true, signed: true });
  });
  it('wrong start: steps changed to start elsewhere (steps_mismatch), or a run that starts on another site', () => {
    const doc = readOnly();
    const moved = readOnly({ startUrl: 'http://127.0.0.1:9998/public/table' });
    expect(checkTrust(moved, pw3Trust(moved, {}, pw3(doc)), RUN)).toEqual(refused(approvalRefused('steps_mismatch')));
    const elsewhere = { ...policy, startUrl: 'https://example.com/login', navHosts: ['example.com', site.host] };
    expect(checkTrust(doc, pw3Trust(doc), { policy: elsewhere, firstRun: false, now: NOW })).toEqual(refused(startSiteMismatch(site.host, 'example.com')));
  });
  it('wrong Site Login: approved for one, run with another or none (bind_mismatch)', () => {
    const doc = readOnly();
    const forA = pw3(doc, { siteLogin: 'cred-a' });
    expect(checkTrust(doc, pw3Trust(doc, { expect: { siteLoginId: 'cred-a' } }, forA), RUN)).toEqual({ ok: true, signed: true });
    expect(checkTrust(doc, pw3Trust(doc, { expect: { siteLoginId: 'cred-b' } }, forA), RUN)).toEqual(refused(approvalRefused('bind_mismatch')));
    expect(checkTrust(doc, pw3Trust(doc, {}, forA), RUN)).toEqual(refused(approvalRefused('bind_mismatch')));
  });
  it('a key whose fingerprint signing.trustedKeys does not list refuses (key_untrusted), though the verify credential holds it', () => {
    const doc = readOnly();
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [A.pem, B.pem], trusted: [B.fp], instance: INSTANCE } }), RUN)).toEqual(refused(approvalRefused('key_untrusted')));
  });
  it('an approval bound to another n8n instance refuses (bind_mismatch)', () => {
    const doc = readOnly();
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [A.pem], trusted: 'any-candidate', instance: 'instance-other' } }), RUN)).toEqual(refused(approvalRefused('bind_mismatch')));
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [A.pem], trusted: 'any-candidate', instance: '' } }), RUN)).toEqual(refused(approvalRefused('bind_mismatch')));
  });
  it('an approval dated more than 5 minutes ahead refuses (statement_not_yet_valid)', () => {
    const doc = readOnly();
    const ahead = seconds(NOW) + 301;
    expect(checkTrust(doc, pw3Trust(doc, {}, pw3(doc, { at: ahead, exp: ahead + 86_400 })), RUN)).toEqual(refused(approvalRefused('statement_not_yet_valid')));
    const skew = seconds(NOW) + 300;
    expect(checkTrust(doc, pw3Trust(doc, {}, pw3(doc, { at: skew, exp: skew + 86_400 })), RUN)).toEqual({ ok: true, signed: true });
  });
  it('anything unparsable refuses before a step runs', () => {
    const doc = readOnly();
    const good = pw3(doc);
    for (const envelope of ['pw3.', 'pw3.approvals-2026.x.y', `${good}A`, good.replace('pw3.approvals-2026.', 'pw3.other.')]) {
      const r = checkTrust(doc, pw3Trust(doc, {}, envelope), RUN);
      expect(r.ok, envelope.slice(0, 40)).toBe(false);
    }
    expect(checkTrust(doc, pw3Trust(doc, {}, 'pw3.'), RUN)).toEqual(refused(approvalRefused('envelope_malformed')));
    // A verify credential whose keys cannot be read: no key verifies.
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: ['not a key'], trusted: 'any-candidate', instance: INSTANCE } }), RUN)).toEqual(refused(approvalRefused('signature_invalid')));
    // A bad trusted list or a bad clock.
    expect(checkTrust(doc, pw3Trust(doc, { verify: { keys: [A.pem], trusted: ['nope'], instance: INSTANCE } }), RUN)).toEqual(refused(approvalRefused('invalid_argument')));
    expect(verifyApproval(doc, pw3Trust(doc), new Date(Number.NaN))).toEqual(refused(approvalRefused('invalid_argument')));
  });
  it('Expected Name and Expected Version still apply after the approval', () => {
    const doc = readOnly({ name: 'prices', version: 3 });
    expect(checkTrust(doc, pw3Trust(doc, { expect: { name: 'stock' } }), RUN)).toEqual(refused(nameMismatch('prices', 'stock')));
    expect(checkTrust(doc, pw3Trust(doc, { expect: { version: 4 } }), RUN)).toEqual(refused(versionMismatch(3, 4)));
  });
  it('a 0.2 approval re-signed with a key pair says migratedFrom pw-steps/2 and runs as any key-pair approval; an HMAC key cannot carry it', () => {
    const doc = readOnly();
    const key = parseStepPrivateKey(A.privateKey.export({ format: 'pem', type: 'pkcs8' }), 'Private Key');
    const signer = { kid: 'approvals-2026', key, instance: INSTANCE, days: 30, ai: { repair: true, pictures: false } };
    const { hash, signature } = signApproval(doc, signer, { approvedBy: APPROVER, at: NOW, migratedFrom: 'pw-steps/2' });
    expect(hash).toBe(scriptHash(doc));
    const checked = verifySignedSteps(doc, signature, { keys: [A.pem], trusted: 'any-candidate', siteLogin: '', instance: INSTANCE, now: NOW });
    expect(checked.ok && checked.statement).toMatchObject({ migratedFrom: 'pw-steps/2', by: APPROVER, at: seconds(NOW) });
    expect(checkTrust(doc, pw3Trust(doc, {}, signature), RUN)).toEqual({ ok: true, signed: true });
    // Without it, no migratedFrom in the statement.
    const plain = verifySignedSteps(doc, signApproval(doc, signer, { approvedBy: APPROVER, at: NOW }).signature, { keys: [A.pem], trusted: 'any-candidate', siteLogin: '', instance: INSTANCE, now: NOW });
    expect(plain.ok && plain.statement).not.toHaveProperty('migratedFrom');
    expect(() => signApproval(doc, TEST_KEY, { approvedBy: APPROVER, at: NOW, migratedFrom: 'pw-steps/2' })).toThrow('Only a key pair re-signs an HMAC (pw-steps/2) approval.');
  });
});

describe('an approval made on another n8n instance (approvalFromElsewhere)', () => {
  const OTHER = 'instance-restored-from';
  const doc = readOnly({ name: 'orders', version: 4 });
  const there = pw3(doc, { instance: OTHER, siteLogin: 'cred-old' });
  const here = (over: Partial<TrustInput> = {}, envelope = there) => pw3Trust(doc, { expect: { siteLoginId: 'cred-new' }, ...over }, envelope);

  it('one that fits in every way but its instance: its statement and the fingerprint of the key that verified it', () => {
    const found = approvalFromElsewhere(doc, here(), NOW);
    expect(found).toMatchObject({ statement: { name: 'orders', version: 4, by: APPROVER, bind: { instance: OTHER, siteLogin: 'cred-old' } }, fingerprint: A.fp });
    // It does not run here as it is.
    expect(checkTrust(doc, here(), RUN)).toEqual(refused(approvalRefused('bind_mismatch')));
    // With the trusted key listed by fingerprint too.
    expect(approvalFromElsewhere(doc, here({ verify: { keys: [A.pem], trusted: [A.fp], instance: INSTANCE } }), NOW)).toBeDefined();
  });
  it('none for anything else: bound here already, only another Site Login on this instance, an untrusted or unknown key, changed steps, expired, revoked, HMAC', () => {
    // Already for this instance: it runs as it is (or, with another Site Login here, it belongs to that Site Login).
    expect(approvalFromElsewhere(doc, here({}, pw3(doc, { siteLogin: 'cred-new' })), NOW)).toBeUndefined();
    expect(approvalFromElsewhere(doc, here({}, pw3(doc, { siteLogin: 'cred-old' })), NOW)).toBeUndefined();
    // A key this instance does not trust, or does not hold.
    expect(approvalFromElsewhere(doc, here({ verify: { keys: [A.pem, B.pem], trusted: [B.fp], instance: INSTANCE } }), NOW)).toBeUndefined();
    expect(approvalFromElsewhere(doc, here({}, pw3(doc, { instance: OTHER }, B)), NOW)).toBeUndefined();
    // One character of the steps changed.
    const changed = readOnly({ name: 'orders', version: 4, startUrl: `${site.url}/public/tablE` });
    expect(approvalFromElsewhere(changed, pw3Trust(changed, {}, there), NOW)).toBeUndefined();
    // Expired, or below Revoked Versions.
    expect(approvalFromElsewhere(doc, here(), new Date(NOW.getTime() + 31 * 86_400_000))).toBeUndefined();
    expect(approvalFromElsewhere(doc, here({ revokedBelow: 5 }), NOW)).toBeUndefined();
    expect(approvalFromElsewhere(doc, here({ revokedBelow: 4 }), NOW)).toBeDefined();
    // An HMAC approval, or no verify credential.
    expect(approvalFromElsewhere(doc, { ...here(), signature: sig(doc) }, NOW)).toBeUndefined();
    expect(approvalFromElsewhere(doc, here({ verify: undefined }), NOW)).toBeUndefined();
  });
  it('signed here again with rebound: the source approval in the statement, its AI choices, and an expiry never later than the source\'s', () => {
    const key = parseStepPrivateKey(A.privateKey.export({ format: 'pem', type: 'pkcs8' }), 'Private Key');
    const source = approvalFromElsewhere(doc, here(), NOW)!;
    const later = new Date(NOW.getTime() + 86_400_000);
    const signer = { kid: 'approvals-2026', key, instance: INSTANCE, days: 3660, ai: source.statement.ai };
    const { signature } = signApproval(doc, signer, { approvedBy: source.statement.by, siteLoginId: 'cred-new', at: later, rebound: source, notAfter: source.statement.exp });
    const checked = verifySignedSteps(doc, signature, { keys: [A.pem], trusted: 'any-candidate', siteLogin: 'cred-new', instance: INSTANCE, now: later });
    expect(checked.ok && checked.statement).toMatchObject({
      by: APPROVER, at: seconds(later), exp: source.statement.exp, bind: { siteLogin: 'cred-new', instance: INSTANCE },
      rebound: { kid: 'approvals-2026', fp: A.fp, by: APPROVER, at: seconds(NOW), start: source.statement.bind.start, siteLogin: 'cred-old', instance: OTHER },
    });
    expect(checkTrust(doc, pw3Trust(doc, { expect: { siteLoginId: 'cred-new' } }, signature), { ...RUN, now: later })).toEqual({ ok: true, signed: true });
    // A shorter maxApprovalDays here wins over the source's expiry.
    const short = signApproval(doc, { ...signer, days: 1 }, { approvedBy: APPROVER, siteLoginId: 'cred-new', at: later, rebound: source, notAfter: source.statement.exp });
    const s2 = verifySignedSteps(doc, short.signature, { keys: [A.pem], trusted: 'any-candidate', siteLogin: 'cred-new', instance: INSTANCE, now: later });
    expect(s2.ok && s2.statement.exp).toBe(seconds(later) + 86_400);
  });
});

describe('HMAC approvals (pw-steps/2) until acceptHmacUntil', () => {
  it('run through the last day of ACCEPT_HMAC_UNTIL (UTC), and refuse from the next day, however valid', () => {
    const doc = readOnly();
    expect(checkTrust(doc, signedTrust(doc), at('2027-06-30T23:59:59.999Z'))).toEqual({ ok: true, signed: true });
    for (const required of [true, false]) {
      expect(checkTrust(doc, signedTrust(doc, { required }), at('2027-07-01T00:00:00Z'))).toEqual(refused(hmacNoLongerAccepted('2027-06-30')));
    }
  });
  it('the instance policy may end them earlier, never later; a day that cannot be read ends them now', () => {
    const doc = readOnly();
    expect(checkTrust(doc, signedTrust(doc, { acceptHmacUntil: '2026-12-01' }), RUN)).toEqual(refused(hmacNoLongerAccepted('2026-12-01')));
    expect(checkTrust(doc, signedTrust(doc, { acceptHmacUntil: '2026-12-02' }), RUN)).toEqual({ ok: true, signed: true });
    for (const day of ['2027-07-01', '2099-01-01', '2026-13-01', '2026-02-30', 'soon', '']) {
      expect(checkTrust(doc, signedTrust(doc, { acceptHmacUntil: day }), RUN), day).toEqual(refused(hmacNoLongerAccepted(day)));
    }
  });
  it('a missing key refuses before the date is looked at; an invalid MAC refuses as before', () => {
    const doc = readOnly();
    expect(checkTrust(doc, signedTrust(doc, { key: undefined }), at('2028-01-01T00:00:00Z'))).toEqual(refused(SIGNATURE_WITHOUT_KEY));
    expect(checkTrust(doc, { ...signedTrust(doc), signature: BAD }, RUN)).toEqual(refused(UNSIGNED_REQUIRED));
  });
  it('Revoked Versions applies to HMAC approvals too', () => {
    const doc = readOnly({ name: 'orders', version: 2 });
    expect(checkTrust(doc, signedTrust(doc, { revokedBelow: 5 }), RUN)).toEqual(refused(versionRevoked('orders', 2, 5)));
  });
});

describe('desktop steps: the same check', () => {
  const desktop = { surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Open the order', click: { uia: { path: [{ controlType: 'DataItem', automationId: 'row1' }] } } }] };
  it('a pw3 desktop approval runs with the verify credential; the refusals are those of browser steps', () => {
    expect(checkDesktopTrust(desktop, pw3Trust(desktop), NOW)).toEqual({ ok: true, signed: true });
    expect(checkDesktopTrust(desktop, pw3Trust(desktop, { verify: undefined, key: TEST_KEY }), NOW)).toEqual(refused(PW3_WITHOUT_VERIFY));
    expect(checkDesktopTrust(desktop, pw3Trust(desktop, { revokedBelow: 3 }), NOW)).toEqual(refused(versionRevoked('erp-orders', 2, 3)));
    expect(checkDesktopTrust(desktop, pw3Trust(desktop, { verify: { keys: [A.pem], trusted: [B.fp], instance: INSTANCE } }), NOW)).toEqual(refused(approvalRefused('key_untrusted')));
    expect(checkDesktopTrust(desktop, pw3Trust(desktop, { verify: { keys: [A.pem], trusted: 'any-candidate', instance: 'instance-other' } }), NOW)).toEqual(refused(approvalRefused('bind_mismatch')));
    expect(checkDesktopTrust(desktop, pw3Trust(desktop), new Date('2027-02-01T00:00:00Z'))).toEqual(refused(approvalRefused('statement_expired')));
    const other = { ...desktop, app: { exe: 'Other.exe' } };
    expect(checkDesktopTrust(other, pw3Trust(other, {}, pw3(desktop)), NOW)).toEqual(refused(approvalRefused('steps_mismatch')));
  });
  it('HMAC desktop approvals stop after acceptHmacUntil', () => {
    const trust = { required: true, signature: sig(desktop), approvedBy: APPROVER, key: TEST_KEY };
    expect(checkDesktopTrust(desktop, trust, NOW)).toEqual({ ok: true, signed: true });
    expect(checkDesktopTrust(desktop, trust, new Date('2027-07-01T00:00:00Z'))).toEqual(refused(hmacNoLongerAccepted('2027-06-30')));
  });
});
