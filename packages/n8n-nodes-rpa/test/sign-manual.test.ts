// Sign Steps signs only in the execution modes the approval paths run in: 'webhook' (the import form) and 'integrated'
// (RPA: 3 Approve steps as a sub-workflow). A test run, the MCP's test_workflow with a pinned approval page, a retry, an
// evaluation or any mode n8n adds later signs nothing and records no decision. Check Only still answers in every mode.
import { describe, expect, it } from 'vitest';
import { NodeOperationError, type IDataObject, type WorkflowExecuteMode } from 'n8n-workflow';
import { verifyScript, type Script } from 'n8n-rpa-engine';
import { executeSignSteps, noSigningIn } from '../nodes/Playwright/operations/signSteps.js';
import { fakeEngine } from './fake-engine.js';
import { repairedItem } from './feed-fixtures.js';
import { APPROVER } from './fixtures.js';
import { harness } from './harness.js';

const KEY = 'sign-manual-signing-key-0123456789abcdef';
const NOW = new Date('2026-11-30T09:30:00.000Z');
const STEPS: Script = {
  name: 'items', version: 2, startUrl: 'https://example.com/list',
  steps: [
    { intent: 'Open the list', goto: 'https://example.com/list' },
    { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } },
  ],
};
const engine = fakeEngine(() => {
  throw new Error('Sign Steps never opens a browser');
});
const item = (): IDataObject => repairedItem(STEPS, 1);
const params = (over: Record<string, unknown> = {}) => ({ operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER, ...over });
const sign = (mode: string, over: Record<string, unknown> = {}, continueOnFail = true) => executeSignSteps(harness({
  params: params(over), items: [{ json: item() }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail, mode: mode as WorkflowExecuteMode,
}), engine, () => NOW);

const REFUSED = ['manual', 'retry', 'evaluation', 'trigger', 'cli', 'error', 'internal', 'chat', 'agent', 'a-future-mode'];

describe('Sign Steps signs only in the approval paths\' execution modes', () => {
  it('the message names the mode; a test run is called one', () => {
    expect(noSigningIn('manual')).toBe('Sign Steps does not sign in a test run (execution mode manual): approve on the import form or by email');
    expect(noSigningIn('retry')).toBe('Sign Steps does not sign in this execution (execution mode retry): approve on the import form or by email');
    // A mode is shown as letters, digits, - and _ only.
    expect(noSigningIn('x <b>y</b>')).toBe('Sign Steps does not sign in this execution (execution mode xbyb): approve on the import form or by email');
    expect(noSigningIn(undefined)).toContain('(execution mode unknown)');
  });

  it.each(['webhook', 'integrated'])('signs in a %s execution, as before', async (mode) => {
    const rec = (await sign(mode))[0][0].json;
    expect(rec).toMatchObject({ name: 'items', version: 2, approvedBy: APPROVER, status: 'active' });
    expect(verifyScript(JSON.parse(String(rec.steps)), KEY, { approvedBy: APPROVER, signature: String(rec.signature) })).toBe(true);
  });

  it.each(REFUSED)('a %s execution signs nothing: a configuration error item, with no record or signature', async (mode) => {
    const out = await sign(mode);
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(1);
    const json = out[0][0].json;
    expect(json).toMatchObject({ error: noSigningIn(mode), details: { configError: true } });
    expect(json).not.toHaveProperty('signature');
    expect(json).not.toHaveProperty('status');
    expect(out[0][0].pairedItem).toEqual([{ item: 0 }]);
  });

  it('without continue-on-fail the node stops with that message', async () => {
    await expect(sign('manual', {}, false)).rejects.toBeInstanceOf(NodeOperationError);
    await expect(sign('retry', {}, false)).rejects.toThrow(noSigningIn('retry'));
  });

  it('a rejection is not recorded either: nothing is decided there', async () => {
    for (const mode of ['manual', 'evaluation']) expect((await sign(mode, { approved: false }))[0][0].json).toMatchObject({ error: noSigningIn(mode) });
  });

  it.each(['manual', 'retry', 'evaluation', 'webhook', 'a-future-mode'])('Check Only still answers in a %s execution', async (mode) => {
    expect((await sign(mode, { checkOnly: true }))[0][0].json).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: null });
  });
});
