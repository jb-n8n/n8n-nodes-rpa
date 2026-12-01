// `npx n8n-nodes-rpa explain <file | ->` (dist/setup.mjs, built by `pnpm test`): reads what the n8n MCP's
// get_workflow_execution returned (or the REST API's execution, or run log rows from get_data_table_rows) and answers
// the RPA node's failure as data, with the fix and who acts on it. It reads only the RPA node's error fields: never the
// other fields of the item, which for a bot with many logins hold each account's password. Exit 4 when it explains a
// failed run, 2 when there is nothing to explain in what it got, 1 for a usage error.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ErrorCode } from 'n8n-rpa-engine';
import {
  CODE_REFUSED_GUIDANCE, CONFIG_GUIDANCE, ERRORS_DOCS, GUIDANCE, guidanceFor, shownMessage,
} from '../nodes/Playwright/errors.js';
import { CLI, run } from './fixtures/fake-n8n-api.js';

const dir = mkdtempSync(join(tmpdir(), 'rpa-explain-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content: unknown) => {
  const path = join(dir, `execution-${n++}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const explain = (...args: string[]) => run(['explain', ...args]);
async function explained(content: unknown) {
  const r = await explain(file(content), '--json');
  return { ...r, env: JSON.parse(r.stdout) };
}

const RPA = 'Run steps';
const META = { id: '812', workflowId: 'wf-orders', mode: 'trigger', status: 'error', startedAt: '2026-11-30T08:00:00.000Z', stoppedAt: '2026-11-30T08:00:31.000Z', retryOf: null, retrySuccessId: null, waitTill: null };

/** Run Steps' error item as the node makes it (output.ts failureItem): the input item's fields, then error, message, details. */
function errorItem(code: ErrorCode, engineMessage: string, extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}): { json: { error: string; message: string; details: Record<string, unknown> } & Record<string, unknown>; pairedItem: { item: number } } {
  const message = shownMessage(engineMessage);
  return {
    json: {
      ...input,
      error: `${code}: ${message}`,
      message,
      details: {
        code, message, name: 'orders', version: 2, hash: 'a'.repeat(64), lane: 'script', stepIntent: null, traceRef: 'trace', durationMs: 31000, llmTokens: 0, llmCalls: 0,
        log: [{ step: 1, intent: 'Open the orders page', ok: true }], submitted: false, guidance: guidanceFor(code, engineMessage), ...extra,
      },
    },
    pairedItem: { item: 0 },
  };
}
/** A node's run: its items on output 0 and 1 (the error output). */
const task = (index: number, outputs: unknown[][], more: Record<string, unknown> = {}) => ({ startTime: 1764489600000 + index, executionIndex: index, executionTime: 5, executionStatus: 'success', source: [], data: { main: outputs }, ...more });
/** What get_workflow_execution returns with includeData: { execution, data }. */
const mcp = (runData: Record<string, unknown[]>, meta = META) => ({ execution: meta, data: { startData: {}, resultData: { runData, lastNodeExecuted: Object.keys(runData).at(-1) } } });

const DRIFT = 'Sign in: No element found for Role and Name button "Sign In" on https://portal.example.com/login after 30 s. The page shows these links and buttons: "Log in", "Help".';
const drift = errorItem('drift_detected', DRIFT, {
  stepIntent: 'Sign in',
  missingControls: [{ step: 3, intent: 'Sign in', lookedFor: 'Role and Name button "Sign In"', kind: 'buttons', offered: ['Log in', 'Help'], more: 0 }],
});

describe('npx n8n-nodes-rpa explain', () => {
  it('a drift: the step, what it looked for, what the page shows, the fix, the agent acts; exit 4', async () => {
    const r = await explained(mcp({ 'Schedule': [task(0, [[{ json: {} }]])], [RPA]: [task(1, [[], [drift]])] }));
    expect(r.code, r.out).toBe(4);
    expect(r.env).toMatchObject({ ok: false, command: 'explain', error: { code: 'RUN_FAILED', fix: GUIDANCE.drift_detected, decidedBy: 'agent' } });
    expect(r.env.error.message).toMatch(/^Run steps failed: drift_detected: Sign in: No element found/);
    expect(r.env.data).toMatchObject({
      node: RPA, bot: 'orders', version: 2, code: 'drift_detected', step: 3, stepIntent: 'Sign in', expected: 'Role and Name button "Sign In"', pageShows: ['Log in', 'Help'],
      fix: GUIDANCE.drift_detected, decidedBy: 'agent', docs: `${ERRORS_DOCS}#a-control-that-is-not-there`, executionId: '812', workflowId: 'wf-orders', failures: 1,
    });
    expect(r.env.data.agentNote).toMatch(/steps check/);
    const text = await explain(file(mcp({ [RPA]: [task(1, [[], [drift]])] })));
    expect(text.code).toBe(4);
    for (const line of [/Run steps failed: drift_detected/, /Step 3 \(Sign in\)/, /Looked for: Role and Name button "Sign In"/, /The page shows: "Log in", "Help"/, /Fix \(yours\): /, /errors\.md#a-control-that-is-not-there/]) expect(text.out).toMatch(line);
  });

  it('login_failed thrown by the node (no error output), from the REST API\'s execution: the person acts', async () => {
    const message = 'Sign in: the site rejected the username or password';
    const error = {
      message: `login_failed: ${message}`, description: `login_failed: ${GUIDANCE.login_failed}`, name: 'NodeOperationError', timestamp: 1,
      context: { code: 'login_failed', name: 'orders', version: 2, hash: 'h', lane: 'script', stepIntent: 'Sign in', traceRef: null, submitted: false, itemIndex: 0 },
    };
    const rest = { id: '813', finished: false, mode: 'trigger', status: 'error', workflowId: 'wf-orders', data: { resultData: { runData: { [RPA]: [{ startTime: 1, executionIndex: 1, executionStatus: 'error', source: [], error }] }, error, lastNodeExecuted: RPA } } };
    const r = await explained(rest);
    expect(r.code, r.out).toBe(4);
    expect(r.env.data).toMatchObject({ node: RPA, code: 'login_failed', message, stepIntent: 'Sign in', fix: GUIDANCE.login_failed, decidedBy: 'person', executionId: '813' });
    expect(r.env.error).toMatchObject({ decidedBy: 'person' });
    const text = await explain(file(rest));
    expect(text.out).toMatch(/Fix \(ask the person\): /);
  });

  it('locked_out, from the run log rows get_data_table_rows returned: the newest failure', async () => {
    const rows = {
      rows: [
        { id: 1, name: 'orders', code: '', message: '', guidance: '', account: 'ops-1', executionId: '800', createdAt: '2026-11-30T07:00:00.000Z' },
        { id: 2, name: 'orders', code: 'locked_out', message: 'A previous login of this account on portal.example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.', guidance: GUIDANCE.locked_out, account: 'ops-1', executionId: '812', createdAt: '2026-11-30T08:00:00.000Z' },
        { id: 3, name: 'orders', code: '', message: '', guidance: '', account: 'ops-2', executionId: '812', createdAt: '2026-11-30T08:00:01.000Z' },
      ],
      count: 3,
    };
    const r = await explained(rows);
    expect(r.code, r.out).toBe(4);
    expect(r.env.data).toMatchObject({ node: null, bot: 'orders', code: 'locked_out', fix: GUIDANCE.locked_out, decidedBy: 'person', executionId: '812', failures: 1 });
    expect(r.out).not.toContain('ops-1');
    const none = await explained({ rows: [rows.rows[0]], count: 1 });
    expect(none.code).toBe(2);
    expect(none.env.error.code).toBe('NO_RPA_FAILURE');
  });

  it('policy_violation with a found request: the request, and the person lists it in the Site Login', async () => {
    const message = 'Confirm the order: a blocked request was attempted during the run: POST portal.example.com/orders/confirm. If it only reads data, list it in the RPA Site Login under Requests That Only Read, as POST portal.example.com/orders/confirm; if it saves or sends, only a step that submits may send it, listed under Forms It May Submit.';
    const r = await explained(mcp({ [RPA]: [task(1, [[], [errorItem('policy_violation', message, { stepIntent: 'Confirm the order' })]])] }));
    expect(r.code).toBe(4);
    expect(r.env.data).toMatchObject({ code: 'policy_violation', request: 'POST portal.example.com/orders/confirm', stepIntent: 'Confirm the order', decidedBy: 'person', fix: GUIDANCE.policy_violation });
  });

  it('auth_blocked after the site refused the workflow\'s code: the cause\'s own fix (a reset key), the person acts', async () => {
    const raw = 'Sign in: detected:mfa_code: the site rejected the one-time code from the workflow twice';
    const r = await explained(mcp({ [RPA]: [task(1, [[], [errorItem('auth_blocked', raw)]])] }));
    expect(r.code).toBe(4);
    expect(r.env.data).toMatchObject({ code: 'auth_blocked', message: shownMessage(raw), fix: CODE_REFUSED_GUIDANCE, decidedBy: 'person', docs: `${ERRORS_DOCS}#codes` });
    expect(r.env.data.message).not.toContain('detected:');
  });

  it('script_untrusted: the fix, and a note that the MCP binds credentials by type, so bind them by id', async () => {
    const message = 'The steps are not signed, or the signature is not valid, and Require Signed Steps is on.';
    const r = await explained(mcp({ [RPA]: [task(1, [[], [errorItem('script_untrusted', message, { lane: null })]])] }));
    expect(r.code).toBe(4);
    expect(r.env.data).toMatchObject({ code: 'script_untrusted', fix: GUIDANCE.script_untrusted, decidedBy: 'agent' });
    expect(r.env.data.agentNote).toMatch(/list_credentials/);
    expect(r.env.data.agentNote).toMatch(/by (its|their) id/);
    expect((await explain(file(mcp({ [RPA]: [task(1, [[], [errorItem('script_untrusted', message)]])] })))).out).toMatch(/list_credentials/);
  });

  it('a many-logins execution with passwords in its items: the output holds none of them', async () => {
    const accounts = [
      { username: 'ops-alpha@example.com', password: 'Pw-alpha-7f3k2', totp: 'JBSWY3DPEHPK3PXQ' },
      { username: 'ops-bravo@example.com', password: 'Pw-bravo-9q1z8', totp: 'JBSWY3DPEHPK3PXR' },
      { username: 'ops-charlie@example.com', password: 'Pw-charlie-4m6n0', totp: 'JBSWY3DPEHPK3PXS' },
    ];
    const items = accounts.map((a) => ({ json: a }));
    // A message that (wrongly) holds a password: explain still never prints it.
    const failed = [
      errorItem('login_failed', `Sign in: the site rejected the username or password (${accounts[1].password})`, { account: accounts[1].username }, accounts[1]),
      errorItem('locked_out', 'A previous login of this account on portal.example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.', { account: accounts[2].username }, accounts[2]),
    ];
    const whole = mcp({
      'Accounts': [task(0, [items])],
      [RPA]: [task(1, [[{ json: { ...accounts[0], rows: [] } }], failed])],
      'Log failed run': [task(2, [failed.map((f) => ({ json: { name: 'orders', code: f.json.details.code, message: f.json.message, account: f.json.details.account } }))])],
      'Pass on': [task(3, [failed])],
    });
    const r = await explained(whole);
    expect(r.code, r.out).toBe(4);
    expect(r.env.data).toMatchObject({ node: RPA, code: 'login_failed', failures: 2 });
    const text = await explain(file(whole));
    for (const out of [r.out, text.out]) {
      for (const a of accounts) for (const value of Object.values(a)) expect(out).not.toContain(value);
    }
  });

  it('no RPA node failed: exit 2, "no RPA node failed here"', async () => {
    const httpError = { message: 'The service was not able to process your request', name: 'NodeApiError', context: {} };
    const r = await explained(mcp({ [RPA]: [task(1, [[{ json: { rows: [] } }], []])], 'HTTP Request': [{ startTime: 2, executionIndex: 2, executionStatus: 'error', source: [], error: httpError }] }));
    expect(r.code).toBe(2);
    expect(r.env).toMatchObject({ ok: false, command: 'explain', error: { code: 'NO_RPA_FAILURE', decidedBy: 'agent' } });
    expect(r.env.error.message).toMatch(/no RPA node failed here/i);
  });

  it('metadata only (includeData false): exit 2 with the narrowed call to make', async () => {
    const r = await explained({ execution: META });
    expect(r.code).toBe(2);
    expect(r.env.error).toMatchObject({ code: 'NO_DATA', decidedBy: 'agent' });
    const fix = r.env.error.fix as string;
    for (const part of ['get_workflow_execution', '"workflowId": "wf-orders"', '"executionId": "812"', '"includeData": true', '"nodeNames": [', '"truncateData": 1']) expect(fix).toContain(part);
  });

  it('an execution n8n did not give or keep: exit 2, with n8n\'s words, MCP access and saving failed executions', async () => {
    const missing = await explained({ execution: null, error: "Execution '9' not found for workflow 'wf-orders'\u001b[2J" });
    expect(missing.code).toBe(2);
    expect(missing.env.error).toMatchObject({ code: 'NOT_FOUND', decidedBy: 'person' });
    // n8n's own words, printable; and both reasons: not found or not reachable through the MCP, and saving.
    expect(missing.env.error.message).toBe("n8n did not give this execution: Execution '9' not found for workflow 'wf-orders'[2J.");
    expect(missing.env.error.fix).toMatch(/MCP may not reach this workflow/);
    expect(missing.env.error.fix).toMatch(/saves failed executions/i);
    const noData = await explained({ execution: META, data: null });
    expect(noData.code).toBe(2);
    expect(noData.env.error.code).toBe('NOT_SAVED');
  });

  it('reads the MCP tool\'s whole answer (content text or structuredContent), a configuration error, and stdin', async () => {
    const result = mcp({ [RPA]: [task(1, [[], [drift]])] });
    const asText = await explained({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    expect(asText.code).toBe(4);
    expect(asText.env.data.code).toBe('drift_detected');
    expect((await explained({ content: [], structuredContent: result })).env.data.code).toBe('drift_detected');
    const config = { json: { error: 'Run Steps needs a step document.', message: 'Run Steps needs a step document.', details: { configError: true, code: null, name: 'orders', version: null, hash: '', lane: null, log: [], submitted: false, guidance: CONFIG_GUIDANCE } } };
    const c = await explained(mcp({ [RPA]: [task(1, [[], [config]])] }));
    expect(c.code).toBe(4);
    expect(c.env.data).toMatchObject({ code: 'config_error', message: 'Run Steps needs a step document.', fix: CONFIG_GUIDANCE, decidedBy: 'person' });
    const piped = spawnSync(process.execPath, [CLI, 'explain', '-', '--json'], { input: JSON.stringify(result), env: { PATH: process.env.PATH }, encoding: 'utf8' });
    expect(piped.status).toBe(4);
    expect(JSON.parse(piped.stdout).data.code).toBe('drift_detected');
  });

  it('what it cannot read: exit 2 with the reason; no file, two files or an unknown flag: exit 1, nothing echoed', async () => {
    expect((await explained('{ "execution": ')).env.error.code).toBe('NOT_JSON');
    expect((await explained({ hello: 'world' })).env.error.code).toBe('NOT_AN_EXECUTION');
    const missing = await explain(join(dir, 'none.json'), '--json');
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stdout).error.code).toBe('FILE_NOT_READ');
    for (const args of [[], ['--json'], ['a.json', 'b.json'], ['a.json', '--token', 'sk-typed-secret-0123']]) {
      const r = await explain(...args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out).not.toContain('sk-typed-secret');
    }
  });

  it('the text form never prints a control character from the execution', async () => {
    const item = errorItem('drift_detected', 'Sign in: No element found \u001b[2J for Role and Name button "Go"', { stepIntent: 'Sign\u001b[31m in' });
    const r = await explain(file(mcp({ [RPA]: [task(1, [[], [item]])] })));
    expect(r.code).toBe(4);
    expect(r.out).not.toMatch(/\u001b/);
  });
  it('Import Steps\' error item when several step lists failed (its message does not start with the code)', async () => {
    const message = 'None of the 2 step lists was adopted. orders: drift_detected: No element found for Visible Text "Go"';
    const item = { json: { error: message, message, details: { code: 'drift_detected', configError: false, name: 'orders', guidance: GUIDANCE.drift_detected, decidedBy: 'agent', drafts: [] } } };
    const r = await explained(mcp({ 'Import for approval': [task(1, [[], [item]])] }));
    expect(r.code, r.out).toBe(4);
    expect(r.env.data).toMatchObject({ node: 'Import for approval', code: 'drift_detected', message, fix: GUIDANCE.drift_detected, decidedBy: 'agent' });
  });

  it('an execution n8n redacted: exit 2, read the run log rows instead', async () => {
    const emptied = { json: {}, redaction: { redacted: true, reason: 'workflow_redaction_policy', error: { type: 'NodeOperationError' } } };
    const byInfo = mcp({ [RPA]: [task(1, [[], [emptied]])] });
    (byInfo.data as Record<string, unknown>).redactionInfo = { isRedacted: true, reason: 'workflow_redaction_policy', canReveal: false };
    const items = mcp({ [RPA]: [task(1, [[], [emptied]])] });
    const thrown = mcp({ [RPA]: [{ startTime: 1, executionIndex: 1, executionStatus: 'error', source: [], redactedError: { type: 'NodeOperationError' } }] });
    for (const execution of [byInfo, items, thrown]) {
      const r = await explained(execution);
      expect(r.code, r.out).toBe(2);
      expect(r.env.error).toMatchObject({ code: 'REDACTED', decidedBy: 'agent' });
      expect(r.env.error.fix).toMatch(/get_data_table_rows/);
      expect(r.env.error.fix).toContain('"812"');
    }
  });

  it('the [secret] backstop: in the message, the request and what the step looked for; only a plain address field stays', async () => {
    const input = {
      pin: 482913, password: 'abc.example.io', token: 'https://portal.example.com/api?token=tk-7a9f3e', code: 'ORD-77812',
      url: 'https://portal.example.com/orders', host: 'https://ops:hunter22@portal.example.com/',
    };
    const message = 'Confirm: a blocked request was attempted during the run: POST abc.example.io/orders/ORD-77812. Typed 482913 at https://portal.example.com/orders, then https://portal.example.com/api?token=tk-7a9f3e and https://ops:hunter22@portal.example.com/.';
    const r = await explained(mcp({ [RPA]: [task(1, [[], [errorItem('policy_violation', message, {}, input)]])] }));
    expect(r.code).toBe(4);
    expect(r.env.data.request).toBe('POST [secret]/orders/[secret]');
    expect(r.env.data.message).toBe('Confirm: a blocked request was attempted during the run: POST [secret]/orders/[secret]. Typed [secret] at https://portal.example.com/orders, then [secret] and [secret].');
    const lookedFor = 'Role and Name button "abc.example.io https://portal.example.com/api?token=tk-7a9f3e"';
    const drift = errorItem('drift_detected', 'Sign in: x', { missingControls: [{ step: 2, intent: 'Sign in', lookedFor, kind: 'buttons', offered: [], more: 0 }] }, input);
    expect((await explained(mcp({ [RPA]: [task(1, [[], [drift]])] }))).env.data.expected).toBe('Role and Name button "[secret] [secret]"');
    // A plain start address from the item's url field stays readable in the request.
    const start = { url: 'https://portal.example.com/orders/confirm', password: 'Pw-1a2b3c' };
    const plain = errorItem('policy_violation', 'Confirm: a blocked request was attempted during the run: POST https://portal.example.com/orders/confirm. If it only reads data, list it.', {}, start);
    expect((await explained(mcp({ [RPA]: [task(1, [[], [plain]])] }))).env.data.request).toBe('POST https://portal.example.com/orders/confirm');
  });

  it('the [secret] backstop hides dotted passphrases and user names, URLs with a password or a token', async () => {
    const input = { passphrase: 'blue.sky.rain', username: 'john.doe', site: 'https://user:pw@host/x', link: 'https://portal.example.com/a?token=tk-55aa77' };
    const values = Object.values(input);
    const message = `Send: a blocked request was attempted during the run: POST blue.sky.rain/john.doe. Seen ${values.join(' and ')}.`;
    const lookedFor = `Visible Text "${values.join(' ')}"`;
    const item = errorItem('policy_violation', message, { missingControls: [{ step: 4, intent: 'Send', lookedFor, kind: 'buttons', offered: [], more: 0 }] }, input);
    const r = await explained(mcp({ [RPA]: [task(1, [[], [item]])] }));
    expect(r.code).toBe(4);
    expect(r.env.data.request).toBe('POST [secret]/[secret]');
    expect(r.env.data.expected).toBe('Visible Text "[secret] [secret] [secret] [secret]"');
    const text = await explain(file(mcp({ [RPA]: [task(1, [[], [item]])] })));
    for (const out of [r.out, text.out]) for (const v of values) expect(out).not.toContain(v);
  });

  it('the [secret] backstop: a 4-character password; a one-time link or a token fragment in the url field', async () => {
    const reset = `https://x.example.com/reset/${'k9'.repeat(16)}`;
    for (const url of [reset, 'https://portal.example.com/cb#access_token=at-123456']) {
      const input = { password: 'q7Z!', url };
      const message = `Open: a blocked request was attempted during the run: POST ${url}. Typed q7Z! there.`;
      const r = await explained(mcp({ [RPA]: [task(1, [[], [errorItem('policy_violation', message, {}, input)]])] }));
      expect(r.code).toBe(4);
      expect(r.out).not.toContain('q7Z!');
      expect(r.out).not.toContain(url);
      expect(r.env.data.message).toContain('Typed [secret] there.');
    }
  });

  it('the active steps row as the incoming item (J20): the bot\'s name and version stay; the backstop still hides the rest', async () => {
    // The documented pattern: Get active steps → Run steps, so Run steps' error item carries the row's fields.
    const row = {
      name: 'j20-line-items', version: 1, steps: '{"name":"j20-line-items","steps":[]}', hash: 'b'.repeat(64), signature: 'c'.repeat(64),
      approvedBy: 'ops-lead@example.com', approvedAt: '2026-12-01T05:45:55.153Z', status: 'active', expiresAt: '2026-12-04T05:45:35.036Z',
      id: 30, createdAt: '2026-12-01T05:45:35.041Z', updatedAt: '2026-12-01T05:45:55.177Z', password: 'Pw-row-8d2k',
    };
    const message = 'Click Line Item Report: No element found for Role and Name button "Line Item Report" on https://portal.example.com/x after 30 s. Typed Pw-row-8d2k for j20-line-items.';
    const item = errorItem('drift_detected', message, { name: row.name, version: row.version, stepIntent: 'Click Line Item Report' }, row);
    const r = await explained(mcp({ [RPA]: [task(1, [[], [item]])] }));
    expect(r.code, r.out).toBe(4);
    expect(r.env.data).toMatchObject({ bot: 'j20-line-items', version: 1 });
    expect(r.env.data.message).toContain('Typed [secret] for j20-line-items.');
    expect(r.out).not.toContain('Pw-row-8d2k');
    // An item whose name is not the bot's (a feed's account holder, say) is still hidden where it shows.
    const feed = errorItem('drift_detected', 'Open: no element for Alice Example.', {}, { name: 'Alice Example' });
    const f = await explained(mcp({ [RPA]: [task(1, [[], [feed]])] }));
    expect(f.env.data.bot).toBe('orders');
    expect(f.out).not.toContain('Alice Example');
  });

  it('the text form says how many failed items it was given, and that a narrowed read may give fewer', async () => {
    const r = await explain(file(mcp({ [RPA]: [task(1, [[], [drift, drift]])] })));
    expect(r.out).toMatch(/Failed items given: 2 \(a narrowed read with truncateData may give fewer than failed\); this is the first\./);
  });
});
