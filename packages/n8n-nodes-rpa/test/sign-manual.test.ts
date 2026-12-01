// Sign Steps in a manual (test) execution: it never signs there, so a test run, the MCP's test_workflow with a pinned
// approval page, or the import form's test URL cannot make a signature. Check Only still answers, and every other
// execution mode signs as before.
import { describe, expect, it } from 'vitest';
import { NodeOperationError, type IDataObject, type WorkflowExecuteMode } from 'n8n-workflow';
import { verifyScript, type Script } from 'n8n-rpa-engine';
import { executeSignSteps, NO_SIGNING_IN_TEST_RUN } from '../nodes/Playwright/operations/signSteps.js';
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
const sign = (mode: WorkflowExecuteMode, over: Record<string, unknown> = {}, continueOnFail = true) => executeSignSteps(harness({
  params: params(over), items: [{ json: item() }], credentials: { playwrightScriptSigningApi: { secretKey: KEY } }, continueOnFail, mode,
}), engine, () => NOW);

describe('Sign Steps in a manual (test) execution', () => {
  it('the message, word for word', () => {
    expect(NO_SIGNING_IN_TEST_RUN).toBe('Sign Steps does not sign in a test run: approve on the import form or by email');
  });

  it('does not sign: a configuration error item under continue-on-fail, with no record, signature or row', async () => {
    const out = await sign('manual');
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(1);
    const json = out[0][0].json;
    expect(json).toMatchObject({ error: NO_SIGNING_IN_TEST_RUN, details: { configError: true } });
    expect(json).not.toHaveProperty('signature');
    expect(json).not.toHaveProperty('status');
    expect(out[0][0].pairedItem).toEqual([{ item: 0 }]);
  });

  it('without continue-on-fail the node stops with that message', async () => {
    const run = sign('manual', {}, false);
    await expect(run).rejects.toBeInstanceOf(NodeOperationError);
    await expect(sign('manual', {}, false)).rejects.toThrow(NO_SIGNING_IN_TEST_RUN);
  });

  it('a rejection is not recorded either: nothing is decided in a test run', async () => {
    const out = await sign('manual', { approved: false });
    expect(out[0][0].json).toMatchObject({ error: NO_SIGNING_IN_TEST_RUN });
  });

  it('Check Only still answers in a test run: the import form checks before its review page', async () => {
    const out = await sign('manual', { checkOnly: true });
    expect(out[0][0].json).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: null });
  });

  it.each(['trigger', 'webhook', 'integrated', 'internal', 'retry'] as WorkflowExecuteMode[])('signs in a %s execution, as before', async (mode) => {
    const rec = (await sign(mode))[0][0].json;
    expect(rec).toMatchObject({ name: 'items', version: 2, approvedBy: APPROVER, status: 'active' });
    expect(verifyScript(JSON.parse(String(rec.steps)), KEY, { approvedBy: APPROVER, signature: String(rec.signature) })).toBe(true);
  });
});
