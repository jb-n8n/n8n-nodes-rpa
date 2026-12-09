import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVER } from './fixtures.js';
import { NodeOperationError, type ICredentialDataDecryptedObject, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import {
  describeInterrupt, describeStep, keyFingerprintOf, MAX_ENVELOPE_LENGTH, NOT_KEY_PAIR_APPROVAL, proposalDigest, scriptHash, verifySignedSteps, type Proposal, type Script,
} from 'n8n-rpa-engine';
import { approvedStepTexts, changeList, evidenceLine, fullSafetyFlags, MAX_STEP_TEXT, safetyLine } from '../nodes/Playwright/format.js';
import {
  APPROVER_NOT_ALLOWED, CHANGE_LIST_MISMATCH, executeSignSteps, parseRepairedSteps, READ_POSTS_NOT_LISTED, RESIGN_NEEDS_VERIFY,
  RESIGN_NOT_ACTIVE, RESIGN_NOT_CONFIRMED, RESIGN_NOT_ELSEWHERE, resignOtherKey,
} from '../nodes/Playwright/operations/signSteps.js';
import { desktopRepairedStepsJson, repairedStepsItem, repairedStepsJson } from '../nodes/Playwright/output.js';
import { STEPS_TABLE_COLUMNS } from '../nodes/Playwright/rows.js';
import { SIGNING_SHARED_KEY } from '../nodes/Playwright/step-credentials.js';
import { fakeEngine } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';
import { STEP_KEY_ID, STEP_PRIVATE_KEY, STEP_SIGNING_DATA, verifiesWithStepKey } from './step-keys.js';

// Golden strings are written out here on purpose.
const NOW = new Date('2026-10-07T09:30:00.000Z');
const USER = 'site-user-7c1';
const PASS = 'site-pass-9f2';
/** RPA Step Signing with the test key pair (step-keys.ts): every record below is a key-pair approval (pw-steps/3). */
const SIGNING = { playwrightScriptSigningApi: STEP_SIGNING_DATA };
/** The private key's base64 body, which no output may hold. */
const PRIVATE_BODY = STEP_PRIVATE_KEY.replace(/-----[A-Z ]+-----|\s/g, '');
/** The shared signing key a release 0.2 RPA Step Signing credential stored (40 characters): it never signs now. */
const SHARED_SECRET = 'shared-signing-key-0123456789abcdef01234';
const SITE_LOGIN = { loginUrl: 'https://example.com/login', username: USER, password: PASS };
const STEPS: Script = {
  name: 'items', version: 2, startUrl: 'https://example.com/list',
  steps: [
    { intent: 'Open the list', goto: 'https://example.com/list' },
    { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } },
  ],
};
/** STEPS as the approval emails word each step (format.ts approvedStepTexts): Check Only gives them for a row that fits. */
const STEP_TEXTS = ['Open example.com/list', 'Read the items'];
const NOT_REPAIRED = 'The input item is not a Repaired steps item from Run Steps or Import Steps (it has no digest). Only Repaired steps items can be signed.';

const engine = fakeEngine(() => {
  throw new Error('Sign Steps never opens a browser');
});
type Evidence = Proposal['evidence'];
const EVIDENCE: Evidence = { count: 3, total: 3, diff: { missing: [], extra: [] } };
/**
 * The engine's proposal for `steps`: a repair of version 1. `flags` are the engine's own flags, relative to the base
 * (a repair on an unchanged host has none); Run Steps replaces them with the full list.
 */
/** The change list a repair of the read step shows: the last step, described from the steps (engine describeStep). */
const changesFor = (steps: Script) => [{ was: 'Read the list (extract rows from css "main")', now: describeStep(steps.steps[steps.steps.length - 1]) }];
const proposalFor = (steps: Script, flags: string[] = [], evidence: Evidence = EVIDENCE): Proposal => ({
  name: steps.name as string, baseVersion: 1, version: steps.version as number, steps, hash: scriptHash(steps),
  evidence, changes: changesFor(steps), safetyFlags: flags, screenshots: {},
});
/** A Repaired steps item exactly as Run Steps emits it (output.ts repairedStepsJson), with `over` applied last. */
function repairedItem(steps: Script, over: IDataObject = {}): IDataObject {
  return { ...repairedStepsJson(engine, proposalFor(steps)), ...over };
}
/** A hand-made item whose digest is valid for the `flags` it carries, and whose lines are formatted from them. */
function craftedItem(steps: Script, flags: string[], evidence: Evidence = EVIDENCE, changes: Proposal['changes'] = changesFor(steps)): IDataObject {
  const p = { ...proposalFor(steps, flags, evidence), changes };
  return {
    name: p.name, baseVersion: p.baseVersion, version: p.version, steps: JSON.parse(JSON.stringify(steps)) as IDataObject, hash: p.hash,
    digest: proposalDigest(p), evidence: JSON.parse(JSON.stringify(evidence)) as IDataObject, changes: JSON.parse(JSON.stringify(changes)) as IDataObject[],
    safetyFlags: flags, evidenceLine: evidenceLine(p, engine), changeList: changeList(p), safetyLine: safetyLine(p), attachmentNames: '',
  };
}
const params = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: `${APPROVER}, lead@example.com`, ...over,
});
async function sign(item: IDataObject, over: Partial<HarnessOptions> = {}): Promise<INodeExecutionData[][]> {
  return executeSignSteps(harness({ params: params(), items: [{ json: item }], credentials: SIGNING, continueOnFail: true, ...over }), engine, () => NOW);
}
const only = (out: INodeExecutionData[][]) => out[0][0];
/**
 * Whether a record's signature is a test-key approval of its own steps by `approvedBy`, for the Site Login
 * `siteLoginId` (none), on the harness's instance, checked at NOW.
 */
const fits = (rec: IDataObject, approvedBy: string, siteLoginId?: string): boolean =>
  verifiesWithStepKey(JSON.parse(String(rec.steps)) as unknown, String(rec.signature), { approvedBy, ...(siteLoginId ? { siteLoginId } : {}), now: NOW });

describe('steps table records', () => {
  it('parseRepairedSteps reads the item; steps as JSON text are parsed once; missing fields become null or empty', () => {
    const item = repairedItem(STEPS);
    expect(parseRepairedSteps({ ...item, steps: JSON.stringify(STEPS), version: '2' })).toMatchObject({
      name: 'items', baseVersion: 1, version: 2, steps: STEPS, hash: item.hash, digest: item.digest, safetyFlags: ['host: example.com'],
    });
    expect(parseRepairedSteps({})).toMatchObject({ name: null, version: null, baseVersion: null, hash: '', digest: '', changes: [], safetyFlags: [] });
  });
});

describe('Sign Steps: approve', () => {
  it('signs a Repaired steps item into an active record that verifies with the key and the approver', async () => {
    const out = await sign(repairedItem(STEPS));
    expect(out).toHaveLength(1);
    const rec = only(out).json;
    expect(Object.keys(rec)).toEqual(STEPS_TABLE_COLUMNS.map((c) => c.name).filter((n) => n !== 'expiresAt'));
    expect(rec).toMatchObject({ name: 'items', version: 2, hash: scriptHash(STEPS), approvedBy: APPROVER, approvedAt: NOW.toISOString(), status: 'active' });
    expect(JSON.parse(rec.steps as string)).toEqual(STEPS);
    expect(rec.signature).toMatch(new RegExp(`^pw3\\.${STEP_KEY_ID}\\.`));
    expect(fits(rec, APPROVER)).toBe(true);
    // The approver is signed: the same signature is not an approval by anyone else, nor for a Site Login.
    expect(fits(rec, 'lead@example.com')).toBe(false);
    expect(fits(rec, APPROVER, 'site-a')).toBe(false);
    expect(only(out).pairedItem).toEqual([{ item: 0 }]);
  });
  it('accepts steps given as JSON text (a value passed through an email or a Data Table)', async () => {
    expect(only(await sign(repairedItem(STEPS, { steps: JSON.stringify(STEPS) }))).json.status).toBe('active');
  });
  it('with a Site Login the signature binds its credential id: it verifies with that id only', async () => {
    const rec = only(await sign(repairedItem(STEPS), {
      credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    })).json;
    expect(rec.status).toBe('active');
    expect(fits(rec, APPROVER, 'site-a')).toBe(true);
    expect(fits(rec, APPROVER, 'site-b')).toBe(false);
    expect(fits(rec, APPROVER)).toBe(false);
  });
  it('refuses steps imported with another Site Login than its own (a bot run with that one would fail script_untrusted); the same one, or none named, signs', async () => {
    const withSite = { credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-a' }, credentialNames: { playwrightSiteLoginApi: 'Riverside portal' } };
    const other = only(await sign(repairedItem(STEPS, { siteLogin: { id: 'site-b', name: 'Lakeside' } }), withSite)).json;
    expect(other.error).toBe(
      'Sign Steps refused: these steps were imported with the RPA Site Login "Lakeside", and this node signs for "Riverside portal": a bot that runs them with "Lakeside" would fail script_untrusted. Approve them on the import form of "Lakeside" (npx n8n-nodes-rpa setup --new-workflow --site-login "<its name>" makes one)',
    );
    expect(other).not.toHaveProperty('signature');
    // This node without a Site Login: steps imported with one are refused too.
    const none = only(await sign(repairedItem(STEPS, { siteLogin: { id: 'site-b', name: 'Lakeside' } }))).json;
    expect(String(none.error)).toContain('this node signs for no RPA Site Login');
    expect(only(await sign(repairedItem(STEPS, { siteLogin: { id: 'site-a', name: 'Riverside portal' } }), withSite)).json.status).toBe('active');
    // An item without the field (Run Steps' repairs, items made before it existed) signs as before.
    expect(only(await sign(repairedItem(STEPS), withSite)).json.status).toBe('active');
  });
  it('signs with a Site Login whose username and password are expressions on the account items (empty on the approval item)', async () => {
    const { loginUrl } = SITE_LOGIN;
    for (const siteLogin of [{ loginUrl, username: '', password: '' }, { loginUrl }] as ICredentialDataDecryptedObject[]) {
      const rec = only(await sign(repairedItem(STEPS), {
        credentials: { ...SIGNING, playwrightSiteLoginApi: siteLogin }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
      })).json;
      expect(rec.status).toBe('active');
      expect(fits(rec, APPROVER, 'site-a')).toBe(true);
    }
  });
  it('without a Site Login, steps that open another host named in their gotos are signed (derived policy)', async () => {
    const steps: Script = { ...STEPS, steps: [...STEPS.steps, { intent: 'Open the archive', goto: 'https://archive.example.org/old' }] };
    expect(only(await sign(repairedItem(steps))).json.status).toBe('active');
  });
  it('without a Site Login, a submit to a host the steps never open is refused', async () => {
    const steps: Script = {
      ...STEPS, steps: [...STEPS.steps, { intent: 'Send the form', submit: { host: 'forms.other.net', path: '/send', button: { role: 'button', name: 'Send' } } }],
    };
    const e = only(await sign(repairedItem(steps))).json;
    expect(e.message).toMatch(/^Sign Steps refused: /);
    expect(e.message).toContain('forms.other.net');
    expect((e.details as IDataObject).code).toBeNull();
  });
});

describe('Sign Steps: a submit is judged as Run Steps judges it', () => {
  const SEND = { intent: 'Send the form', submit: { path: '/send', button: { role: 'button', name: 'Send' } } } as const;
  const SAME_HOST: Script = { ...STEPS, steps: [...STEPS.steps, SEND] };
  it('without a Site Login, a declared submit on a host the steps open is signed, as Run Steps allows it there', async () => {
    const rec = only(await sign(repairedItem(SAME_HOST))).json;
    expect(rec.status, String(rec.message)).toBe('active');
    // A host the steps never open stays refused (Run Steps allows a declared target only on a navigation host).
    const off: Script = { ...STEPS, steps: [...STEPS.steps, { ...SEND, submit: { ...SEND.submit, host: 'forms.other.net' } }] };
    expect(only(await sign(repairedItem(off))).json.message).toContain('POST forms.other.net/send is not an allowed submission');
  });
  it("with a Site Login, a submit is signed only when the Site Login's Forms It May Submit lists it", async () => {
    const withLogin = (allowedSubmits: string) => ({
      credentials: { ...SIGNING, playwrightSiteLoginApi: { ...SITE_LOGIN, allowedSubmits } }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    });
    expect(only(await sign(repairedItem(SAME_HOST), withLogin('POST example.com/send'))).json.status).toBe('active');
    expect(only(await sign(repairedItem(SAME_HOST), withLogin(''))).json.message).toContain('POST example.com/send is not an allowed submission');
  });
});

describe('Sign Steps: browser steps not replayed', () => {
  const NOT_REPLAYED = 'Not replayed: these browser steps were never run by the import, because they submit a form, download through a form, type a secret or change a password. Check every step, each form\'s target and each download before you approve.';
  const SHOWN = 'Sign Steps refused: the evidence, change list or safety line changed after it was reviewed';
  const WRITES: Script = {
    name: 'items', version: 1, startUrl: 'https://example.com/list',
    steps: [
      { intent: 'Open the list', goto: 'https://example.com/list' },
      { intent: 'Type the export password', fill: { field: { label: 'Export password' }, value: '{{var.exportPassword}}', secret: true } },
      { intent: 'Send the form', submit: { path: '/send', button: { role: 'button', name: 'Send' } } },
      { intent: 'Get the file', download: { trigger: { role: 'button', name: 'Export' }, check: { name: '^items' } } },
    ],
  };
  /** A not-replayed item as Import Steps emits it, with `over` applied to the proposal before the item is built (so the digest matches). */
  const notReplayedItem = (steps: Script, over: Partial<Proposal> = {}): IDataObject =>
    repairedStepsJson(engine, { ...engine.notReplayedProposal(steps), ...over }, '', { notReplayed: true });

  it('signs a not-replayed item: its download needs no file evidence, and the flags name the secret fill', async () => {
    const item = notReplayedItem(WRITES);
    expect(item).toMatchObject({ evidenceLine: NOT_REPLAYED, evidence: { count: 0, total: null, diff: { missing: [], extra: [] } } });
    expect(item.safetyFlags).toEqual([
      'form submission: POST example.com/send', 'download step', 'host: example.com', 'secret fill: a step types the run variable {{var.exportPassword}}',
    ]);
    const rec = only(await sign(item)).json;
    expect(rec.status, String(rec.message)).toBe('active');
    expect(fits(rec, APPROVER)).toBe(true);
  });
  it('with a Site Login, a not-replayed item signs when its forms are listed, and a short Site Login value does not refuse a step that contains it', async () => {
    const steps: Script = { ...WRITES, steps: [{ intent: 'Open the job list', goto: 'https://example.com/list' }, ...WRITES.steps.slice(1)] };
    const rec = only(await sign(notReplayedItem(steps), {
      credentials: { ...SIGNING, playwrightSiteLoginApi: { ...SITE_LOGIN, username: 'jo', allowedSubmits: 'POST example.com/send' } }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    })).json;
    expect(rec.status, String(rec.message)).toBe('active');
  });
  it('Sign Steps refuses the not-replayed line on a list without a write or a secret', async () => {
    const e = only(await sign(notReplayedItem({ ...STEPS, version: 1 }))).json;
    expect(e.message).toBe('Sign Steps refused: the evidence line says the steps were not replayed, but they have no submit, download through a form, secret fill or password change: steps without those are replayed at import, so they cannot be signed as not replayed');
  });
  it('Sign Steps refuses a not-replayed item that carries evidence', async () => {
    const empty = { count: 0, total: null, diff: { missing: [], extra: [] } };
    const file = { fileName: 'items.csv', mimeType: 'text/csv', bytes: 20, columns: null, rows: 1 };
    for (const evidence of [{ ...empty, count: 3 }, { ...empty, total: 3 }, { ...empty, file }, { ...empty, readPosts: ['POST example.com/search'] }, { ...empty, diff: { missing: ['SKU-0001'], extra: [] } }]) {
      const e = only(await sign(notReplayedItem(WRITES, { evidence }))).json;
      expect(e.message, JSON.stringify(evidence)).toBe('Sign Steps refused: the steps were not replayed, so their evidence must be empty (no rows, no total, no file, no read-only requests)');
    }
  });
  it('Sign Steps refuses a not-replayed item that is not a first version', async () => {
    const e = only(await sign(notReplayedItem(WRITES, { baseVersion: 0 }))).json;
    expect(e.message).toBe('Sign Steps refused: steps that were not replayed must be a first version (no base version) that shows every step');
  });
  it('Sign Steps refuses a not-replayed item whose evidence line, flags, change list or steps were edited', async () => {
    const item = notReplayedItem(WRITES);
    // Any other line: without the not-replayed line the download needs file evidence, and a list without one shows its own line.
    expect(only(await sign({ ...item, evidenceLine: 'Not replayed.' })).json.message).toBe('Sign Steps refused: the Repaired steps item has file evidence that does not match its steps');
    const noFile = notReplayedItem({ ...WRITES, steps: WRITES.steps.slice(0, -1) });
    expect(only(await sign({ ...noFile, evidenceLine: 'Not replayed.' })).json.message).toBe(SHOWN);
    // The line a proven item would show: the steps were never replayed, so it is refused for steps that write.
    const proven = only(await sign({ ...noFile, evidenceLine: 'Proven in a fresh browser: 0 rows (the page states no total)' })).json;
    expect(proven.message).toBe('Sign Steps refused: the evidence line says the steps were proven in a fresh browser, but a first version that submits a form, downloads through a form, types a secret or changes a password is never replayed: it must carry the not-replayed evidence line');
    // Without the secret fill's flag (digest recomputed), or with a flag added.
    const flags = (item.safetyFlags as string[]).filter((f) => !f.startsWith('secret fill'));
    expect(only(await sign({ ...item, safetyFlags: flags, safetyLine: flags.join('; '), digest: proposalDigest({ ...engine.notReplayedProposal(WRITES), safetyFlags: flags }) })).json.message)
      .toBe('Sign Steps refused: the safety flags do not list every host, form submission, download and pop-up handler the steps have');
    const more = [...(item.safetyFlags as string[]), 'extract-fields-dropped'];
    expect(only(await sign({ ...item, safetyFlags: more, safetyLine: more.join('; '), digest: proposalDigest({ ...engine.notReplayedProposal(WRITES), safetyFlags: more }) })).json.message)
      .toContain('the safety flags do not list every host');
    // A change list that leaves out the submit (digest recomputed): the approver would not see that step.
    const changes = engine.notReplayedProposal(WRITES).changes.filter((c) => !String(c.now).startsWith('Send the form'));
    const hidden = notReplayedItem(WRITES, { changes });
    expect(only(await sign(hidden)).json.message).toBe('Sign Steps refused: the change list does not show every step of the steps, in order, as added');
    // Steps edited after review, the hash recomputed.
    const edited: Script = { ...WRITES, steps: WRITES.steps.map((st) => ('submit' in st ? { ...st, submit: { ...st.submit, path: '/delete-all' } } : st)) };
    const e = only(await sign({ ...item, steps: JSON.parse(JSON.stringify(edited)) as IDataObject, hash: scriptHash(edited) })).json;
    expect(e.message).toMatch(/^Sign Steps refused: /);
    expect(e.status).toBeUndefined();
  });
  it('Sign Steps refuses a not-replayed item whose shown change list was removed', async () => {
    const { changeList: _shown, ...item } = notReplayedItem(WRITES);
    for (const without of [item, { ...item, changeList: '' }]) expect(only(await sign(without)).json.message).toBe(SHOWN);
    // Another item without its shown change list signs as before (older items may not carry every shown text).
    const { changeList: _old, ...older } = repairedItem(STEPS);
    expect(only(await sign(older)).json.status).toBe('active');
  });
  it('Sign Steps refuses a desktop item whose shown change list was removed', async () => {
    const desktop = engine.desktopProposal(engine.parseDesktopScript({
      surface: 'desktop', name: 'orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click Save', click: { uia: { path: [{ controlType: 'Button', automationId: 'btnSave' }] } } }],
    }));
    const item = desktopRepairedStepsJson(engine, desktop);
    expect(only(await sign(item, { params: params({ writeSteps: '1' }) })).json.status).toBe('active');
    const { changeList: _shown, ...without } = item;
    for (const removed of [without, { ...without, changeList: '' }]) expect(only(await sign(removed, { params: params({ writeSteps: '1' }) })).json.message).toBe(SHOWN);
  });
  it('an item proven in a browser with a download still needs its file evidence', async () => {
    const download: Script = { ...STEPS, steps: [STEPS.steps[0], { intent: 'Get the file', download: { trigger: { role: 'button', name: 'Export' }, check: { name: '^items' } } }] };
    const e = only(await sign(craftedItem(download, ['download step', 'host: example.com', 'count unverified: the page that was read states no total'], { count: 0, total: null, diff: { missing: [], extra: [] } }))).json;
    expect(e.message).toBe('Sign Steps refused: the Repaired steps item has file evidence that does not match its steps');
  });
  it('an item made before this change still signs', async () => {
    // A Repaired steps item as Run Steps emitted it before browser steps could go to approval not replayed, written out.
    const item = JSON.parse(String.raw`{"name":"items","baseVersion":1,"version":2,"steps":{"name":"items","version":2,"startUrl":"https://example.com/list","steps":[{"intent":"Open the list","goto":"https://example.com/list"},{"intent":"Read the items","extract":{"scope":{"css":"main"},"idPattern":"SKU-\\d{4}"}}]},"hash":"a709c30b4469213549d1321946c47f412d9f0af76164a5fe96b0e0f207735179","digest":"1bedf8c84c9c8a0806399a13f2880413c37274f0a32938bc18dfbaf4f403e56f","evidence":{"count":3,"total":3,"diff":{"missing":[],"extra":[]}},"changes":[{"was":"Read the list (extract rows from css \"main\")","now":"Read the items (extract rows from css \"main\", ID pattern SKU-\\d{4})"}],"safetyFlags":["host: example.com"],"evidenceLine":"Proven in a fresh browser: 3 of 3 rows","changeList":"Changed: Read the list (extract rows from css \"main\") -> Read the items (extract rows from css \"main\", ID pattern SKU-\\d{4})","safetyLine":"host: example.com","attachmentNames":""}`) as IDataObject;
    expect(only(await sign(item)).json.status).toBe('active');
  });
});

