// AI Repair of desktop steps through the node: Run Steps on ERP Demo v2 with signed v1 steps and a chat model (the
// engine's fake model playing the live model's turns) → Repaired Steps → Sign Steps with Write Steps → the next run on
// version 2 calls no model. Then the failed-repair hold, the cost and the not-again sentence, and no model connected.
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ICredentialDataDecryptedObject, IDataObject, INodeExecutionData } from 'n8n-workflow';
import * as engine from 'n8n-rpa-engine';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REPAIR_STOP_REASONS } from '../../engine/src/desktop/repair/session.js';
import { repairStopFields } from '../nodes/Playwright/operations/runDesktopSteps.js';
import { fakeModel, type FakeTurn } from '../../engine/test/fake-model.js';
import { call, V2_TURNS } from '../../engine/test/erp-v2-turns.js';
import { ERP_PASSWORD, ERP_POLICY, FakeRunner } from '../../engine/test/fake-runner.js';
import { EXPECTED, VARS } from '../../engine/test/fixtures/erp-steps.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { APPROVER } from './fixtures.js';
import { fakeEngine, scriptOk } from './fake-engine.js';
import { harness } from './harness.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const GOAL = 'Export the line items of company 1000 for 2026 as a CSV file';
let runner: FakeRunner | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await runner?.close();
  runner = undefined;
});

/** Version 1 as the owner approved it: Save (step 16) a write. */
function signedV1(): { steps: unknown; signature: string } {
  const p = engine.desktopProposal(EXPECTED);
  const signed = engine.signDesktopSteps({ proposal: p, key: KEY, approverId: APPROVER, reviewedDigest: engine.proposalDigest(p), writeSteps: [16] });
  if (!signed.ok) throw new Error(signed.reasons.join('; '));
  return { steps: signed.row.steps, signature: signed.row.signature };
}
// The same version 1 approved with a key pair (pw-steps/3) for this instance, with the approver's AI choices. The key
// pair is made at run time: no file holds a key block.
const PAIR = generateKeyPairSync('ed25519');
const PUBLIC_PEM = PAIR.publicKey.export({ format: 'pem', type: 'spki' }) as string;
function keyPairV1(ai: { repair: boolean; pictures: boolean }): { steps: unknown; signature: string } {
  const p = engine.desktopProposal(EXPECTED);
  const key = { kid: 'approvals', key: engine.parseStepPrivateKey(PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, 'Private Key'), instance: 'instance-1', days: 30, ai };
  const signed = engine.signDesktopSteps({ proposal: p, key, approverId: APPROVER, reviewedDigest: engine.proposalDigest(p), writeSteps: [16] });
  if (!signed.ok) throw new Error(signed.reasons.join('; '));
  return { steps: signed.row.steps, signature: signed.row.signature };
}
const VERIFY: Record<string, ICredentialDataDecryptedObject> = { rpaStepVerifyApi: { keys: { values: [{ keyId: 'approvals', publicKey: PUBLIC_PEM, use: 'instance' }] } } };
const plainVars = Object.entries(VARS).filter(([k]) => k !== 'password').map(([name, value]) => ({ name, value }));
const creds = (endpoint: object) => ({
  rpaDesktopRunnerApi: { ...endpoint }, playwrightScriptSigningApi: { secretKey: KEY },
  rpaSecretVariablesApi: { variables: { values: [{ name: 'password', value: ERP_PASSWORD }] } },
});
function runParams(row: { steps: unknown; signature: string }, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation: 'runSteps', runsOn: 'desktop', steps: row.steps, startUrl: '', requireSignedSteps: true, signature: row.signature, approvedBy: APPROVER,
    aiRepair: true, goal: GOAL, options: { saveTrace: 'never', variables: { values: plainVars }, timeout: 1, maxSeconds: 120 }, ...over,
  };
}
const details = (j: IDataObject) => j.details as IDataObject;
const run = async (
  row: { steps: unknown; signature: string }, model: unknown,
  o: { staticData?: IDataObject; flow?: IDataObject; over?: Record<string, unknown>; options?: IDataObject; credentials?: Record<string, ICredentialDataDecryptedObject> } = {},
) => {
  const params = runParams(row, o.over);
  if (o.options) Object.assign(params.options as IDataObject, o.options);
  const h = harness({ params, credentials: { ...creds(runner!.endpoint), ...o.credentials }, continueOnFail: true, ...(model ? { model } : {}), ...(o.staticData ? { staticData: o.staticData } : {}) });
  return { out: await executeRunSteps(h, fakeEngine(() => scriptOk())), h };
};

