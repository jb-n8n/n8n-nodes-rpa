import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AI_OFF_FIRST_RUN, AI_POLICY_VALUES, effectiveAi, type AiChoice, type AiPolicy } from '../src/ai-setting.js';
import { approvalAi, type TrustInput } from '../src/lane/trust.js';
import { signScript } from '../src/sign.js';
import { signStatement, statementFor, type StatementFields } from '../src/sign3.js';
import { APPROVER, TEST_KEY as HMAC_KEY } from './helpers.js';

const BOOLS = [false, true];
const choices: AiChoice[] = BOOLS.flatMap((repair) => BOOLS.map((pictures) => ({ repair, pictures })));
const policies: (AiPolicy | undefined)[] = [undefined, ...AI_POLICY_VALUES];

describe('the effective AI setting: the strictest of the node, the approval and the instance policy', () => {
  it('every combination: repair only when all three allow it, pictures only when all three allow them and repair runs', () => {
    for (const node of choices) {
      for (const approval of [undefined, ...choices]) {
        for (const policy of policies) {
          const ai = effectiveAi({ node, ...(approval ? { approval } : {}), ...(policy ? { policy } : {}) });
          const repair = node.repair && (approval?.repair ?? true) && policy !== 'off';
          const pictures = repair && node.pictures && (approval?.pictures ?? true) && (policy === undefined || policy === 'on');
          const at = JSON.stringify({ node, approval, policy });
          expect({ at, repair: ai.repair, pictures: ai.pictures }).toEqual({ at, repair, pictures });
          // Nothing leaves without a reason, and a reason only when something is off.
          expect({ at, repairOff: ai.repairOff !== undefined }).toEqual({ at, repairOff: !repair });
          expect({ at, picturesOff: ai.picturesOff !== undefined }).toEqual({ at, picturesOff: repair && !pictures });
        }
      }
    }
  });

  it('names who said no, the instance policy first, and who can change it; no party that allowed it is named', () => {
    const on = { repair: true, pictures: true };
    const policyOff = effectiveAi({ node: on, policy: 'off' });
    expect(policyOff).toMatchObject({ repair: false, pictures: false, repairOffBy: ['policy'], picturesOffBy: ['policy'] });
    expect(policyOff.repairOff).toBe('AI repair is off: the instance policy turns AI off (ai: "off"), and only whoever keeps this n8n instance\'s policy file can change it');
    expect(policyOff.picturesOff).toBeUndefined();

    const text = effectiveAi({ node: on, policy: 'text' });
    expect(text).toMatchObject({ repair: true, pictures: false, repairOffBy: [], picturesOffBy: ['policy'] });
    expect(text.picturesOff).toBe(
      'pictures were off, so the model had the text view only: the instance policy allows AI repair from the text view only (ai: "text"), and only whoever keeps this n8n instance\'s policy file can change it',
    );
    expect(text.picturesOff).not.toContain('Show the Model Screenshots');

    const all = effectiveAi({ node: { repair: true, pictures: false }, approval: { repair: true, pictures: false }, policy: 'text' });
    expect(all.picturesOffBy).toEqual(['policy', 'approval', 'node']);
    expect(all.picturesOff).toContain('the approval of this version does not allow pictures; an approver can allow them (Pictures) when signing a new version with a key pair');
    expect(all.picturesOff).toContain("Show the Model Screenshots is off in this node's Options; the workflow's editor can turn it on");

    const approval = effectiveAi({ node: on, approval: { repair: false, pictures: true } });
    expect(approval.repairOffBy).toEqual(['approval']);
    expect(approval.repairOff).toBe('AI repair is off: the approval of this version does not allow AI repair; an approver can allow it (AI Repair) when signing a new version');
    expect(effectiveAi({ node: { repair: true, pictures: false } }).picturesOff).toBe(
      "pictures were off, so the model had the text view only: Show the Model Screenshots is off in this node's Options; the workflow's editor can turn it on",
    );
  });

  it('a policy value it does not know allows nothing, and no party ever allows more by being absent', () => {
    expect(effectiveAi({ node: { repair: true, pictures: true }, policy: 'maybe' as AiPolicy })).toMatchObject({ repair: false, pictures: false, repairOffBy: ['policy'] });
    expect(effectiveAi({ node: { repair: false, pictures: true } })).toMatchObject({ repair: false, pictures: false, repairOffBy: ['node'] });
    expect(effectiveAi({ node: { repair: true, pictures: true } })).toMatchObject({ repair: true, pictures: true, repairOffBy: [], picturesOffBy: [] });
  });

  it('the first-run refusal reads as a refusal by the instance policy', () => {
    expect(AI_OFF_FIRST_RUN.startsWith('instance policy: ai is "off"')).toBe(true);
  });
});