describe('Sign Steps: what an import left out', () => {
  const SHOWN = 'Sign Steps refused: the evidence, change list or safety line changed after it was reviewed';
  const LEFT_OUT = ['line 17, Choose an option in Status: only one option, by its value or label, is imported', 'line 21, Wait for the table: a fixed wait is not imported'];
  /** A Repaired steps item from an import that left two steps out. */
  const withLeftOut = (): IDataObject => repairedStepsJson(engine, { ...proposalFor(STEPS), leftOut: LEFT_OUT });

  it('an item carries leftOut and its shown list; the digest covers them, and Sign Steps signs it', async () => {
    const item = withLeftOut();
    expect(item.leftOut).toEqual(LEFT_OUT);
    expect(item.leftOutList).toBe(LEFT_OUT.join('\n'));
    expect(item.digest).toBe(proposalDigest({ ...proposalFor(STEPS), safetyFlags: item.safetyFlags as string[], leftOut: LEFT_OUT }));
    expect(item.digest).not.toBe(repairedItem(STEPS).digest);
    const rec = only(await sign(item)).json;
    expect(rec.status, String(rec.message)).toBe('active');
    // Nothing of it is stored with the signed steps.
    expect(Object.keys(rec)).not.toContain('leftOut');
  });

  it('Sign Steps refuses an item whose leftOut was removed', async () => {
    const { leftOut: _l, leftOutList: _s, ...removed } = withLeftOut();
    expect(only(await sign(removed)).json.message).toBe('Sign Steps refused: the repaired steps changed after they were reviewed');
    const { leftOut: _l2, ...listOnly } = withLeftOut();
    expect(only(await sign(listOnly)).json.message).toBe(SHOWN);
    const { leftOutList: _s2, ...valuesOnly } = withLeftOut();
    expect(only(await sign(valuesOnly)).json.message).toBe(SHOWN);
  });

  it('Sign Steps refuses an item whose leftOut or its shown list was edited', async () => {
    const item = withLeftOut();
    expect(only(await sign({ ...item, leftOutList: LEFT_OUT[0] })).json.message).toBe(SHOWN);
    expect(only(await sign({ ...item, leftOut: [LEFT_OUT[0]], leftOutList: LEFT_OUT[0] })).json.message).toBe('Sign Steps refused: the repaired steps changed after they were reviewed');
    expect(only(await sign({ ...item, leftOut: 'line 17' })).json.message).toBe('Sign Steps refused: the left-out steps are not a list of text');
    // A shown list on an item without leftOut is not bound to anything: refused.
    expect(only(await sign({ ...repairedItem(STEPS), leftOutList: 'line 3, Click Delete' })).json.message).toBe(SHOWN);
  });

  it('an item without a leftOut field signs as before', async () => {
    // Items made by the code before this change, written out: a replayed repair and a desktop import.
    const replayed = JSON.parse(String.raw`{"name":"items","baseVersion":1,"version":2,"steps":{"name":"items","version":2,"startUrl":"https://example.com/list","steps":[{"intent":"Open the list","goto":"https://example.com/list"},{"intent":"Read the items","extract":{"scope":{"css":"main"},"idPattern":"SKU-\\d{4}"}}]},"hash":"a709c30b4469213549d1321946c47f412d9f0af76164a5fe96b0e0f207735179","digest":"1bedf8c84c9c8a0806399a13f2880413c37274f0a32938bc18dfbaf4f403e56f","evidence":{"count":3,"total":3,"diff":{"missing":[],"extra":[]}},"changes":[{"was":"Read the list (extract rows from css \"main\")","now":"Read the items (extract rows from css \"main\", ID pattern SKU-\\d{4})"}],"safetyFlags":["host: example.com"],"evidenceLine":"Proven in a fresh browser: 3 of 3 rows","changeList":"Changed: Read the list (extract rows from css \"main\") -> Read the items (extract rows from css \"main\", ID pattern SKU-\\d{4})","safetyLine":"host: example.com","attachmentNames":""}`) as IDataObject;
    const desktopBefore = JSON.parse(String.raw`{"name":"orders","baseVersion":null,"version":1,"steps":{"surface":"desktop","name":"orders","version":1,"app":{"exe":"ErpDemo.exe"},"steps":[{"intent":"Click Save","click":{"uia":{"path":[{"controlType":"Button","automationId":"btnSave"}]}}}]},"hash":"4eece7e6baa3a46b93062e38880109c14319aca7067668c4b98e4f648dccc8aa","digest":"b01b27a6a552e208e373d9f9e457e44cfe99b674b83572921fc46da62e6a2534","evidence":{"count":0,"total":null,"diff":{"missing":[],"extra":[]}},"changes":[{"was":null,"now":"Click Save (click \"Button\" id \"btnSave\")"}],"safetyFlags":["desktop app: \"ErpDemo.exe\"","candidate write: step 1 (Click Save) may save, post or submit: list 1 in Write Steps if it does (the desktop runner refuses a write only on the controls and keys its policy lists, so leaving a step unlisted does not stop it from saving unless its control is in the runner policy)"],"evidenceLine":"Not replayed: desktop steps imported from UiPath are reviewed as written (there is no desktop proof yet). Check every step, and list in Write Steps the steps that save, post or submit.","changeList":"Step 1: Click Save (click \"Button\" id \"btnSave\")","safetyLine":"desktop app: \"ErpDemo.exe\"; candidate write: step 1 (Click Save) may save, post or submit: list 1 in Write Steps if it does (the desktop runner refuses a write only on the controls and keys its policy lists, so leaving a step unlisted does not stop it from saving unless its control is in the runner policy)","attachmentNames":""}`) as IDataObject;
    const desktop = JSON.parse(String.raw`{"name":"orders","baseVersion":null,"version":1,"steps":{"surface":"desktop","name":"orders","version":1,"app":{"exe":"ErpDemo.exe"},"steps":[{"intent":"Click Save","click":{"uia":{"path":[{"controlType":"Button","automationId":"btnSave"}]}}}]},"hash":"4eece7e6baa3a46b93062e38880109c14319aca7067668c4b98e4f648dccc8aa","digest":"e8c01f7177deb45236138492adff9c6b7e3b3bd6a584e771cf556141225285ba","evidence":{"count":0,"total":null,"diff":{"missing":[],"extra":[]}},"changes":[{"was":null,"now":"Click Save (click \"Button\" id \"btnSave\")"}],"safetyFlags":["desktop app: \"ErpDemo.exe\"","candidate write: step 1 (Click Save) may save, post or submit"],"evidenceLine":"Not replayed: desktop steps imported from UiPath are reviewed as written (there is no desktop proof yet). Check every step, and mark each step that saves, posts or submits as a write.","changeList":"Step 1: Click Save (click \"Button\" id \"btnSave\")","safetyLine":"desktop app: \"ErpDemo.exe\"; candidate write: step 1 (Click Save) may save, post or submit","attachmentNames":""}`) as IDataObject;
    expect(only(await sign(replayed)).json.status).toBe('active');
    // A not-replayed item made then no longer signs: its flags carried "count unverified", which such items no longer
    // carry (no page was read). No such item was released.
    const rec = only(await sign(desktop, { params: params({ writeSteps: '1' }) })).json;
    expect(rec.status, String(rec.message)).toBe('active');
    // A desktop item made before the approval texts were shortened (its evidence line and candidate-write flag said
    // "list in Write Steps") is refused: no version that made one was released.
    expect(only(await sign(desktopBefore, { params: params({ writeSteps: '1' }) })).json.message).toBe(SHOWN);
  });
});