describe('AI Repair of desktop steps through the node', () => {
  it('a policy that lists no write control: the Repaired Steps item says why the repair stopped and which policy entry to add', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: { ...ERP_POLICY, writeControls: [] }, erpUi: 'v2' });
    const { out } = await run(signedV1(), fakeModel(V2_TURNS));
    const item = (out as [INodeExecutionData[], INodeExecutionData[]])[1][0]!.json;
    expect(item).toMatchObject({ stopReason: 'no_write_control', stoppedAtStep: 9 });
    expect(item.stopLine).toBe(
      "The repair stopped at step 9 because the policy of ErpDemo.exe lists no write control, so the runner clicks no command of the app before approval. To let the repair go further, list the app's write controls in the runner's machine policy. List EVERY control that changes data, whatever its label, including those the recording never clicked: once one is listed, AI repair may click any unlisted command before approval. Do it with a writeControls change file applied with rpa policy apply (Allow this app... in the recorder adds only the buttons it recorded).",
    );
  });

  it('under signing.required the approved steps run and drift, and no model acts in the app: no call, no Repaired Steps, the drift says why', async () => {
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, signing: { required: true } }));
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const model = fakeModel(V2_TURNS);
    const { out } = await run(signedV1(), model, { options: { showModelScreenshots: true } });
    const [data, repaired] = out as [INodeExecutionData[], INodeExecutionData[]];
    expect(model.invocations).toHaveLength(0);
    expect(repaired).toEqual([]);
    expect(details(data[0]!.json)).toMatchObject({ code: 'drift_detected', lane: 'script' });
    expect(String(data[0]!.json.message)).toMatch(
      /^Step \d+ \(.*\(AI repair did not run because signing\.required is true on this n8n instance, and on a desktop a repair would act in the app with steps nobody approved: fix the steps \(Import Steps, or edit them\) and have them approved\)$/,
    );
  });

  it('repairs v1 on ERP Demo v2, the approver signs version 2 with its writes, and the next run uses it without the model', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const v1 = signedV1();
    const model = fakeModel(V2_TURNS);
    const { out } = await run(v1, model, { options: { showModelScreenshots: true } });
    expect(out).toHaveLength(2);
    const [data, repaired] = out as [INodeExecutionData[], INodeExecutionData[]];
    // The proof stopped at Continue (held for approval): nothing ran to the end, so no Data item.
    expect(data).toEqual([]);
    expect(repaired).toHaveLength(1);
    const item = repaired[0]!.json;
    expect(item).toMatchObject({ name: 'erp-1', baseVersion: 1, version: 2 });
    expect(item.evidenceLine).toBe(
      'Proven in a fresh start of ErpDemo.exe (as reported by the run): steps 1 to 13 ran; step 14 was found and not run (it looks like a write). The run reports that AI repair retargeted steps 9 and 13 and added steps 12 and 14. It does not report steps taken out: check every step, and mark each step that saves, posts or submits as a write.',
    );
    expect((item.evidence as IDataObject).proof).toEqual({ replayed: 13, stoppedAt: 14, stoppedBecause: 'looks like a write', changedSteps: [9, 13], addedSteps: [12, 14] });
    expect(item.reviewSteps as unknown[]).toHaveLength(18);
    expect(item.secretVariables).toEqual(['password']);
    expect(JSON.stringify(out)).not.toContain(ERP_PASSWORD);
    // No Data item, so what the repair used is on this item: the Data item's names and the cost sentence.
    // Why the repair stopped, for a workflow and for the mail: here at the added Continue, which waits for approval.
    expect(item).toMatchObject({ stopReason: 'held_for_approval', stoppedAtStep: 14 });
    expect(String(item.stopLine)).toMatch(/^The repair stopped at step 14 because /);
    expect(String(item.stopLine)).toContain('The proof stopped at the same step because it looks like a write');
    expect(item.llmCalls).toBe(4);
    expect(item.llmTokens).toBe(4 * 110);
    // Show the Model Screenshots turned on, but an HMAC (0.2) approval allows no pictures: the model got the text view
    // only, and the cost sentence has no share for screenshots.
    expect(item.costLine).toBe('It used 4 chat model calls and 440 tokens.');
    expect(model.invocations.flat().some((m) => Array.isArray(m.content))).toBe(false);
    expect(JSON.stringify(out)).not.toContain('iVBORw0KGgo');
    expect(Object.keys(item).slice(-7)).toEqual(['attachmentNames', 'llmCalls', 'llmTokens', 'costLine', 'stopReason', 'stoppedAtStep', 'stopLine']);

    // Sign Steps: Continue (14) and Save (17) ticked as writes.
    const signP = { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER, writeSteps: '14, 17' };
    const [signed] = await executeSignSteps(harness({ params: signP, items: [{ json: item }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail: true }), engine);
    const row = signed[0]!.json;
    expect(row.error).toBeUndefined();
    expect(row).toMatchObject({ name: 'erp-1', version: 2, status: 'active', writeLine: 'Signed as writes: step 14 (Click Continue), step 17 (Click Save)' });

    // The cost fields are shown only: Sign Steps signs the same row without them or with other numbers.
    const { llmCalls: _c, llmTokens: _t, costLine: _l, ...noCost } = item;
    for (const other of [noCost, { ...item, llmCalls: 99, llmTokens: 1, costLine: 'It used 99 chat model calls and 1 tokens.' }]) {
      const [again] = await executeSignSteps(harness({ params: signP, items: [{ json: other }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail: true }), engine);
      const j = again[0]!.json;
      expect(j.error).toBeUndefined();
      expect([j.hash, j.signature, j.steps]).toEqual([row.hash, row.signature, row.steps]);
      expect(Object.keys(j).filter((k) => ['llmCalls', 'llmTokens', 'costLine'].includes(k))).toEqual([]);
    }

    // A base version given as text is refused on a repair item (the approval-by-email workflow compares numbers).
    const [textBase] = await executeSignSteps(harness({ params: signP, items: [{ json: { ...item, baseVersion: '1' } }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail: true }), engine);
    expect(String(textBase[0]!.json.error)).toContain('the base version of repaired desktop steps must be a number');
    // An import's evidence line on a repair item is refused: the line is rebuilt from the proof.
    const swapped = { ...item, evidenceLine: 'Not replayed: desktop steps imported from a recording are reviewed as written (there is no desktop proof yet). Check every step, and mark each step that saves, posts or submits as a write.' };
    const [refused] = await executeSignSteps(harness({ params: signP, items: [{ json: swapped }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail: true }), engine);
    expect(String(refused[0]!.json.error)).toContain('the evidence, change list or safety line changed after it was reviewed');

    // The next run: version 2 on v2, no model call, the file comes back.
    await runner.close();
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const model2 = fakeModel([]);
    const next = await run({ steps: row.steps, signature: String(row.signature) }, model2);
    const nd = next.out[0]![0]!.json;
    expect(nd.error).toBeUndefined();
    expect(nd).toMatchObject({ name: 'erp-1', version: 2, lane: 'script', llmCalls: 0 });
    expect(model2.invocations).toHaveLength(0);
    expect((nd.files as IDataObject[]).map((f) => f.fileName)).toEqual(['line-items.csv']);
  });

  it('a repair that gives up says what it cost and that the next runs do not try again; the next run is held without a model call', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const v1 = signedV1();
    const staticData: IDataObject = {};
    const giveUp: FakeTurn[] = [call('give_up', { reason: 'the Search button is gone and nothing like it is on the window' })];
    const first = await run(v1, fakeModel(giveUp), { staticData });
    const err = first.out[0]![0]!.json;
    expect(details(err)).toMatchObject({ code: 'drift_detected', lane: 'agent', llmCalls: 1 });
    expect(String(err.message)).toContain('AI repair did not fix it: the repair gave up: the Search button is gone');
    // An HMAC approval allows no pictures, and Show the Model Screenshots was never added: the failed repair says the
    // model had text only, and who can change each.
    expect(String(err.message)).toContain(
      "(pictures were off, so the model had the text view only: the approval of this version does not allow pictures; an approver can allow them (Pictures) when signing a new version with a key pair; and Show the Model Screenshots is off in this node's Options; the workflow's editor can turn it on)",
    );
    expect(String(err.message)).toContain('It used 1 chat model call');
    expect(String(err.message)).toMatch(/The next runs do not try AI Repair again for these steps until the Goal, the steps or AI Repair Reset Key change\.$/);
    const model = fakeModel(giveUp);
    const second = await run(v1, model, { staticData });
    expect(model.invocations).toHaveLength(0);
    expect(String(second.out[0]![0]!.json.message)).toContain('a repair already failed for steps version 1');
    // A new AI Repair Reset Key lets it try again.
    const third = fakeModel(giveUp);
    const reset = runParams(v1);
    (reset.options as IDataObject).repairResetKey = 'tried-again';
    await executeRunSteps(harness({ params: reset, credentials: creds(runner.endpoint), continueOnFail: true, model: third, staticData }), fakeEngine(() => scriptOk()));
    expect(third.invocations).toHaveLength(1);
  });

  it('a key-pair approval that allows Pictures, with Show the Model Screenshots on: the screenshots go, and the cost line says their share', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const model = fakeModel(V2_TURNS);
    const { out } = await run(keyPairV1({ repair: true, pictures: true }), model, { options: { showModelScreenshots: true }, credentials: VERIFY });
    const item = (out[1] as INodeExecutionData[])[0]!.json;
    expect(item).toMatchObject({ name: 'erp-1', baseVersion: 1, version: 2 });
    // The cost sentence says the share of the screenshots (an estimate, never more than the tokens reported).
    expect(item.costLine).toBe('It used 4 chat model calls and 440 tokens, about 440 of them for 4 screenshots.');
    // The pictures went to the model only: never into an output.
    expect(model.invocations.flat().some((m) => Array.isArray(m.content))).toBe(true);
    expect(JSON.stringify(out)).not.toContain('iVBORw0KGgo');
  });

  it('Show the Model Screenshots not added (as in every node saved before 0.3 that never touched it) or off: no picture, text only', async () => {
    for (const options of [{}, { showModelScreenshots: false }]) {
      runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
      const model = fakeModel(V2_TURNS);
      const { out } = await run(signedV1(), model, { options });
      const item = (out[1] as INodeExecutionData[])[0]!.json;
      expect(item.costLine).toBe('It used 4 chat model calls and 440 tokens.');
      // One look only: the failure evidence's, for the failed item if the repair had failed; the model got no picture.
      expect(runner.requests.filter((q) => q.method === 'look')).toHaveLength(1);
      expect(model.invocations.flat().some((m) => Array.isArray(m.content))).toBe(false);
      await runner.close();
      runner = undefined;
    }
  });

  it('the instance policy decides over the node: "text" sends no picture with Show the Model Screenshots on, "off" asks no model', async () => {
    const giveUp: FakeTurn[] = [call('give_up', { reason: 'the Search button is gone and nothing like it is on the window' })];
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, ai: 'text' }));
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const textModel = fakeModel(giveUp);
    const text = await run(signedV1(), textModel, { options: { showModelScreenshots: true } });
    // One look only: the failure evidence's, which goes to the failed item (desktop.evidence), never to the model.
    expect(runner.requests.filter((q) => q.method === 'look')).toHaveLength(1);
    expect(textModel.invocations.flat().some((m) => Array.isArray(m.content))).toBe(false);
    expect(details(text.out[0]![0]!.json).evidence).toBe('picture');
    const said = String(text.out[0]![0]!.json.message);
    expect(said).toContain('(pictures were off, so the model had the text view only: the instance policy allows AI repair from the text view only (ai: "text")');
    expect(said).not.toContain('Show the Model Screenshots');
    await runner.close();

    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, ai: 'off' }));
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const model = fakeModel(giveUp);
    const off = await run(signedV1(), model, { options: { showModelScreenshots: true } });
    expect(model.invocations).toHaveLength(0);
    const err = off.out[0]![0]!.json;
    expect(details(err)).toMatchObject({ code: 'drift_detected', lane: 'script' });
    expect(String(err.message)).toContain('(AI repair is off: the instance policy turns AI off (ai: "off"), and only whoever keeps this n8n instance\'s policy file can change it)');
    // Nothing was refused: the steps ran, and only the repair did not.
    expect(String(err.message)).not.toMatch(/^instance policy: /);
  });

  it('Show the Model Screenshots must be typed: an expression is a configuration error and nothing runs', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const model = fakeModel(V2_TURNS);
    const params = runParams(signedV1());
    (params.options as IDataObject).showModelScreenshots = '={{ $json.pictures }}';
    const out = await executeRunSteps(harness({ params, credentials: creds(runner.endpoint), continueOnFail: true, model }), fakeEngine(() => scriptOk()));
    expect(String(out[0]![0]!.json.message)).toContain('Show the Model Screenshots must be set directly, not with an expression.');
    expect(model.invocations).toHaveLength(0);
    expect(runner.requests.filter((q) => q.method === 'run.begin')).toEqual([]);
  });

  it('AI Repair on with no chat model: the drift says to connect one, and no repair runs', async () => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    const { out } = await run(signedV1(), undefined);
    const err = out[0]![0]!.json;
    expect(details(err)).toMatchObject({ code: 'drift_detected', lane: 'script' });
    expect(String(err.message)).toContain('(AI repair is on but no chat model is connected. Connect one to the Model input.)');
  });

  it('the stop fields: absent when nothing stopped; the four reasons the docs list are the engine\'s closed set', async () => {
    expect(repairStopFields({ stopReason: null, stoppedAtStep: null, stopLine: '' })).toEqual({});
    expect(repairStopFields({ stopReason: 'no_write_control', stoppedAtStep: 3, stopLine: 'x' })).toEqual({ stopReason: 'no_write_control', stoppedAtStep: 3, stopLine: 'x' });
    const doc = readFileSync(fileURLToPath(new URL('../../../docs/reference/steps.md', import.meta.url)), 'utf8');
    const listed = /`stopReason` \(one of ([^)]*)\)/.exec(doc)?.[1]?.match(/`([a-z_]+)`/g)?.map((x) => x.replaceAll('`', ''));
    expect(listed).toEqual([...REPAIR_STOP_REASONS]);
  });
});