// Key pairs are made here at run time: no file holds a key block.
const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey as KeyObject, pem: publicKey.export({ format: 'pem', type: 'spki' }) as string };
};
const A = pair();
const B = pair();
const DOC = { name: 'items', version: 1, startUrl: 'https://example.com/list', steps: [{ intent: 'Open', goto: 'https://example.com/list' }] };

function keyPairTrust(ai: AiChoice, signer = A): TrustInput {
  const at = Math.floor(Date.now() / 1000) - 60;
  const fields: StatementFields = { kid: 'approvals', siteLogin: '', instance: 'inst-1', by: APPROVER, at, exp: at + 86_400, ai };
  return { required: true, signature: signStatement(statementFor(DOC, fields), signer.privateKey), approvedBy: APPROVER, verify: { keys: [A.pem], trusted: 'any-candidate', instance: 'inst-1' } };
}

describe("the approval's AI choices", () => {
  it("a key-pair approval gives its signed ai; one that does not verify allows nothing", () => {
    expect(approvalAi(DOC, keyPairTrust({ repair: true, pictures: false }))).toEqual({ repair: true, pictures: false });
    expect(approvalAi(DOC, keyPairTrust({ repair: false, pictures: true }))).toEqual({ repair: false, pictures: true });
    // Signed by a key the verify credential does not hold, or for other steps: the gate refuses the run, and no AI.
    expect(approvalAi(DOC, keyPairTrust({ repair: true, pictures: true }, B))).toEqual({ repair: false, pictures: false });
    expect(approvalAi({ ...DOC, version: 2 }, keyPairTrust({ repair: true, pictures: true }))).toEqual({ repair: false, pictures: false });
    expect(approvalAi(DOC, { ...keyPairTrust({ repair: true, pictures: true }), verify: undefined })).toEqual({ repair: false, pictures: false });
  });
  it('an HMAC (0.2) approval allows AI repair and never pictures, as the same approval re-signed does', () => {
    const { signature } = signScript(DOC, HMAC_KEY, { approvedBy: APPROVER });
    expect(approvalAi(DOC, { required: true, signature, approvedBy: APPROVER, key: HMAC_KEY })).toEqual({ repair: true, pictures: false });
    // Not required, or with no key on the node: the approval still allows no pictures (the trust gate decides whether it runs).
    expect(approvalAi(DOC, { required: false, signature, approvedBy: APPROVER, key: HMAC_KEY })).toEqual({ repair: true, pictures: false });
    expect(approvalAi(DOC, { required: true, signature, approvedBy: APPROVER })).toEqual({ repair: true, pictures: false });
    // With the node's Show the Model Screenshots on and no policy, the approval is who keeps the pictures back.
    const ai = effectiveAi({ node: { repair: true, pictures: true }, approval: approvalAi(DOC, { required: true, signature, approvedBy: APPROVER, key: HMAC_KEY }) });
    expect(ai).toMatchObject({ repair: true, pictures: false, repairOffBy: [], picturesOffBy: ['approval'] });
    expect(ai.picturesOff).toBe(
      'pictures were off, so the model had the text view only: the approval of this version does not allow pictures; an approver can allow them (Pictures) when signing a new version with a key pair',
    );
  });
  it('unsigned steps carry no AI choice: no limit from the approval', () => {
    expect(approvalAi(DOC, { required: false })).toBeUndefined();
    expect(approvalAi(DOC, { required: false, signature: '  ' })).toBeUndefined();
  });
});