describe('Sign Steps: refusals', () => {
  it('an item without a digest is refused (a Repaired steps item from Run Steps always carries one)', async () => {
    const { digest: _digest, ...noDigest } = repairedItem(STEPS);
    for (const item of [noDigest, { name: 'items', version: 2, steps: STEPS }]) {
      expect(only(await sign(item)).json).toEqual({
        error: `Sign Steps refused: ${NOT_REPAIRED}`, message: `Sign Steps refused: ${NOT_REPAIRED}`,
        details: { code: null, reasons: [NOT_REPAIRED], name: 'items', version: 2 },
      });
    }
  });
  it('an item without a name or a version is refused', async () => {
    for (const over of [{ name: '' }, { name: undefined }, { version: null }, { version: 'two' }]) {
      expect(only(await sign(repairedItem(STEPS, over))).json.message).toBe('Sign Steps refused: The Repaired steps item has no name or version.');
    }
  });
  it('edited steps, an edited evidence line and edited safety flags are refused', async () => {
    const edited: Script = { ...STEPS, steps: [STEPS.steps[0], { intent: 'Read every item', extract: { scope: { css: 'body' }, idPattern: 'SKU-\\d{4}' } }] };
    const a = only(await sign({ ...repairedItem(STEPS), steps: JSON.parse(JSON.stringify(edited)) as IDataObject })).json;
    expect(a.message).toMatch(/^Sign Steps refused: /);
    expect(a.message).toContain('the steps do not match the hash that was reviewed');
    const b = only(await sign(repairedItem(STEPS, { evidenceLine: 'Proven in a fresh browser: 300 of 300 rows' }))).json;
    expect(b.message).toBe('Sign Steps refused: the evidence, change list or safety line changed after it was reviewed');
    // Recomputed from the steps before the engine runs: the engine's digest check is not reached.
    const c = only(await sign(repairedItem(STEPS, { safetyFlags: [], safetyLine: 'none' }))).json;
    expect(c.message).toBe('Sign Steps refused: the safety flags do not list every host, form submission, download and pop-up handler the steps have');
  });
  it('Approved By off the allowlist is refused, for approvals and for rejections', async () => {
    for (const approved of [true, false]) {
      const e = only(await sign(repairedItem(STEPS), { params: params({ approved, approverId: 'mallory@example.com' }) })).json;
      expect(e.message).toBe('Sign Steps refused: Approved By is not on the Approver Allowlist');
    }
    expect(only(await sign(repairedItem(STEPS), { params: params({ approverId: 'Approver@Example.com' }) })).json.status).toBe('active');
  });
  it('an empty Approved By with more than one address on the allowlist is refused, for approvals and for rejections', async () => {
    for (const approved of [true, false]) {
      for (const approverId of ['', '  ']) {
        const e = only(await sign(repairedItem(STEPS), { params: params({ approved, approverId }) })).json;
        expect(e.message).toBe('Sign Steps refused: Approved By is empty, and the Approver Allowlist holds more than one address: set Approved By to the one who decided');
      }
    }
  });
  it('an empty Approved By with exactly one address on the allowlist is that address, as the allowlist spells it', async () => {
    const one = 'Approver@Example.com';
    for (const allowlist of [one, ` ${one}, `, `${one}\n${one.toLowerCase()}`]) {
      const signed = only(await sign(repairedItem(STEPS), { params: params({ approverId: '', approverAllowlist: allowlist }) })).json;
      expect(signed).toMatchObject({ status: 'active', approvedBy: one });
      const rejected = only(await sign(repairedItem(STEPS), { params: params({ approved: false, approverId: ' ', approverAllowlist: allowlist }) })).json;
      expect(rejected).toMatchObject({ status: 'rejected', approvedBy: one });
    }
    // A given Approved By is still checked against that one address.
    const e = only(await sign(repairedItem(STEPS), { params: params({ approverId: 'mallory@example.com', approverAllowlist: one }) })).json;
    expect(e.message).toBe('Sign Steps refused: Approved By is not on the Approver Allowlist');
    // The allowlist stays a literal: an expression there is refused before any default is taken from it.
    const p = params({ approverId: '', approverAllowlist: one });
    const x = only(await sign(repairedItem(STEPS), { params: p, rawParameters: { ...p, approverAllowlist: '={{ $json.allowlist }}' } })).json;
    expect(x).toMatchObject({ error: 'Approver Allowlist must be set directly, not with an expression.', details: { configError: true } });
  });
  it('without continue-on-fail a refusal is thrown with its reasons', async () => {
    const run = executeSignSteps(harness({ params: params({ approverId: 'mallory@example.com' }), items: [{ json: repairedItem(STEPS) }], credentials: SIGNING }), engine, () => NOW);
    await expect(run).rejects.toThrow('Sign Steps refused: Approved By is not on the Approver Allowlist');
  });
});

describe('Sign Steps: the approver who signed in to n8n on the approval form', () => {
  const PAGE = 'Review and approve';
  const NOT_SIGNED_IN = `Sign Steps refused: No n8n user signed in on the form page "${PAGE}": with Approver set to who signed in to n8n, the form must use n8n User Auth (Authentication on its form trigger), and Approval Form Page must name the page where the approver decides`;
  const NOT_ON_LIST = 'Sign Steps refused: The n8n user who submitted the approval form is not on the Approver Allowlist';
  /** n8n's Form node output for the page: `user` as n8n 2.45 writes it for a signed-in submitter. */
  const signedIn = (email: string) => ({ id: 'u-1', email, firstName: 'Ann', lastName: 'Approver' });
  const asked: string[] = [];
  /** Sign with Approver = who signed in; `user` is what the page's output holds under user (undefined: the page never ran). */
  async function signAs(user: unknown, over: Record<string, unknown> = {}, item: IDataObject = repairedItem(STEPS)) {
    const p = params({ approverFrom: 'formSignIn', approvalFormPage: PAGE, approverId: '', ...over });
    return only(await sign(item, {
      params: p,
      evaluateExpression: (expression) => {
        asked.push(expression);
        if (user === undefined) throw new Error(`Referenced node doesn't exist`);
        return user;
      },
    })).json;
  }

  it('records the signed-in n8n user when the allowlist lists them, from the page n8n names, for approvals and rejections', async () => {
    asked.length = 0;
    expect(await signAs(signedIn(APPROVER))).toMatchObject({ status: 'active', approvedBy: APPROVER });
    expect(asked).toEqual([`{{ $("${PAGE}").first().json.user }}`]);
    // As n8n spells the address; the allowlist compares without case.
    expect(await signAs(signedIn('Approver@Example.com'))).toMatchObject({ status: 'active', approvedBy: 'Approver@Example.com' });
    expect(await signAs(signedIn(APPROVER), { approved: false })).toMatchObject({ status: 'rejected', approvedBy: APPROVER });
    // The signature binds the person n8n signed in.
    const rec = await signAs(signedIn(APPROVER));
    expect(fits(rec, APPROVER)).toBe(true);
  });
  it('a signed-in user not on the allowlist is refused, for approvals and rejections; Approved By cannot speak for them', async () => {
    for (const approved of [true, false]) {
      expect((await signAs(signedIn('mallory@example.com'), { approved })).message).toBe(NOT_ON_LIST);
      // A typed or mapped Approved By is not read in this mode.
      expect((await signAs(signedIn('mallory@example.com'), { approved, approverId: APPROVER })).message).toBe(NOT_ON_LIST);
    }
    // An empty allowlist lets no one approve.
    expect((await signAs(signedIn(APPROVER), { approverAllowlist: '' })).message).toBe(NOT_ON_LIST);
  });
  it('no signed-in user is refused, even with one address on the allowlist (no default from it) or with Approved By set', async () => {
    for (const user of [undefined, null, {}, { id: 'u-1' }, { id: '', email: APPROVER }, { id: 'u-1', email: '' }, { id: 'u-1', email: '  ' }]) {
      for (const approved of [true, false]) {
        expect((await signAs(user, { approved, approverAllowlist: APPROVER })).message, JSON.stringify(user)).toBe(NOT_SIGNED_IN);
        expect((await signAs(user, { approved, approverId: APPROVER })).message, JSON.stringify(user)).toBe(NOT_SIGNED_IN);
      }
    }
  });
  it('a user forged through a form field is no one: only the object n8n writes counts, and the incoming item is never read for it', async () => {
    // A form field named "user" gives text, a list (checkboxes) or a file's description: none of them is n8n's user.
    for (const forged of [APPROVER, [APPROVER], { filename: 'x.json', mimetype: 'application/json', size: 2 }, { email: APPROVER }, { id: 1, email: APPROVER }]) {
      expect((await signAs(forged)).message, JSON.stringify(forged)).toBe(NOT_SIGNED_IN);
    }
    // A user on the Repaired steps item (incoming data) does not count: the page's own output is read.
    expect((await signAs(undefined, {}, repairedItem(STEPS, { user: signedIn(APPROVER) }))).message).toBe(NOT_SIGNED_IN);
  });
  it('the approval page is a literal page name; an unknown Approver is a configuration error', async () => {
    const p = params({ approverFrom: 'formSignIn', approvalFormPage: PAGE });
    const viaExpression = only(await sign(repairedItem(STEPS), { params: p, rawParameters: { ...p, approvalFormPage: '={{ $json.page }}' }, evaluateExpression: () => signedIn(APPROVER) })).json;
    expect(viaExpression).toMatchObject({ error: 'Approval Form Page must be set directly, not with an expression.', details: { configError: true } });
    for (const page of ['', '  ', 'a { b', 'page}']) {
      expect((await signAs(signedIn(APPROVER), { approvalFormPage: page })).error).toBe('Approval Form Page must be the name of the form page where the approver decides (no { or }).');
    }
    expect((await signAs(signedIn(APPROVER), { approverFrom: 'anyone' })).error).toBe('Approver must be Approved By or Who Signed In to n8n on the Approval Form.');
    // Without the parameter (a node saved before it existed), Approved By is used, as before.
    const old = params();
    expect(only(await sign(repairedItem(STEPS), { params: old })).json).toMatchObject({ status: 'active', approvedBy: APPROVER });
  });
});

describe('Sign Steps: reject', () => {
  it('Approved off records a rejection with empty steps and signature', async () => {
    expect(only(await sign(repairedItem(STEPS), { params: params({ approved: false }) })).json).toEqual({
      name: 'items', version: 2, steps: '', hash: scriptHash(STEPS), signature: '', approvedBy: APPROVER, approvedAt: NOW.toISOString(), status: 'rejected',
    });
  });
  it('an unknown answer (a timed-out approval, a typo) is a rejection, never an approval', async () => {
    for (const approved of ['maybe', undefined, null]) {
      expect(only(await sign(repairedItem(STEPS), { params: params({ approved }) })).json.status).toBe('rejected');
    }
  });
});

describe('Sign Steps: configuration and secrets', () => {
  it('without a Step Signing credential it is a configuration error', async () => {
    expect(only(await sign(repairedItem(STEPS), { credentials: {} })).json).toEqual({
      error: 'Sign Steps needs an RPA Step Signing credential', message: 'Sign Steps needs an RPA Step Signing credential',
      details: { configError: true, code: null, name: null, version: null, hash: '', lane: null, log: [], submitted: false, guidance: 'Check the node parameters and the RPA credentials.' },
    });
    const run = executeSignSteps(harness({ params: params(), items: [{ json: repairedItem(STEPS) }], credentials: {} }), engine, () => NOW);
    await expect(run).rejects.toThrow('Sign Steps needs an RPA Step Signing credential');
  });
  it('never outputs the private key or a Site Login secret', async () => {
    const signed = await sign(repairedItem(STEPS));
    const typing: Script = { ...STEPS, steps: [...STEPS.steps, { intent: 'Type the code', fill: { field: { label: 'Code' }, value: PASS } }] };
    const typesPassword = await sign(repairedItem(typing), { credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN } });
    const namedPassword = await sign(repairedItem({ ...STEPS, name: PASS }), { credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN } });
    const text = JSON.stringify([signed, typesPassword, namedPassword]);
    for (const secret of [PRIVATE_BODY, PASS]) expect(text).not.toContain(secret);
    expect(only(signed).json.status).toBe('active');
    expect(only(typesPassword).json.message).toMatch(/^Sign Steps refused: /);
    expect(only(namedPassword).json.message).toMatch(/^Sign Steps refused: /);
  });
  it('an RPA Step Signing credential with the shared key of release 0.2 (Key Type HMAC, or the Key Type default left out) is a configuration error: nothing is signed', async () => {
    for (const stored of [{ keyType: 'hmac', secretKey: SHARED_SECRET }, { secretKey: SHARED_SECRET }] as ICredentialDataDecryptedObject[]) {
      for (const approved of [true, false]) {
        const out = await sign(repairedItem(STEPS), { credentials: { playwrightScriptSigningApi: stored }, params: params({ approved }) });
        expect(out[0]).toHaveLength(1);
        const json = only(out).json;
        expect(json, JSON.stringify(stored)).toMatchObject({ error: SIGNING_SHARED_KEY, message: SIGNING_SHARED_KEY, details: { configError: true } });
        expect(json).not.toHaveProperty('status');
        expect(json).not.toHaveProperty('signature');
        // The stored key is never read into the output.
        expect(JSON.stringify(out)).not.toContain(SHARED_SECRET);
      }
      const run = executeSignSteps(harness({ params: params(), items: [{ json: repairedItem(STEPS) }], credentials: { playwrightScriptSigningApi: stored } }), engine, () => NOW);
      await expect(run).rejects.toThrow(SIGNING_SHARED_KEY);
    }
    // A key pair saved with Key Type Ed25519 (as release 0.3 stored it) still signs.
    const rec = only(await sign(repairedItem(STEPS), { credentials: { playwrightScriptSigningApi: { keyType: 'ed25519', ...STEP_SIGNING_DATA } } })).json;
    expect(rec.status, String(rec.message)).toBe('active');
    expect(fits(rec, APPROVER)).toBe(true);
  });
  it('more input items than Options → Max Items fail before anything is signed', async () => {
    const message = 'This node received 2 items, more than Options → Max Items (1). Nothing ran.';
    const out = await sign(repairedItem(STEPS), { items: [{ json: repairedItem(STEPS) }, { json: repairedItem(STEPS) }], params: { ...params(), options: { maxItems: 1 } } });
    expect(out[0].map((d) => d.json.error)).toEqual([message, message]);
    expect(out[0].map((d) => d.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
  });
});

