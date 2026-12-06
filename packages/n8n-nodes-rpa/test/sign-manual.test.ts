// Sign Steps signs only in the execution modes the approval paths run in: 'webhook' (the import form) and 'integrated'
// (RPA: Approve by email as a sub-workflow). A test run, the MCP's test_workflow with a pinned approval page, a retry,
// an evaluation or any mode n8n adds later signs nothing and records no decision. Check Only still answers in every
// mode.
import { describe, expect, it } from 'vitest';
import { NodeOperationError, type IDataObject, type WorkflowExecuteMode } from 'n8n-workflow';
import type { Script } from 'n8n-rpa-engine';
import { executeSignSteps, NO_SIGNING_IN_MCP, noSigningIn } from '../nodes/Playwright/operations/signSteps.js';
import { fakeEngine } from './fake-engine.js';
import { repairedItem } from './feed-fixtures.js';
import { APPROVER } from './fixtures.js';
import { harness } from './harness.js';
import { STEP_SIGNING_DATA, verifiesWithStepKey } from './step-keys.js';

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
const sign = (mode: string, over: Record<string, unknown> = {}, continueOnFail = true, availableInMCP?: boolean) => executeSignSteps(harness({
  params: params(over), items: [{ json: item() }], credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA }, continueOnFail, mode: mode as WorkflowExecuteMode,
  ...(availableInMCP === undefined ? {} : { workflowSettings: { availableInMCP } }),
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
    expect(verifiesWithStepKey(JSON.parse(String(rec.steps)), String(rec.signature), { approvedBy: APPROVER, now: NOW })).toBe(true);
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

// A workflow with Available in MCP on can be changed and run by an agent connected through the n8n MCP: RPA: Coding
// agent access, and every workflow an agent builds and keeps visible. Sign Steps signs nothing there, in any mode; the
// approval workflows (the scheduled bot example, the approval-by-email workflow and the import form) are hidden from
// the MCP and sign as before. Check Only still answers.
describe('Sign Steps never signs in a workflow the n8n MCP can see', () => {
  it.each(['webhook', 'integrated'])('a %s execution of a workflow with Available in MCP on signs nothing and records no decision', async (mode) => {
    for (const approved of [true, false]) {
      const json = (await sign(mode, { approved }, true, true))[0][0].json;
      expect(json).toMatchObject({ error: NO_SIGNING_IN_MCP, details: { configError: true } });
      expect(json).not.toHaveProperty('signature');
      expect(json).not.toHaveProperty('status');
    }
    await expect(sign(mode, {}, false, true)).rejects.toThrow(NO_SIGNING_IN_MCP);
  });

  it.each([false, undefined])('Available in MCP %s: signs as before', async (availableInMCP) => {
    expect((await sign('webhook', {}, true, availableInMCP))[0][0].json).toMatchObject({ name: 'items', version: 2, status: 'active' });
  });

  it('an n8n that cannot say whether the MCP sees the workflow (no getWorkflowSettings): signs nothing, as if it did', async () => {
    const ctx = harness({
      params: params(), items: [{ json: item() }], credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA }, continueOnFail: true, mode: 'webhook',
    });
    delete (ctx as { getWorkflowSettings?: unknown }).getWorkflowSettings;
    const json = (await executeSignSteps(ctx, engine, () => NOW))[0][0].json;
    expect(json).toMatchObject({ error: NO_SIGNING_IN_MCP, details: { configError: true } });
    expect(json).not.toHaveProperty('signature');
  });

  it('Check Only still answers there', async () => {
    expect((await sign('webhook', { checkOnly: true }, true, true))[0][0].json).toEqual({ checkOnly: true, siteLogin: null, approvedVersion: null });
  });

  it('the message says where to approve', () => {
    expect(NO_SIGNING_IN_MCP).toBe('Sign Steps does not sign in a workflow the n8n MCP can see (Available in MCP is on in its settings): approve on the import form or by email');
  });
});