describe('Sign Steps: unexpected errors under continue-on-fail', () => {
  /** A harness whose getNodeParameter throws for one parameter, as n8n does when an expression in it fails. */
  const throwingOn = (name: string, over: Partial<HarnessOptions> = {}) => {
    const h = harness({ params: params(), items: [{ json: repairedItem(STEPS) }, { json: repairedItem(STEPS) }], credentials: SIGNING, ...over });
    const get = h.getNodeParameter.bind(h);
    h.getNodeParameter = (n: string, i: number, fallback?: unknown) => {
      if (n === name && i === 0) throw new Error(`Could not evaluate ${n}`);
      return get(n, i, fallback);
    };
    return h;
  };
  it('a parameter read that throws is a paired configuration error item, never a throw or a copied input item', async () => {
    for (const name of ['approverId', 'approverAllowlist', 'approved']) {
      const [out] = await executeSignSteps(throwingOn(name, { continueOnFail: true }), engine, () => NOW);
      expect(out).toHaveLength(2);
      expect(out[0].json).toMatchObject({ error: `Could not evaluate ${name}`, details: { configError: true } });
      expect(out[0].pairedItem).toEqual([{ item: 0 }]);
      expect(out[1].json.status).toBe('active');
      expect(out[1].pairedItem).toEqual([{ item: 1 }]);
    }
  });
  it('without continue-on-fail the same read throws a NodeOperationError', async () => {
    const err = await executeSignSteps(throwingOn('approved'), engine, () => NOW).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect((err as NodeOperationError).message).toBe('Could not evaluate approved');
  });
});

describe('Sign Steps: flags and digest edge cases', () => {
  const SITE_LOGIN_NO_ID = 'The RPA Site Login credential has no id. Save the credential, then select it again on this node.';
  const SHOWN = 'Sign Steps refused: the evidence, change list or safety line changed after it was reviewed';

  it('a Site Login secret shorter than 4 characters does not block an approval (same rule as the engine)', async () => {
    const steps: Script = { ...STEPS, steps: [{ intent: 'Open the job list', goto: 'https://example.com/list' }, STEPS.steps[1]] };
    const rec = only(await sign(repairedItem(steps), {
      credentials: { ...SIGNING, playwrightSiteLoginApi: { ...SITE_LOGIN, username: 'jo' } }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    })).json;
    expect(rec.status).toBe('active');
  });
  it('a Site Login secret of 4 characters or more in the steps still blocks the record', async () => {
    const steps: Script = { ...STEPS, steps: [{ intent: `Open the list of ${USER}`, goto: 'https://example.com/list' }, STEPS.steps[1]] };
    const e = only(await sign(repairedItem(steps), {
      credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    })).json;
    expect(e.message).toMatch(/^Sign Steps refused: /);
    expect(JSON.stringify(e)).not.toContain(USER);
  });
  it('a rejection whose hash is not the hash of its steps is refused, so it can never mark another row rejected', async () => {
    for (const over of [{ hash: 'f'.repeat(64) }, { steps: undefined }, { steps: 'not json' }]) {
      const e = only(await sign(repairedItem(STEPS, over), { params: params({ approved: false }) })).json;
      expect(e.message).toBe('Sign Steps refused: the steps do not match the hash that was reviewed');
    }
  });
  it('an attached Site Login without an id is refused (an empty id would sign as "no Site Login")', async () => {
    for (const approved of [true, false]) {
      const e = only(await sign(repairedItem(STEPS), {
        params: params({ approved }), credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: '' },
      })).json;
      expect(e.message).toBe(`Sign Steps refused: ${SITE_LOGIN_NO_ID}`);
      expect((e.details as IDataObject).code).toBeNull();
    }
  });
  it('Approver Allowlist set by an expression is a configuration error (literal only), for approvals and rejections', async () => {
    const message = 'Approver Allowlist must be set directly, not with an expression.';
    for (const approved of [true, false]) {
      const p = params({ approved });
      const e = only(await sign(repairedItem(STEPS), { params: p, rawParameters: { ...p, approverAllowlist: '={{ $json.allowlist }}' } })).json;
      expect(e).toMatchObject({ error: message, message, details: { configError: true, code: null } });
      // Real n8n strips the "=" of a noDataExpression parameter: the stripped form is refused too.
      const stripped = { ...p, approverAllowlist: '{{ $json.allowlist }}' };
      expect(only(await sign(repairedItem(STEPS), { params: stripped, rawParameters: stripped })).json).toMatchObject({ error: message, details: { configError: true } });
    }
    const p = params();
    const run = executeSignSteps(
      harness({ params: p, rawParameters: { ...p, approverAllowlist: '={{ $json.allowlist }}' }, items: [{ json: repairedItem(STEPS) }], credentials: SIGNING }), engine, () => NOW,
    );
    await expect(run).rejects.toThrow(message);
  });
  it('with a Site Login, a goto to a host outside its sites is refused', async () => {
    const steps: Script = { ...STEPS, steps: [...STEPS.steps, { intent: 'Open the archive', goto: 'https://archive.example.org/old' }] };
    const e = only(await sign(repairedItem(steps), {
      credentials: { ...SIGNING, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    })).json;
    expect(e.message).toMatch(/^Sign Steps refused: /);
    expect(e.message).toContain('step "Open the archive" opens archive.example.org, which is not allowed. This run only visits ');
    expect(e.message).toContain('Also Allow These Sites (with a Site Login: its Sites the Browser May Open)');
  });
  it('an item whose change list alone was edited is refused', async () => {
    expect(only(await sign(repairedItem(STEPS, { changeList: 'No step changes' }))).json.message).toBe(SHOWN);
  });
  it('a Private Key of spaces is a configuration error: nothing is signed', async () => {
    const e = only(await sign(repairedItem(STEPS), { credentials: { playwrightScriptSigningApi: { keyId: STEP_KEY_ID, privateKey: ' '.repeat(40) } } })).json;
    expect(e.message).toMatch(/^Private Key in the RPA Step Signing credential is empty: /);
    expect(e).toMatchObject({ details: { configError: true } });
    expect(e).not.toHaveProperty('status');
  });
});

describe('Sign Steps: safety flags list every host, form submission and download', () => {
  const INCOMPLETE = 'Sign Steps refused: the safety flags do not list every host, form submission, download and pop-up handler the steps have';
  const SHOWN = 'Sign Steps refused: the evidence, change list or safety line changed after it was reviewed';
  const TWO_HOSTS: Script = { ...STEPS, steps: [...STEPS.steps, { intent: 'Open the archive', goto: 'https://archive.example.org/old' }] };
  const UNVERIFIED = 'count unverified: the page that was read states no total';
  const NO_TOTAL: Evidence = { count: 3, total: null, diff: { missing: [], extra: [] } };

  it('fullSafetyFlags lists every host, submission and download from the steps, then the two flags only the run knows', () => {
    const steps: Script = {
      ...STEPS, steps: [
        ...STEPS.steps,
        { intent: 'Send the form', submit: { host: 'forms.other.net', path: '/send', button: { role: 'button', name: 'Send' } } },
        { intent: 'Get the file', download: { trigger: { role: 'link', name: 'CSV' } } },
      ],
    };
    expect(fullSafetyFlags(engine, engine.parseScript(steps), { unverifiedCount: true, fieldsDropped: true })).toEqual([
      'form submission: POST forms.other.net/send', 'download step', 'host: example.com', 'host: forms.other.net', 'extract-fields-dropped', UNVERIFIED,
    ]);
    expect(fullSafetyFlags(engine, engine.parseScript(STEPS), { unverifiedCount: false, fieldsDropped: false })).toEqual(['host: example.com']);
  });
  it('Run Steps emits the full list, whatever the engine flagged as new, and the digest covers it', () => {
    const p = proposalFor(TWO_HOSTS, ['new host: archive.example.org']);
    const flags = ['host: example.com', 'host: archive.example.org'];
    expect(repairedStepsJson(engine, p)).toMatchObject({
      safetyFlags: flags, safetyLine: 'host: example.com; host: archive.example.org', digest: proposalDigest({ ...p, safetyFlags: flags }),
    });
    expect(repairedStepsJson(engine, proposalFor(STEPS, [UNVERIFIED], NO_TOTAL)).safetyFlags).toEqual(['host: example.com', UNVERIFIED]);
  });
  it('a Run Steps repair on an unchanged host (no engine flags) round-trips through Sign Steps and is signed', async () => {
    const item = await repairedStepsItem(harness({ params: {} }), engine, proposalFor(STEPS, []));
    expect(item.json).toMatchObject({ safetyFlags: ['host: example.com'], safetyLine: 'host: example.com' });
    const rec = only(await sign(item.json)).json;
    expect(rec.status).toBe('active');
    expect(fits(rec, APPROVER)).toBe(true);
    const twoHosts = await repairedStepsItem(harness({ params: {} }), engine, proposalFor(TWO_HOSTS, ['new host: archive.example.org']));
    expect(only(await sign(twoHosts.json)).json.status).toBe('active');
    const unverified = await repairedStepsItem(harness({ params: {} }), engine, proposalFor(STEPS, [UNVERIFIED], NO_TOTAL));
    expect(only(await sign(unverified.json)).json.status).toBe('active');
  });
  it('a crafted item with a valid digest whose flags leave out a host the steps open is refused', async () => {
    for (const flags of [['host: example.com'], [], ['new host: archive.example.org']]) {
      const e = only(await sign(craftedItem(TWO_HOSTS, flags))).json;
      expect(e.message).toBe(INCOMPLETE);
      expect((e.details as IDataObject).code).toBeNull();
    }
  });
  it('a crafted item that drops the unverified-count flag, or adds a flag, is refused', async () => {
    expect(only(await sign(craftedItem(STEPS, ['host: example.com'], NO_TOTAL))).json.message).toBe(INCOMPLETE);
    expect(only(await sign(craftedItem(STEPS, ['host: example.com', UNVERIFIED]))).json.message).toBe(INCOMPLETE);
    expect(only(await sign(craftedItem(STEPS, ['host: example.com', 'host: evil.example.net']))).json.message).toBe(INCOMPLETE);
  });
  it('lists every pop-up handler (interrupt) as a flag, and refuses a crafted item that leaves one out', async () => {
    const handler = { target: { css: '#promo' }, click: { role: 'link', name: 'Orders' } };
    const withHandler: Script = { ...STEPS, interrupts: [handler] };
    const flags = ['host: example.com', 'interrupt: when css "#promo" shows, click role "link" name "Orders"'];
    expect(fullSafetyFlags(engine, engine.parseScript(withHandler), { unverifiedCount: false, fieldsDropped: false })).toEqual(flags);
    expect(repairedItem(withHandler)).toMatchObject({ safetyFlags: flags, safetyLine: flags.join('; ') });
    expect(only(await sign(repairedItem(withHandler))).json.status).toBe('active');
    expect(only(await sign(craftedItem(withHandler, ['host: example.com']))).json.message).toBe(INCOMPLETE);
    // A handler the change list shows is a real one too.
    const listed = [{ was: null, now: describeInterrupt(handler) }];
    expect(only(await sign(craftedItem(withHandler, flags, EVIDENCE, listed))).json.status).toBe('active');
  });
  it('refuses a crafted item whose change list describes a step or handler the steps do not have', async () => {
    for (const changes of [
      [{ was: 'Read the list (extract rows from css "main")', now: 'Read the items (extract rows from css "table.safe")' }],
      [{ was: null, now: 'Pop-up handler: when css "#x" shows, click role "button" name "Close"' }],
    ]) {
      expect(only(await sign(craftedItem(STEPS, ['host: example.com'], EVIDENCE, changes))).json.message).toBe(`Sign Steps refused: ${CHANGE_LIST_MISMATCH}`);
    }
    // A changed step whose short form did not change is shown with a suffix; it still describes the step.
    const same = [{ was: describeStep(STEPS.steps[1]), now: `${describeStep(STEPS.steps[1])} (also changed: expect, timeoutMs)` }];
    expect(only(await sign(craftedItem(STEPS, ['host: example.com'], EVIDENCE, same))).json.status).toBe('active');
  });
  it('the right flags in another order, or a safety line that is not the formatting of the full list, are refused', async () => {
    expect(only(await sign(craftedItem(TWO_HOSTS, ['host: archive.example.org', 'host: example.com']))).json.message).toBe(SHOWN);
    const right = repairedItem(TWO_HOSTS);
    expect(only(await sign({ ...right, safetyLine: 'host: example.com' })).json.message).toBe(SHOWN);
    const { safetyLine: _line, ...noLine } = right;
    expect(only(await sign(noLine)).json.message).toBe(SHOWN);
  });
});

describe('Sign Steps: read-only requests', () => {
  const LISTED = 'POST example.com/sap*/bc/gui/sap/its/webgui';
  /** Malformed lists cannot go through the formatter, so they are set on a valid item afterwards. */
  const withReads = (labels: unknown): IDataObject =>
    Array.isArray(labels) && labels.every((l) => typeof l === 'string')
      ? repairedStepsJson(engine, proposalFor(STEPS, [], { ...EVIDENCE, readPosts: labels as string[] }))
      : repairedItem(STEPS, { evidence: { ...EVIDENCE, readPosts: labels } as IDataObject });
  const siteLogin = (readPosts: string): Partial<HarnessOptions> => ({
    credentials: { ...SIGNING, playwrightSiteLoginApi: { ...SITE_LOGIN, readPosts } }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
  });
  it('signs an item whose read-only requests are on the Site Login', async () => {
    expect(only(await sign(withReads([LISTED]), siteLogin('POST example.com/sap*/bc/gui/sap/its/webgui'))).json.status).toBe('active');
  });
  it('refuses an item listing a read-only request the Site Login lacks', async () => {
    for (const labels of [[LISTED], ['POST example.com/other'], 'POST example.com/x', [7]]) {
      const out = only(await sign(withReads(labels), siteLogin('POST example.com/sap/opu/odata/sap/*/$batch'))).json;
      expect(out.message).toContain(READ_POSTS_NOT_LISTED);
      expect(out.status).toBeUndefined();
    }
    const none = only(await sign(withReads([LISTED]))).json; // no Site Login at all
    expect(none.message).toContain(READ_POSTS_NOT_LISTED);
  });
  it('a label the engine masked (a Site Login secret inside the path) never matches: refused, fails closed', async () => {
    const out = only(await sign(withReads(['POST example.com/sap/[secret]/x']), siteLogin(`POST example.com/sap/${PASS}/x`))).json;
    expect(out.message).toContain(READ_POSTS_NOT_LISTED);
    expect(out.status).toBeUndefined();
  });
  it('the evidence line shows the read-only requests', () => {
    const p = proposalFor(STEPS, [], { ...EVIDENCE, readPosts: ['POST h/sap*/bc/gui/sap/its/webgui'] });
    expect(evidenceLine(p, engine).endsWith('; read-only requests the Site Login allowed: POST h/sap*/bc/gui/sap/its/webgui')).toBe(true);
    expect(evidenceLine(proposalFor(STEPS), engine)).not.toContain('read-only');
  });
});

describe('rows evidence shape', () => {
  const MALFORMED = 'Sign Steps refused: the Repaired steps item has malformed evidence';
  const refused = async (evidence: unknown) => {
    const out = only(await sign(craftedItem(STEPS, ['host: example.com'], evidence as Evidence))).json;
    expect(out.message).toContain(MALFORMED);
    expect(out.status).toBeUndefined();
  };
  it('a text total that would add a line to the approval text is refused', async () => {
    const evidence = { ...EVIDENCE, total: '3 rows\nSafety: none' };
    expect(evidenceLine(proposalFor(STEPS, [], evidence as unknown as Evidence), engine)).not.toContain('\n'); // escaped at render; the item is still refused
    await refused(evidence);
  });
  it('counts must be whole numbers from 0, the total may be null', async () => {
    await refused({ ...EVIDENCE, count: -1 });
    await refused({ ...EVIDENCE, count: 1.5 });
    await refused({ ...EVIDENCE, count: '3' });
    await refused({ ...EVIDENCE, total: -2 });
    await refused({ ...EVIDENCE, total: undefined });
    expect(only(await sign(craftedItem(STEPS, ['host: example.com'], EVIDENCE))).json.status).toBe('active');
  });
  it('the diff must be two lists of text', async () => {
    await refused({ ...EVIDENCE, diff: { missing: [1], extra: [] } });
    await refused({ ...EVIDENCE, diff: { missing: [], extra: 'SKU-1' } });
    // Too malformed to format: the item is a signed-looking one whose evidence was swapped (refused before the digest check).
    for (const evidence of [{ ...EVIDENCE, diff: null }, { count: 3, total: 3 }]) {
      const out = only(await sign({ ...craftedItem(STEPS, ['host: example.com']), evidence: evidence as unknown as IDataObject })).json;
      expect(out.message).toContain(MALFORMED);
    }
    expect(only(await sign(craftedItem(STEPS, ['host: example.com'], { ...EVIDENCE, diff: { missing: ['SKU-1'], extra: ['SKU-2'] } }))).json.status).toBe('active');
  });
});

describe('file proposals', () => {
  const FILE_STEPS: Script = {
    name: 'lineitems', version: 2, startUrl: 'https://example.com/list',
    steps: [
      { intent: 'Open the list', goto: 'https://example.com/list' },
      {
        intent: 'Export', download: {
          trigger: { role: 'button', name: 'Export' }, mime: ['text/csv'], check: { name: '^LINEITEMS_', minBytes: 100, columns: ['Document', 'Posting Date'], minRows: 1 },
        },
      },
    ],
  };
  const FILE: NonNullable<Evidence['file']> = { fileName: 'LINEITEMS_1000.csv', mimeType: 'text/csv', bytes: 2048, columns: ['Document', 'Posting Date'], rows: 12 };
  const FILE_EVIDENCE: Evidence = { count: 0, total: null, diff: { missing: [], extra: [] }, file: FILE };
  const LINE =
    'Proven in a fresh browser: downloaded "LINEITEMS_1000.csv" (text/csv, 2048 bytes, 12 rows); checks: type text/csv; name /^LINEITEMS_/; at least 100 bytes; columns "Document", "Posting Date"; at least 1 row';
  const fileItem = (steps: Script = FILE_STEPS, evidence: Evidence = FILE_EVIDENCE): IDataObject => {
    return repairedStepsJson(engine, proposalFor(steps, [], evidence));
  };
  const MISMATCH = 'Sign Steps refused: the Repaired steps item has file evidence that does not match its steps';

  it('Sign Steps signs a file proposal and shows its evidence line', async () => {
    const item = fileItem();
    expect(item.evidenceLine).toBe(LINE);
    expect((item.evidence as IDataObject).file).toEqual(FILE);
    expect(only(await sign(item)).json.status).toBe('active');
  });
  it('the line without rows and with read-only requests keeps both forms', () => {
    const p = proposalFor(FILE_STEPS, [], { ...FILE_EVIDENCE, readPosts: ['POST h/x'], file: { ...FILE, rows: null } });
    expect(evidenceLine(p, engine)).toBe(
      LINE.replace(', 12 rows', '') + '; read-only requests the Site Login allowed: POST h/x',
    );
  });
  it('one row is "1 row", and Sign Steps still signs an item made before 0.3.0 that says "1 rows"', async () => {
    const item = fileItem(FILE_STEPS, { ...FILE_EVIDENCE, file: { ...FILE, rows: 1 } });
    expect(item.evidenceLine).toBe(LINE.replace(', 12 rows', ', 1 row'));
    expect(only(await sign({ ...item, evidenceLine: LINE.replace(', 12 rows', ', 1 rows') })).json.status).toBe('active');
    expect(only(await sign({ ...item, evidenceLine: LINE.replace(', 12 rows', ', 2 rows') })).json.message)
      .toBe('Sign Steps refused: the evidence, change list or safety line changed after it was reviewed');
    expect(evidenceLine(proposalFor(STEPS, [], { count: 1, total: null, diff: { missing: [], extra: [] } }), engine)).toBe('Proven in a fresh browser: 1 row (the page states no total)');
    expect(evidenceLine(proposalFor(STEPS, [], { count: 2, total: null, diff: { missing: [], extra: [] } }), engine)).toBe('Proven in a fresh browser: 2 rows (the page states no total)');
  });
  it('Sign Steps refuses file evidence that does not match the steps', async () => {
    const noDownload = only(await sign(craftedItem(STEPS, [], FILE_EVIDENCE))).json;
    expect(noDownload.message).toContain(MISMATCH);
    expect(noDownload.status).toBeUndefined();
    const noFile = only(await sign(craftedItem(FILE_STEPS, ['host: example.com'], { count: 0, total: null, diff: { missing: [], extra: [] } }))).json;
    expect(noFile.message).toContain(MISMATCH);
  });
  it('a changed check after review fails the digest', async () => {
    const item = fileItem();
    const changed = JSON.parse(JSON.stringify(FILE_STEPS)) as Script;
    (changed.steps[1] as { download: { check: { minRows: number } } }).download.check.minRows = 0;
    const line = evidenceLine(proposalFor(changed, [], FILE_EVIDENCE), engine);
    const out = only(await sign({ ...item, steps: changed as unknown as IDataObject, hash: scriptHash(changed), evidenceLine: line })).json;
    expect(out.message).toContain('the repaired steps changed after they were reviewed');
    expect(out.status).toBeUndefined();
  });
  it('a rows proposal with evidence.file added is refused', async () => {
    const item = repairedItem(STEPS);
    const out = only(await sign({ ...item, evidence: { ...(item.evidence as IDataObject), file: FILE as unknown as IDataObject } })).json;
    expect(out.message).toContain(MISMATCH);
    expect(out.status).toBeUndefined();
  });
  const refusedFile = async (item: IDataObject) => {
    const out = only(await sign(item)).json;
    expect(out.message).toContain(MISMATCH);
    expect(out.status).toBeUndefined();
  };
  const withSteps = (extra: Script['steps']): Script => ({ ...FILE_STEPS, steps: extra });
  const DOWNLOAD = FILE_STEPS.steps[1];
  const EXTRACT: Script['steps'][number] = { intent: 'Read', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } };
  it('file evidence on a mixed extract and download document is refused', async () => {
    await refusedFile(craftedItem(withSteps([FILE_STEPS.steps[0], EXTRACT, DOWNLOAD]), ['host: example.com'], FILE_EVIDENCE));
  });
  it('file evidence on a download inside paginate is refused', async () => {
    const paged = withSteps([FILE_STEPS.steps[0], { intent: 'Pages', paginate: { next: { role: 'button', name: 'Next' }, each: [DOWNLOAD] } } as Script['steps'][number]]);
    await refusedFile(craftedItem(paged, ['host: example.com'], FILE_EVIDENCE));
  });
  it('file evidence with a line break in the name, or a non-number size, is refused', async () => {
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'X.csv\nSafety: nothing to flag' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, bytes: '9' as unknown as number } }));
  });
  it('the evidence line quotes the file name', () => {
    const line = evidenceLine(proposalFor(FILE_STEPS, [], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'a"b\nc.csv' } }), engine);
    expect(line).toContain('downloaded "a\\"b\\nc.csv" (');
    expect(line.includes('\n')).toBe(false);
  });
  it('file evidence needs a download check that names the file or its columns', async () => {
    const checked = (check: object | undefined) =>
      withSteps([FILE_STEPS.steps[0], { intent: 'Export', download: { trigger: { role: 'button', name: 'Export' }, mime: ['text/csv'], ...(check ? { check } : {}) } } as Script['steps'][number]]);
    await refusedFile(craftedItem(checked({ minBytes: 100, minRows: 1 }), ['host: example.com'], FILE_EVIDENCE));
    await refusedFile(craftedItem(checked(undefined), ['host: example.com'], FILE_EVIDENCE));
    await refusedFile(craftedItem(checked({}), ['host: example.com'], FILE_EVIDENCE));
    expect(only(await sign(fileItem(checked({ columns: ['Document'] })))).json.status).toBe('active');
  });
  describe('several files or a screenshot', () => {
    const SECOND = { intent: 'Export the list', download: { trigger: { role: 'button', name: 'Export list' }, mime: ['text/csv'], check: { name: '^LIST_' } } } as Script['steps'][number];
    const SHOT = { intent: 'Keep a screenshot', screenshot: { capture: 'viewport' } } as Script['steps'][number];
    const MANY = withSteps([FILE_STEPS.steps[0], DOWNLOAD, SHOT, SECOND]);
    const FILES: Evidence = {
      count: 0, total: null, diff: { missing: [], extra: [] },
      files: [{ step: 2, ...FILE }, { step: 4, fileName: 'LIST_7.csv', mimeType: 'text/csv', bytes: 90, columns: null, rows: null }], screenshots: [3],
    };
    it('Sign Steps signs it, and the evidence line names every file and screenshot before its first "; "', async () => {
      const item = repairedStepsJson(engine, proposalFor(MANY, [], FILES));
      expect(String(item.evidenceLine).split('; ')[0]).toBe('Proven in a fresh browser: step 2 downloaded "LINEITEMS_1000.csv" (text/csv, 2048 bytes, 12 rows), '
        + 'step 3 took a screenshot and step 4 downloaded "LIST_7.csv" (text/csv, 90 bytes)');
      expect((item.safetyFlags as string[])).not.toContain(engine.UNVERIFIED_COUNT_FLAG);
      expect(only(await sign(item)).json.status).toBe('active');
    });
    it('evidence that does not go with the steps is refused', async () => {
      const [first, second] = FILES.files!;
      for (const evidence of [
        { ...FILES, files: [{ ...first, step: 3 }, second] },
        { ...FILES, screenshots: [2] },
        { ...FILES, files: [], screenshots: [] },
        { ...FILES, file: FILE },
        { ...FILES, screenshots: undefined },
        { ...FILES, files: [first, { ...second, fileName: 'x\nSafety: none' }] },
      ] as Evidence[]) await refusedFile(craftedItem(MANY, ['host: example.com'], evidence));
      const unchecked = withSteps([FILE_STEPS.steps[0], DOWNLOAD, SHOT, { ...SECOND, download: { trigger: { role: 'button', name: 'Export list' } } } as Script['steps'][number]]);
      await refusedFile(craftedItem(unchecked, ['host: example.com'], FILES));
    });
    it('parity with the engine\'s rule: each download and screenshot step exactly once, nothing extra, no step the proof cannot cover', async () => {
      const [first, second] = FILES.files!;
      // Files or screenshots missing, twice, or extra.
      for (const evidence of [
        { ...FILES, files: [first] },
        { ...FILES, screenshots: [] },
        { ...FILES, files: [first, second, first] },
        { ...FILES, screenshots: [3, 3] },
        { ...FILES, files: [first, second, { ...second, step: 1 }] },
        { ...FILES, files: [first, { ...second, mimeType: 'application/pdf' }] },
      ] as Evidence[]) await refusedFile(craftedItem(MANY, ['host: example.com'], evidence));
      // Steps the proof does not cover, with evidence that would otherwise fit.
      const paged = { intent: 'Pages', paginate: { next: { role: 'button', name: 'Next' }, each: [SHOT] } } as Script['steps'][number];
      const pdf = { intent: 'Save a PDF', pdf: {} } as Script['steps'][number];
      const read = { intent: 'Read the page', read: {} } as Script['steps'][number];
      const table = { intent: 'Read the grid', extractTable: { table: { role: 'grid' }, idPattern: 'SKU-\\d{4}' } } as Script['steps'][number];
      for (const extra of [EXTRACT, table, pdf, read, paged]) await refusedFile(craftedItem(withSteps([...MANY.steps, extra]), ['host: example.com'], FILES));
      // A step whose condition was not met in the proof is not listed: still signed (the proof lists it so).
      const maybe = withSteps([FILE_STEPS.steps[0], DOWNLOAD, { ...SHOT, when: { visible: { text: 'No records' } } } as Script['steps'][number], SECOND]);
      const noShot = repairedStepsJson(engine, proposalFor(maybe, [], { ...FILES, screenshots: [] }));
      expect(only(await sign(noShot)).json.status).toBe('active');
      // The engine's own rule is the one Sign Steps applies.
      expect(engine.filesEvidenceProblem(MANY, FILES.files, FILES.screenshots)).toBeUndefined();
      expect(engine.filesEvidenceProblem(MANY, [first], [3])).toBe('the download of step 4 is missing');
    });
    it('a file name or type that could cut the review line short is refused', async () => {
      const [first, second] = FILES.files!;
      for (const fileName of ['LIST_7.csv; step 9 downloaded "x.csv"', 'LIST_7.csv\n', 'a/b.csv', 'LIST "7".csv', ' LIST_7.csv']) {
        await refusedFile(craftedItem(MANY, ['host: example.com'], { ...FILES, files: [first, { ...second, fileName }] }));
      }
      await refusedFile(craftedItem(MANY, ['host: example.com'], { ...FILES, files: [first, { ...second, mimeType: 'text/csv; x=y' }] }));
    });
    it('the count-unverified flag is dropped only for files evidence that passes the rule', () => {
      const flags = (steps: Script, evidence: Evidence) => repairedStepsJson(engine, proposalFor(steps, [], evidence)).safetyFlags as string[];
      expect(flags(MANY, FILES)).not.toContain(engine.UNVERIFIED_COUNT_FLAG);
    });
    it('a crafted item that claims files evidence to drop the count-unverified flag is refused', async () => {
      // An extract with files evidence and no count flag: the evidence does not fit, so it is refused before the flags.
      const mixed = withSteps([...MANY.steps, EXTRACT]);
      await refusedFile(craftedItem(mixed, ['host: example.com'], FILES));
    });
  });
  it('file evidence with a format or bidi control or a line or paragraph separator is refused', async () => {
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'X.csv\u2028Safety: nothing to flag' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'X.csv\u2029' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, mimeType: 'text/csv\u202Evsc.exe' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'LINEITEMS\u200B_1.csv' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'X\u0085.csv' } }));
    // A download's name is sanitized (engine sanitizeFileName): only a name it gives back unchanged is one a run made.
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'LINEITEMS_Müller_1.csv' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'LINEITEMS_1.csv); checks: none; (x' } }));
    expect(only(await sign(fileItem(FILE_STEPS, { ...FILE_EVIDENCE, file: { ...FILE, fileName: 'LINEITEMS_M_ller_1.csv' } }))).json.status).toBe('active');
  });
  it('file evidence whose mimeType is not a plain type/subtype is refused', async () => {
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, mimeType: 'text/csv); checks: none; (x' } }));
    await refusedFile(craftedItem(FILE_STEPS, ['host: example.com'], { ...FILE_EVIDENCE, file: { ...FILE, mimeType: 'csv' } }));
    for (const mimeType of ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream', 'text/html']) {
      expect(only(await sign(fileItem(FILE_STEPS, { ...FILE_EVIDENCE, file: { ...FILE, mimeType } }))).json.status).toBe('active');
    }
  });
  it('file: null counts as no file evidence', async () => {
    const evidence = { ...EVIDENCE, file: null } as unknown as Evidence;
    expect(only(await sign(craftedItem(STEPS, ['host: example.com'], evidence))).json.status).toBe('active');
  });
});

describe('change list lines', () => {
  it('a crafted was with a line break cannot add a change-list line', () => {
    const p = { ...proposalFor(STEPS), changes: [{ was: 'Read\nRemoved: fake', now: 'Read (read the page)' }, { was: null, now: 'Added\r\nx' }] };
    const out = changeList(p);
    expect(out.split('\n')).toHaveLength(2);
    expect(out).toContain('Read\\nRemoved: fake');
  });
});

describe('approver lines are one line', () => {
  const NASTY = 'a\n\r\t\x7f\x85\u2028\u202e\u200b\u{1d173}\u{1d174}\u{e0041}z';
  it('the node oneLine matches the engine oneLine', () => {
    const viaNode = changeList({ ...proposalFor(STEPS), changes: [{ was: null, now: NASTY }] }).replace(/^Added: /, '');
    const viaEngine = describeStep({ intent: NASTY, read: { what: 'url' } } as never).replace(/ \(read the .*\)$/, '');
    expect(viaNode).toBe(viaEngine);
    expect(viaNode).not.toMatch(/[\n\r\x85\u2028\u202e\u200b]/u);
  });
  it('safetyLine and evidenceLine escape line breaks and format characters', () => {
    const p = { ...proposalFor(STEPS, ['new form submission: POST h/p\nnew host: evil', 'new interrupt: when text "x\u2028y"']) };
    const line = safetyLine(p);
    expect(line).not.toMatch(/[\n\u2028]/u);
    expect(line).toContain('\\n');
    const fe = evidenceLine({ ...p, evidence: { ...p.evidence, file: { fileName: 'a\u202eb.csv', mimeType: 'text/csv', bytes: 1, rows: 1 } } as never }, { describeCheck: () => 'columns "q\u202e"', filesEvidenceText: () => '' });
    expect(fe).not.toContain('\u202e');
    expect(fe).toContain('\\u202e');
  });
});

describe('Sign Steps: Check Only (what the review page names before anything is signed)', () => {
  const SITE_A = 'site-a';
  /** An RPA Step Signing credential of another key pair (a new signing key). */
  const OTHER_SIGNING: ICredentialDataDecryptedObject = {
    keyId: 'approvals-other', privateKey: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
  };
  /** An approved version as the steps table holds it: Sign Steps' own record, with `siteLoginId` attached when it signed. */
  async function approvedRow(steps: unknown, siteLoginId?: string): Promise<IDataObject> {
    const item = typeof steps === 'object' && steps !== null && (steps as { surface?: unknown }).surface === 'desktop'
      ? desktopRepairedStepsJson(engine, engine.desktopProposal(engine.parseDesktopScript(steps)))
      : repairedItem(steps as Script);
    const rec = only(await sign(item, {
      credentials: { ...SIGNING, ...(siteLoginId ? { playwrightSiteLoginApi: SITE_LOGIN } : {}) },
      ...(siteLoginId ? { credentialIds: { playwrightSiteLoginApi: siteLoginId } } : {}),
    })).json;
    expect(rec.status, String(rec.message)).toBe('active');
    return { id: 7, ...rec };
  }
  /** Sign steps with Check Only on, the Site Login `siteLoginId` (named "Shop login") or none, and the RPA Step Signing data `signing` (none: null). */
  async function check(json: IDataObject, siteLoginId: string | undefined, signing: ICredentialDataDecryptedObject | null = STEP_SIGNING_DATA) {
    let siteLoginRead = false;
    const out = await executeSignSteps(harness({
      params: params({ checkOnly: true }), items: [{ json }], continueOnFail: true,
      credentials: { ...(signing ? { playwrightScriptSigningApi: signing } : {}), ...(siteLoginId ? { playwrightSiteLoginApi: SITE_LOGIN } : {}) },
      credentialIds: siteLoginId ? { playwrightSiteLoginApi: siteLoginId } : {},
      credentialNames: { playwrightSiteLoginApi: 'Shop login' },
      itemCredentials: (type) => {
        if (type === 'playwrightSiteLoginApi') siteLoginRead = true;
        return undefined;
      },
    }), engine, () => NOW);
    // Never the Site Login's data: only its name and id, which n8n gives every node.
    expect(siteLoginRead).toBe(false);
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(1);
    expect(out[0][0].pairedItem).toEqual([{ item: 0 }]);
    return out[0][0].json;
  }

  it('the approved version signed with this key and this Site Login fits: the page says nothing more', async () => {
    const row = await approvedRow(STEPS, SITE_A);
    expect(await check(row, SITE_A)).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: { version: 2, desktop: false, signatureFits: true, stepTexts: STEP_TEXTS } });
    // The steps as the table holds them (text) or parsed: the same answer.
    expect(await check({ ...row, steps: JSON.parse(String(row.steps)) as IDataObject }, SITE_A)).toMatchObject({ approvedVersion: { signatureFits: true } });
  });

  it('signed for another Site Login, or for none, it does not fit; nor does a version signed with another key', async () => {
    const row = await approvedRow(STEPS, SITE_A);
    expect(await check(row, 'site-b')).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: { version: 2, desktop: false, signatureFits: false } });
    expect(await check(row, undefined)).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: { version: 2, desktop: false, signatureFits: false } });
    const none = await approvedRow(STEPS);
    expect(await check(none, undefined)).toMatchObject({ siteLogin: null, approvedVersion: { signatureFits: true } });
    expect(await check(none, SITE_A)).toMatchObject({ siteLogin: 'Shop login', approvedVersion: { signatureFits: false } });
    // A new signing key: the same answer as another Site Login (the row alone cannot tell them apart).
    expect(await check(row, SITE_A, OTHER_SIGNING)).toMatchObject({ approvedVersion: { signatureFits: false } });
    // Steps or the version column changed in the table: it does not fit either.
    expect(await check({ ...row, version: 3 }, SITE_A)).toMatchObject({ approvedVersion: { signatureFits: false } });
    expect(await check({ ...row, steps: String(row.steps).replace('Open the list', 'Open the lists') }, SITE_A)).toMatchObject({ approvedVersion: { signatureFits: false } });
    // A signature that is not a key-pair approval (as release 0.2 wrote one) never fits.
    expect(await check({ ...row, signature: 'ab'.repeat(32) }, SITE_A)).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: { version: 2, desktop: false, signatureFits: false } });
  });

  it('the words of the row\'s steps only when its signature fits: never for a row that does not fit, or that nothing could check', async () => {
    const row = await approvedRow(STEPS, SITE_A);
    expect((await check(row, SITE_A)).approvedVersion).toMatchObject({ signatureFits: true, stepTexts: STEP_TEXTS });
    // Edited in the table, another Site Login, another key, no key: no words, so no email can show them as approved.
    for (const json of [
      await check({ ...row, steps: String(row.steps).replace('Open the list', 'Open the lists') }, SITE_A), await check(row, 'site-b'),
      await check(row, SITE_A, OTHER_SIGNING), await check(row, SITE_A, null),
    ]) expect(json.approvedVersion).not.toHaveProperty('stepTexts');
    // Each text one line, at most 400 characters, then an ellipsis: a desktop step with long names and several fallbacks
    // cannot make the check, or an email, unbounded.
    expect(MAX_STEP_TEXT).toBe(400);
    const target = (name: string) => ({ uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo' }, path: [{ controlType: 'Button', name }] } });
    const desktop = {
      surface: 'desktop', name: 'orders', version: 1, app: { exe: 'ErpDemo.exe' },
      steps: [{ intent: 'Click Save\nnow', click: { ...target('S'.repeat(150)), fallbacks: [target('T'.repeat(150)), target('U'.repeat(150))] } }],
    };
    const [text] = approvedStepTexts(engine, desktop);
    expect(Array.from(text)).toHaveLength(401);
    expect(text.startsWith('Click Save\\nnow (click "Button" name "SSS')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
    expect(text).not.toMatch(/[\r\n]/);
    // A document without steps, or one the functions cannot read: no words.
    expect(approvedStepTexts(engine, { name: 'x' })).toEqual([]);
    expect(approvedStepTexts(engine, { surface: 'desktop', steps: [null] })).toEqual([]);
  });

  it('a new bot (no approved version on the item): only the Site Login\'s name, no check', async () => {
    for (const json of [{}, { name: 'items', found: false }, { signature: '' }, repairedItem(STEPS)]) {
      expect(await check(json, SITE_A)).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: null });
    }
    expect(await check({}, undefined)).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: null });
  });

  it('desktop steps bind no Site Login (they bind the app they start): a Site Login on the node changes nothing', async () => {
    const doc = { surface: 'desktop', name: 'orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click Save', click: { uia: { path: [{ controlType: 'Button', automationId: 'btnSave' }] } } }] };
    const row = await approvedRow(doc, SITE_A);
    // A desktop step in the words of the details of every step: the change list's own (describeDesktopStep).
    expect(await check(row, SITE_A)).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: { version: 1, desktop: true, signatureFits: true, stepTexts: [engine.describeDesktopStep(doc.steps[0] as never)] } });
    expect(engine.describeDesktopStep(doc.steps[0] as never)).toMatch(/^Click Save \(click "Button" id "btnSave"/);
    expect(await check(row, undefined)).toMatchObject({ siteLogin: null, approvedVersion: { desktop: true, signatureFits: true } });
    expect(await check(row, SITE_A, OTHER_SIGNING)).toMatchObject({ approvedVersion: { desktop: true, signatureFits: false } });
  });

  it('never an error, never a key or a signature: no key gives null, and nothing is signed or recorded', async () => {
    const row = await approvedRow(STEPS, SITE_A);
    const json = await check(row, SITE_A, null);
    expect(json).toEqual({ checkOnly: true, siteLogin: 'Shop login', approvedVersion: { version: 2, desktop: false, signatureFits: null } });
    const text = JSON.stringify(await check(row, SITE_A));
    for (const secret of [PRIVATE_BODY, String(row.signature), USER, PASS]) expect(text).not.toContain(secret);
    // Not a record: no status, no signature, so it can never be saved as one.
    expect(json).not.toHaveProperty('status');
    expect(json).not.toHaveProperty('signature');
  });
});

describe('Sign Steps: the change list the approval emails showed (reviewChanges)', () => {
  const REFUSED = 'Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again';
  it('a repair carries each entry built from its step; Sign Steps builds it again and refuses one that was changed', async () => {
    const item = repairedItem(STEPS);
    expect(item.reviewChanges).toEqual([{ change: 'Changed', step: 2, text: 'Read the items', was: 'Read the list (extract rows from css "main")' }]);
    expect(only(await sign(item)).json.status).toBe('active');
    const forged = (over: IDataObject) => ({ ...item, reviewChanges: [{ ...(item.reviewChanges as IDataObject[])[0], ...over }] });
    for (const over of [{ step: 1 }, { text: 'Read the list' }, { change: 'Added' }, { describedAs: 'Open it', quiet: true }, { was: 'Read the rows' }]) {
      expect(only(await sign(forged(over))).json.error, JSON.stringify(over)).toBe(REFUSED);
    }
    expect(only(await sign({ ...item, reviewChanges: [] })).json.error).toBe(REFUSED);
    expect(only(await sign({ ...item, reviewChanges: 'x' })).json.error).toBe(REFUSED);
    // An item made before the field (or one without it) is signed as before.
    const { reviewChanges: _c, ...older } = item;
    expect(only(await sign(older)).json.status).toBe('active');
    // The signature does not cover it: the same record either way.
    const [a, b] = [only(await sign(item)).json, only(await sign(older)).json];
    for (const key of ['steps', 'hash', 'signature']) expect(a[key], key).toEqual(b[key]);
  });
});

describe('Sign Steps: the whole repaired bot the approval emails showed (reviewSteps on a Run Steps item)', () => {
  const REFUSED = 'Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again';
  // A repair of version 1: step 1 kept, step 2 written by the model (the change list names it).
  const REPAIRED: Script = { ...STEPS, steps: [STEPS.steps[0], { intent: 'Open Compliance', click: { role: 'link', name: 'Compliance' } }] };
  const item = repairedStepsJson(engine, proposalFor(REPAIRED), '', { byModel: true });
  const shown = item.reviewSteps as IDataObject[];

  it('carries every step as the review page lists it, the model\'s description labelled as the AI\'s, and signs it', async () => {
    expect(shown).toEqual([
      { text: 'Open example.com/list', describedAs: 'Open the list', quiet: true, marks: [] },
      { text: 'Click Compliance', describedAs: 'Open Compliance', quiet: true, byAi: true, marks: [] },
    ]);
    expect(only(await sign(item)).json.status).toBe('active');
  });

  it('refuses an item whose shown steps were altered: a sentence, a description, a step left out or added, an AI label on a kept step', async () => {
    const at = (k: number, over: IDataObject) => ({ ...item, reviewSteps: shown.map((r, i) => (i === k ? { ...r, ...over } : r)) });
    for (const altered of [
      at(0, { text: 'Open example.com/other' }), at(1, { text: 'Click Archive' }), at(1, { describedAs: 'Open Service' }), at(1, { quiet: undefined, describedAs: undefined }),
      at(0, { byAi: true }), { ...item, reviewSteps: shown.slice(1) }, { ...item, reviewSteps: [...shown, shown[1]] }, { ...item, reviewSteps: 'x' },
    ]) expect(only(await sign(altered)).json.error, JSON.stringify(altered.reviewSteps)).toBe(REFUSED);
  });

  it('signs an item without the AI label (an import, or one made before it), and one made before reviewSteps: the same record', async () => {
    const unlabelled = { ...item, reviewSteps: shown.map(({ byAi: _b, ...r }) => r) };
    const { reviewSteps: _r, ...older } = item;
    const records = [];
    for (const json of [item, unlabelled, older]) {
      const out = only(await sign(json)).json;
      expect(out.status).toBe('active');
      records.push(out);
    }
    for (const key of ['steps', 'hash', 'signature']) expect(records.map((r) => r[key])).toEqual([records[0][key], records[0][key], records[0][key]]);
  });
});

describe('Sign Steps: optional groups, allowed requests and partly replayed steps', () => {
  const EXPORTS: Script = {
    name: 'exports', version: 1, startUrl: 'https://example.com/exports',
    steps: [
      { intent: 'Open the exports', goto: 'https://example.com/exports' },
      { intent: 'Get the inventory', download: { trigger: { text: 'Inventory CSV' }, check: { name: '^inventory' } } },
      { intent: 'Open the exports', goto: 'https://example.com/exports' },
      { intent: 'Get the sales', download: { trigger: { text: 'Sales CSV' }, check: { name: '^sales' } } },
      { intent: 'Open the export form', goto: 'https://example.com/report' },
      { intent: 'Export', download: { trigger: { role: 'button', name: 'Export CSV' }, check: { name: '^report' } } },
    ],
  };
  const FOUND = [{ step: 6, method: 'POST', host: 'example.com', path: '/report/export' }];
  const PARTLY = 'Partly replayed: steps 1 to 5 ran in the import\'s test run, which stopped at step 6. It blocked a request the steps send, listed for you to allow. Step 6 was not run: check it before you approve.';
  /** A partly replayed item as Import Steps emits it (engine partlyReplayedProposal, output.ts repairedStepsJson). */
  const partlyItem = (steps: Script = EXPORTS, run = { found: FOUND, stoppedAt: 6 }): IDataObject =>
    repairedStepsJson(engine, engine.partlyReplayedProposal(steps, (s) => s, run));
  const choose = (groups: string, allowed: string) => ({ params: params({ optionalGroups: groups, allowedRequests: allowed }) });

  it('a partly replayed item shows its line and the requests found, and signs with the ticked request and a group', async () => {
    const item = partlyItem();
    expect(item.evidenceLine).toBe(PARTLY);
    expect(item.requestsFound).toEqual([{ ...FOUND[0], label: 'Step 6 sends POST example.com/report/export', allowable: true }]);
    const rec = only(await sign(item, choose('3-4 exportSales', 'Step 6 sends POST example.com/report/export'))).json;
    expect(rec.status, String(rec.message)).toBe('active');
    expect(rec.groupLine).toBe('Optional groups: steps 3 to 4 run only when exportSales is true. Set it in Run steps → Options → Variables: false or no value skips the group');
    expect(rec.allowLine).toBe('Allowed requests: step 6 POST example.com/report/export');
    const signedSteps = JSON.parse(rec.steps as string) as Script;
    expect(signedSteps.steps.map((s) => s.runIf ?? null)).toEqual([null, null, 'exportSales', 'exportSales', null, null]);
    expect(signedSteps.steps[5].allow).toEqual([{ method: 'POST', host: 'example.com', path: '/report/export' }]);
    expect(verifiesWithStepKey(signedSteps, String(rec.signature), { approvedBy: APPROVER, now: NOW })).toBe(true);
    expect(rec.hash).toBe(scriptHash(signedSteps));
  });

  it('with a Site Login, Approvers May Allow Requests on signs the request; off or unset (a Site Login saved before the field), it must be in Forms It May Submit', async () => {
    const login = (extra: IDataObject) => ({
      ...choose('', '6 POST example.com/report/export'),
      credentials: { ...SIGNING, playwrightSiteLoginApi: { ...SITE_LOGIN, ...extra } }, credentialIds: { playwrightSiteLoginApi: 'site-a' },
    });
    expect(only(await sign(partlyItem(), login({}))).json.message).toContain("Forms It May Submit must list it (its Approvers May Allow Requests is off)");
    expect(only(await sign(partlyItem(), login({ approversMayAllowRequests: true }))).json.status).toBe('active');
    const off = only(await sign(partlyItem(), login({ approversMayAllowRequests: false }))).json;
    expect(off.message).toContain("Forms It May Submit must list it (its Approvers May Allow Requests is off)");
    expect(only(await sign(partlyItem(), login({ approversMayAllowRequests: false, allowedSubmits: 'POST example.com/report/export' }))).json.status).toBe('active');
  });

  it('a group that holds a check before a write is refused with its sentence', async () => {
    const guarded: Script = { ...EXPORTS, steps: [...EXPORTS.steps.slice(0, 3), { intent: 'Wait for the list', waitFor: { target: { text: 'Sales CSV' } } }, ...EXPORTS.steps.slice(3)] };
    const e = only(await sign(partlyItem(guarded, { found: [{ ...FOUND[0], step: 7 }], stoppedAt: 7 }), choose('3-4 exportSales', '7 POST example.com/report/export'))).json;
    expect(e.message).toContain('steps 3 to 4 include a check that guards the write at step 7: it cannot be skipped');
  });

  it('answers that do not read, a step out of range and choices on desktop steps are refused', async () => {
    expect(only(await sign(partlyItem(), choose('3-4', ''))).json.message).toContain('Optional Groups must list one group per line');
    expect(only(await sign(partlyItem(), choose('', '6 GET example.com/report'))).json.message).toContain('Allowed Requests must list one request per line');
    expect(only(await sign(partlyItem(), choose('5-9 g', ''))).json.message).toContain('the optional group g names a step the steps do not have (they have 6)');
    // A host the steps never open is not one the run may send to.
    expect(only(await sign(partlyItem(), choose('', '6 POST other.example.net/x'))).json.message).toContain('the allowed request POST other.example.net/x is not one this run may send');
  });

  it('steps that already carry runIf or allow did not come from an import and are refused', async () => {
    const preset: Script = { ...EXPORTS, steps: EXPORTS.steps.map((s, i) => (i === 3 ? { ...s, runIf: 'exportSales' } : s)) };
    expect(only(await sign(partlyItem(preset))).json.message).toContain('the reviewed steps already carry an optional group (runIf) or an allowed request (allow)');
  });

  it('partly replayed evidence that is not as an import makes it is refused', async () => {
    const tamper = async (evidence: IDataObject) => only(await sign({ ...partlyItem(), evidence: { ...(partlyItem().evidence as IDataObject), ...evidence } })).json.message;
    const PARTLY_BAD = 'the evidence says the test run stopped after it blocked a request';
    expect(await tamper({ stoppedAt: 9 })).toContain(PARTLY_BAD);
    expect(await tamper({ stoppedAt: 2 })).toContain(PARTLY_BAD);
    expect(await tamper({ count: 4 })).toContain(PARTLY_BAD);
    // The stop must be an allowable request at the step it stopped at: not an earlier one, not a GET, not masked.
    const restamp = async (blocked: IDataObject[], stoppedAt = 6) => {
      const item = repairedStepsJson(engine, engine.partlyReplayedProposal(EXPORTS, (x) => x, { found: blocked as never, stoppedAt }));
      return only(await sign(item)).json;
    };
    expect((await restamp([{ ...FOUND[0], step: 5 }])).message).toContain(PARTLY_BAD);
    expect((await restamp([{ ...FOUND[0], method: 'GET' }])).message).toContain(PARTLY_BAD);
    expect((await restamp([{ ...FOUND[0], path: '/report/[secret]' }])).message).toContain(PARTLY_BAD);
    expect((await restamp([{ ...FOUND[0], step: 5 }, FOUND[0]])).status).toBe('active');
    // "and N more" only past a full list of 50.
    expect(await tamper({ blockedMore: 3 })).toContain('the Repaired steps item has malformed evidence');
    expect(await tamper({ blocked: [{ ...FOUND[0], step: 0 }] })).toContain('the Repaired steps item has malformed evidence');
    // A changed line or stop step without a new digest fails the digest check too.
    const line = only(await sign({ ...partlyItem(), evidenceLine: PARTLY.replace('steps 1 to 5', 'steps 1 to 6') })).json.message;
    expect(line).toContain('the evidence, change list or safety line changed after it was reviewed');
    // A not-replayed item may not carry them.
    const notReplayed = repairedStepsJson(engine, { ...engine.notReplayedProposal(EXPORTS), evidence: { count: 0, total: null, diff: { missing: [], extra: [] }, blocked: FOUND } }, '', { notReplayed: true });
    expect(only(await sign(notReplayed)).json.status).not.toBe('active');
  });

  it('a proven item lists the requests the steps passed without in its line and signs as before', async () => {
    const proven = repairedStepsJson(engine, { ...proposalFor(STEPS), evidence: { ...EVIDENCE, blocked: [{ step: 1, method: 'POST', host: 'example.com', path: '/collect' }] } });
    expect(proven.evidenceLine).toBe('Proven in a fresh browser: 3 of 3 rows; the test run blocked a request the steps send; a signed run stops at each one you leave unticked');
    expect(only(await sign(proven)).json.status).toBe('active');
  });

  it('desktop steps refuse optional groups and allowed requests', async () => {
    const desktop = desktopRepairedStepsJson(engine, engine.desktopProposal({ surface: 'desktop', name: 'erp', version: 1, app: { exe: 'Erp.exe' }, steps: [{ intent: 'Save', click: { uia: { path: [{ controlType: 'Button', automationId: 'save' }] } } }] }), 'Not replayed: desktop steps from a step document are reviewed as written (there is no desktop proof yet). Check every step, and mark each step that saves, posts or submits as a write.');
    expect(only(await sign(desktop, choose('1 g', ''))).json.message).toContain('Optional Groups and Allowed Requests apply to browser steps only');
  });
});

describe('Sign Steps: key-pair approvals (pw-steps/3) with an Ed25519 RPA Step Signing credential', () => {
  afterEach(() => vi.unstubAllEnvs());
  // Made here, PEM text at run time: no file holds a key block (the secret scan reads every literal).
  const pair = generateKeyPairSync('ed25519');
  const PRIVATE = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const PUBLIC = pair.publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const ED: Record<string, ICredentialDataDecryptedObject> = { playwrightScriptSigningApi: { keyId: 'approvals-2026', privateKey: PRIVATE } };
  const AT = Math.floor(NOW.getTime() / 1000);
  const DAY = 86_400;
  /** The statement of `signature` as a run on `instance` reads it, or the reason it refuses. */
  const statementOf = (rec: IDataObject, o: { instance?: string; siteLogin?: string; keys?: string[] } = {}) => {
    const checked = verifySignedSteps(JSON.parse(String(rec.steps)), String(rec.signature), {
      keys: o.keys ?? [PUBLIC], trusted: 'any-candidate', siteLogin: o.siteLogin ?? '', instance: o.instance ?? 'instance-1', now: NOW,
    });
    return checked.ok ? checked.statement : checked.reason;
  };

  it('the envelope goes in the signature column of the same record: bound to this instance, at the approval time, for 3,660 days without a policy', async () => {
    const out = await sign(repairedItem(STEPS), { credentials: ED });
    const rec = only(out).json;
    expect(rec.status, String(rec.message)).toBe('active');
    expect(Object.keys(rec)).toEqual(STEPS_TABLE_COLUMNS.map((c) => c.name).filter((n) => n !== 'expiresAt'));
    expect(STEPS_TABLE_COLUMNS.find((c) => c.name === 'signature')).toEqual({ name: 'signature', type: 'string' });
    expect(String(rec.signature)).toMatch(/^pw3\.approvals-2026\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(String(rec.signature).length).toBeLessThanOrEqual(MAX_ENVELOPE_LENGTH);
    expect(rec).toMatchObject({ name: 'items', version: 2, hash: scriptHash(STEPS), approvedBy: APPROVER, approvedAt: NOW.toISOString() });
    expect(statementOf(rec)).toMatchObject({
      d: 'pw-steps/3', kid: 'approvals-2026', name: 'items', version: 2, hash: scriptHash(STEPS), by: APPROVER, at: AT, exp: AT + 3660 * DAY,
      bind: { start: 'example.com', siteLogin: '', instance: 'instance-1' }, ai: { repair: true, pictures: false },
    });
    // Never the private key anywhere in the output.
    const body = PRIVATE.replace(/-----[A-Z ]+-----|\s/g, '');
    expect(JSON.stringify(out)).not.toContain(body);
  });
  it("exp is maxApprovalDays of the instance policy after the approval time", async () => {
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, maxApprovalDays: 90 }));
    const rec = only(await sign(repairedItem(STEPS), { credentials: ED })).json;
    expect(statementOf(rec)).toMatchObject({ at: AT, exp: AT + 90 * DAY });
  });
  it("bind.instance is n8n's instance id: a run on another instance refuses with bind_mismatch", async () => {
    const rec = only(await sign(repairedItem(STEPS), { credentials: ED, instanceId: 'n8n-prod-7' })).json;
    expect(statementOf(rec, { instance: 'n8n-prod-7' })).toMatchObject({ bind: { instance: 'n8n-prod-7' } });
    expect(statementOf(rec)).toBe('bind_mismatch');
  });
  it('the Site Login is bound: a run without it refuses with bind_mismatch', async () => {
    const rec = only(await sign(repairedItem(STEPS), { credentials: { ...ED, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-a' } })).json;
    expect(statementOf(rec, { siteLogin: 'site-a' })).toMatchObject({ bind: { siteLogin: 'site-a' } });
    expect(statementOf(rec)).toBe('bind_mismatch');
  });
  it('ai is what the approver chose on the review page: AI Repair and Pictures; an answer that is not a yes or a no is a no', async () => {
    const ai = async (over: Record<string, unknown>) => statementOf(only(await sign(repairedItem(STEPS), { credentials: ED, params: params(over) })).json);
    expect(await ai({ aiRepairAllowed: false, picturesAllowed: true })).toMatchObject({ ai: { repair: false, pictures: true } });
    expect(await ai({ aiRepairAllowed: 'maybe', picturesAllowed: 'yes please' })).toMatchObject({ ai: { repair: false, pictures: false } });
    expect(await ai({ aiRepairAllowed: 'true', picturesAllowed: 'false' })).toMatchObject({ ai: { repair: true, pictures: false } });
  });
  it('desktop steps are signed the same way, bound to no Site Login', async () => {
    const doc = { surface: 'desktop', name: 'orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click Save', click: { uia: { path: [{ controlType: 'Button', automationId: 'btnSave' }] } } }] };
    const item = desktopRepairedStepsJson(engine, engine.desktopProposal(engine.parseDesktopScript(doc)));
    const rec = only(await sign(item, { credentials: ED })).json;
    expect(rec.status, String(rec.message)).toBe('active');
    expect(statementOf(rec)).toMatchObject({ name: 'orders', version: 1, bind: { siteLogin: '', instance: 'instance-1' }, exp: AT + 3660 * DAY });
  });
  it('Check Only reads a pw3 row: it fits with this key on this instance, not on another, nor with another key pair', async () => {
    const row: IDataObject = { id: 7, ...only(await sign(repairedItem(STEPS), { credentials: ED })).json };
    const check = async (credentials: Record<string, ICredentialDataDecryptedObject>, instanceId = 'instance-1', json: IDataObject = row) =>
      (await executeSignSteps(harness({ params: params({ checkOnly: true }), items: [{ json }], credentials, continueOnFail: true, instanceId }), engine, () => NOW))[0][0].json;
    const fitting = await check(ED);
    expect(fitting).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: { version: 2, desktop: false, signatureFits: true, stepTexts: STEP_TEXTS } });
    expect(JSON.stringify(fitting)).not.toContain(String(row.signature));
    expect(await check(ED, 'n8n-prod-7')).toMatchObject({ approvedVersion: { signatureFits: false } });
    // The credential of another key pair (the test key pair of step-keys.ts): a run with its public key refuses the row.
    expect(await check(SIGNING)).toMatchObject({ approvedVersion: { signatureFits: false } });
    // A policy whose trusted keys do not list this key: a run refuses it, so it does not fit.
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, signing: { trustedKeys: [other] } }));
    expect(await check(ED)).toMatchObject({ approvedVersion: { signatureFits: false } });
    vi.unstubAllEnvs();
    // A row whose signature is not a key-pair approval (64 hex characters, as release 0.2 wrote): it never fits.
    const shared = await check(ED, 'instance-1', { ...row, id: 8, signature: 'ab'.repeat(32) });
    expect(shared).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: { version: 2, desktop: false, signatureFits: false } });
  });
  it('Check Only with RPA Step Verification checks as a run does: its public keys, no signing key needed', async () => {
    const VERIFY = { keys: { values: [{ keyId: 'approvals-2026', publicKey: PUBLIC, use: 'instance' }] } };
    const row: IDataObject = { id: 7, ...only(await sign(repairedItem(STEPS), { credentials: ED })).json };
    const check = async (json: IDataObject, credentials: Record<string, ICredentialDataDecryptedObject>) =>
      (await executeSignSteps(harness({
        params: params({ checkOnly: true }), items: [{ json }], credentials, credentialIds: { rpaStepVerifyApi: 'verify-1' }, continueOnFail: true,
      }), engine, () => NOW))[0][0].json;
    // The verify credential alone, as on the agent entry's Check the active version.
    expect(await check(row, { rpaStepVerifyApi: VERIFY })).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: { version: 2, desktop: false, signatureFits: true, stepTexts: STEP_TEXTS } });
    // Another public key: a run refuses the row, so it does not fit, whatever the signing key on the node.
    const OTHER = { keys: { values: [{ keyId: 'approvals-2026', publicKey: other, use: 'instance' }] } };
    expect(await check(row, { rpaStepVerifyApi: OTHER, ...ED })).toMatchObject({ approvedVersion: { signatureFits: false } });
    // A row whose signature is not a key-pair approval (as release 0.2 wrote one) never fits, whatever the node holds.
    const shared: IDataObject = { ...row, id: 8, signature: 'ab'.repeat(32) };
    expect(await check(shared, { rpaStepVerifyApi: VERIFY })).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: { version: 2, desktop: false, signatureFits: false } });
    expect(await check(shared, { rpaStepVerifyApi: VERIFY, ...ED })).toMatchObject({ approvedVersion: { signatureFits: false } });
  });

  describe('Re-Sign an Approval', () => {
    const VERIFY = { keys: { values: [{ keyId: 'approvals-2026', publicKey: PUBLIC, use: 'instance' }] } };
    /** An active row approved with ED on the n8n instance `instanceId`, without a Site Login, as the steps table holds it. */
    const approvedRow = async (instanceId = 'n8n-old'): Promise<IDataObject> => ({ id: 7, ...only(await sign(repairedItem(STEPS), { credentials: ED, instanceId })).json });
    const resign = async (row: IDataObject, o: { credentials?: Record<string, ICredentialDataDecryptedObject>; params?: Record<string, unknown> } = {}) =>
      (await executeSignSteps(harness({
        params: params({ resignHmac: true, approverId: '', approverAllowlist: APPROVER, ...o.params }), items: [{ json: row }], continueOnFail: true,
        credentials: o.credentials ?? { ...ED, rpaStepVerifyApi: VERIFY }, credentialIds: { rpaStepVerifyApi: 'verify-1' },
      }), engine, () => NOW))[0][0].json;

    it('refuses a row whose signature is not a key-pair approval (64 hex characters, as release 0.2 wrote): approve the steps again', async () => {
      const row = await approvedRow();
      for (const signature of ['ab'.repeat(32), ` ${'ab'.repeat(32)} `]) {
        const out = await resign({ ...row, signature });
        expect(out).toEqual({
          error: `Sign Steps refused: ${NOT_KEY_PAIR_APPROVAL}`, message: `Sign Steps refused: ${NOT_KEY_PAIR_APPROVAL}`,
          details: { code: null, reasons: [NOT_KEY_PAIR_APPROVAL], name: 'items', version: 2 },
        });
      }
      // The same row with its key-pair approval is re-signed.
      expect((await resign(row)).reboundFrom).toBe('n8n-old');
    });
    it('refuses a row that is not active, and a key-pair approval made on this instance', async () => {
      const row = await approvedRow();
      expect(String((await resign({ ...row, status: 'superseded' })).message)).toContain(RESIGN_NOT_ACTIVE);
      expect(String((await resign(await approvedRow('instance-1'))).message)).toContain(RESIGN_NOT_ELSEWHERE);
    });
    it('needs the confirmation, an allowed approver, a key pair and RPA Step Verification', async () => {
      const row = await approvedRow();
      expect(String((await resign(row, { params: { approved: false } })).message)).toContain(RESIGN_NOT_CONFIRMED);
      expect(String((await resign(row, { params: { approverId: 'someone@example.com', approverAllowlist: `${APPROVER}, lead@example.com` } })).message)).toContain(APPROVER_NOT_ALLOWED);
      // An RPA Step Signing credential with the shared key of release 0.2: a configuration error, nothing re-signed.
      const shared = await resign(row, { credentials: { playwrightScriptSigningApi: { keyType: 'hmac', secretKey: SHARED_SECRET }, rpaStepVerifyApi: VERIFY } });
      expect(shared).toMatchObject({ error: SIGNING_SHARED_KEY, details: { configError: true } });
      expect(shared).not.toHaveProperty('signature');
      expect(JSON.stringify(shared)).not.toContain(SHARED_SECRET);
      const noVerify = (await executeSignSteps(harness({
        params: params({ resignHmac: true, approverId: '', approverAllowlist: APPROVER }), items: [{ json: row }], continueOnFail: true, credentials: ED,
      }), engine, () => NOW))[0][0].json;
      expect(noVerify.message).toBe(RESIGN_NEEDS_VERIFY);
    });

    describe('an approval made on another n8n instance, with the same key pair (a restore to a new database, a move)', () => {
      const KEYS = { keys: { values: [{ keyId: 'approvals-2026', publicKey: PUBLIC }] } };
      const OTHER_SITE = { loginUrl: 'https://other.example.org/login', username: USER, password: PASS };
      /** An active row approved on n8n-old for its Site Login site-old, with AI Repair off and Pictures on. */
      const oldRow = async (): Promise<IDataObject> => ({
        id: 9,
        ...only(await sign(repairedItem(STEPS), {
          credentials: { ...ED, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-old' }, instanceId: 'n8n-old',
          params: params({ aiRepairAllowed: false, picturesAllowed: true }),
        })).json,
      });
      const here = (row: IDataObject, o: { params?: Record<string, unknown>; site?: ICredentialDataDecryptedObject; instanceId?: string; verify?: ICredentialDataDecryptedObject } = {}) =>
        executeSignSteps(harness({
          params: params({ resignHmac: true, approverId: '', approverAllowlist: APPROVER, ...o.params }), items: [{ json: row }], continueOnFail: true,
          credentials: { ...ED, rpaStepVerifyApi: o.verify ?? KEYS, playwrightSiteLoginApi: o.site ?? SITE_LOGIN },
          credentialIds: { rpaStepVerifyApi: 'verify-1', playwrightSiteLoginApi: 'site-new' }, instanceId: o.instanceId ?? 'instance-1',
        }), engine, () => NOW).then((out) => out[0][0].json);
      /** Check Only here, with `credentials` besides RPA Step Verification and the Site Login. */
      const checkHere = async (row: IDataObject, o: { credentials?: Record<string, ICredentialDataDecryptedObject>; instanceId?: string; verify?: ICredentialDataDecryptedObject } = {}) =>
        (await executeSignSteps(harness({
          params: params({ checkOnly: true }), items: [{ json: row }], credentials: { ...o.credentials, rpaStepVerifyApi: o.verify ?? KEYS, playwrightSiteLoginApi: SITE_LOGIN },
          credentialIds: { rpaStepVerifyApi: 'verify-1', playwrightSiteLoginApi: 'site-new' }, continueOnFail: true, instanceId: o.instanceId,
        }), engine, () => NOW))[0][0].json;
      // A second key pair this instance also trusts (an older key, another team's).
      const pairB = generateKeyPairSync('ed25519');
      const PUBLIC_B = pairB.publicKey.export({ format: 'pem', type: 'spki' }) as string;
      const ED_B: Record<string, ICredentialDataDecryptedObject> = { playwrightScriptSigningApi: { keyId: 'team-b', privateKey: pairB.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string } };
      const BOTH = { keys: { values: [{ keyId: 'approvals-2026', publicKey: PUBLIC }, { keyId: 'team-b', publicKey: PUBLIC_B }] } };
      /** As oldRow, approved with key B. */
      const oldRowB = async (): Promise<IDataObject> => ({
        id: 10,
        ...only(await sign(repairedItem(STEPS), {
          credentials: { ...ED_B, playwrightSiteLoginApi: SITE_LOGIN }, credentialIds: { playwrightSiteLoginApi: 'site-old' }, instanceId: 'n8n-old',
        })).json,
      });

      it('Check Only says so: it does not fit here, and it is from another instance, with the key pair of its RPA Step Signing', async () => {
        const row = await oldRow();
        expect(await checkHere(row, { credentials: ED })).toMatchObject({ checkOnly: true, approvedVersion: { version: 2, desktop: false, signatureFits: false, otherInstance: true } });
        // It names the RPA Site Login that approval is bound to and this node's, which Re-sign binds the new one to.
        expect((await checkHere(row, { credentials: ED })).approvedVersion).toMatchObject({ siteLogins: { approval: 'site-old', here: 'site-new', same: false } });
        // Without RPA Step Signing it cannot tell the key pair: nothing is offered.
        const noSigning = await checkHere(row);
        expect(noSigning).toMatchObject({ approvedVersion: { signatureFits: false } });
        expect(noSigning.approvedVersion).not.toHaveProperty('otherInstance');
        expect(noSigning.approvedVersion).not.toHaveProperty('siteLogins');
        // On n8n-old, with another Site Login there: not from another instance.
        const there = await checkHere(row, { credentials: ED, instanceId: 'n8n-old' });
        expect(there).toMatchObject({ approvedVersion: { signatureFits: false } });
        expect(there.approvedVersion).not.toHaveProperty('otherInstance');
      });
      it('an approval of another key pair this instance trusts is never offered nor re-signed: only the instance binding changes, never the key', async () => {
        const row = await oldRowB();
        expect(String(row.signature)).toMatch(/^pw3\.team-b\./);
        const check = await checkHere(row, { credentials: ED, verify: BOTH });
        expect(check).toMatchObject({ approvedVersion: { signatureFits: false } });
        expect(check.approvedVersion).not.toHaveProperty('otherInstance');
        const out = await here(row, { verify: BOTH });
        expect(out).not.toHaveProperty('signature');
        expect(out).not.toHaveProperty('reboundFrom');
        expect(String(out.message)).toContain(resignOtherKey(keyFingerprintOf(PUBLIC_B)));
        expect(resignOtherKey(keyFingerprintOf(PUBLIC_B))).toBe(
          `the row's approval was made with another key pair (fingerprint ${keyFingerprintOf(PUBLIC_B).slice(0, 16)}...) than this node's RPA Step Signing: only an approval of the same key pair is re-signed; approve the steps again here`,
        );
        // With key B on the node, the same row is offered and re-signed.
        expect(await checkHere(row, { credentials: ED_B, verify: BOTH })).toMatchObject({ approvedVersion: { otherInstance: true } });
      });
      it('a row already re-signed here is not re-signed again: it fits this instance', async () => {
        const row = await oldRow();
        const once = await here(row);
        expect(once.reboundFrom, String(once.message)).toBe('n8n-old');
        const after = { ...row, signature: once.signature };
        expect(await checkHere(after, { credentials: ED })).toMatchObject({ approvedVersion: { signatureFits: true } });
        expect((await checkHere(after, { credentials: ED })).approvedVersion).not.toHaveProperty('otherInstance');
        expect(String((await here(after)).message)).toContain(RESIGN_NOT_ELSEWHERE);
      });
      it('re-signed for this instance and this Site Login: same steps, name, version, approver and AI choices, rebound from the source, expiry not extended', async () => {
        const row = await oldRow();
        const source = statementOf(row, { instance: 'n8n-old', siteLogin: 'site-old' });
        const out = await here(row, { params: { aiRepairAllowed: true, picturesAllowed: false } });
        expect(out).toEqual({ id: 9, name: 'items', version: 2, signature: expect.stringMatching(/^pw3\.approvals-2026\./), approvedBy: APPROVER, reboundFrom: 'n8n-old', resignedBy: APPROVER });
        const s = statementOf({ steps: row.steps, signature: out.signature }, { siteLogin: 'site-new' });
        expect(s).toMatchObject({
          name: 'items', version: 2, by: APPROVER, ai: { repair: false, pictures: true }, bind: { siteLogin: 'site-new', instance: 'instance-1' },
          rebound: { kid: 'approvals-2026', by: APPROVER, at: AT, siteLogin: 'site-old', instance: 'n8n-old' },
        });
        expect(typeof s === 'object' && typeof source === 'object' && s.exp <= source.exp).toBe(true);
      });
      it('refuses: not confirmed, already for this instance, steps this Site Login does not allow, steps changed', async () => {
        const row = await oldRow();
        expect(String((await here(row, { params: { approved: false } })).message)).toContain(RESIGN_NOT_CONFIRMED);
        // On n8n-old itself the row is not from elsewhere (only its Site Login differs there).
        expect(String((await here(row, { instanceId: 'n8n-old' })).message)).toContain(RESIGN_NOT_ELSEWHERE);
        const elsewhere = await here(row, { site: OTHER_SITE });
        expect(elsewhere).not.toHaveProperty('signature');
        expect(String(elsewhere.message)).toContain('example.com');
        expect(String((await here({ ...row, steps: String(row.steps).replace('Open the list', 'Open the lists') })).message)).toContain(RESIGN_NOT_ELSEWHERE);
      });
    });
  });
});
