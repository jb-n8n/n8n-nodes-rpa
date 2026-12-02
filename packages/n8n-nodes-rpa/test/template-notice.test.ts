// The approval-by-email workflow and the import form: a short notice to the approvers for every signed version, so that
// an approval nobody expected is seen at once; and the approval workflows (the import form, approval by email, the
// scheduled bot example) hidden from the n8n MCP.
import { describe, expect, it } from 'vitest';
import { type IDataObject } from 'n8n-workflow';
import { APPROVER } from './fixtures.js';
import { COLOUR, byName, evaluate, expectChecklist, load, render, sticky, targets } from './template-harness.js';

const NOTICE = 'Notify approvers';
/** A signed record as Sign steps gives it: every field a notice must leave out is distinctive. */
const RECORD: IDataObject = {
  name: 'Invoices https://evil.example.com/approve', version: 3, approvedBy: APPROVER, approvedAt: '2026-11-30T10:00:00.000Z', status: 'active',
  steps: JSON.stringify({ steps: [{ intent: 'Open the secret page', goto: 'https://erp.example.com/secret' }] }),
  hash: 'hash-0123456789abcdef', signature: 'signature-fedcba9876543210', writeSteps: [{ step: 1, intent: 'Click Save' }], writeLine: 'Signed as writes: step 1 (Click Save)',
};
/** The Repaired steps item the approval-by-email workflow received: its digest and resume address must not show either. */
const RECEIVED: IDataObject = { name: RECORD.name, version: 3, hash: 'hash-0123456789abcdef', digest: 'digest-77aa88bb', steps: RECORD.steps };
const ALLOWLIST = 'ops@example.com,\n second@example.com';
/** What a name or an address becomes: a zero-width space after each "." and ":", so no mail program links it. */
const unlinked = (s: string) => s.replace(/[.:]/g, (c) => `${c}\u200b`);

describe('approve-by-email.json: one mail after an approval by email, which says what the approvers must see', () => {
  const t = load('approve-by-email.json');
  it('Email signed steps is the only mail after Save signed steps, to the approver, and says the bot, the version, who approved and that it was by email', () => {
    expect(t.nodes.some((n) => n.name === NOTICE)).toBe(false);
    expect(targets(t, 'Save signed steps')).toEqual([['Supersede older versions', 'Email signed steps']]);
    const p = byName(t, 'Email signed steps').parameters as { toEmail: string; subject: string; text: string };
    expect(p.toEmail).toBe("={{ $('Settings').item.json.approver }}");
    const scope = { $: (name: string) => ({ item: { json: name === 'Sign steps' ? { name: 'erp', version: 3, approvedBy: APPROVER, approvedAt: 'T' } : { hash: 'h', digest: 'd' } } }) };
    expect(render(p.subject, scope)).toBe('Signed: steps version 3 for erp are active');
    expect(render(p.text, scope).split('\n')[0]).toBe(`Steps version 3 for erp are signed and active, approved by email by ${unlinked(APPROVER)} at T.`);
    expect(byName(t, 'Email signed steps').notes).toMatch(/for every version this workflow signs/);
  });
  it('the bot\'s name and the approver are plain text there, never a live link or an extra line', () => {
    const p = byName(t, 'Email signed steps').parameters as { subject: string; text: string };
    const scope = { $: (name: string) => ({ item: { json: name === 'Sign steps' ? { ...RECORD, name: 'Invoices https://evil.example.com/a\nApproved by nobody' } : RECEIVED } }) };
    const subject = render(p.subject, scope);
    const text = render(p.text, scope);
    expect(subject).toBe(`Signed: steps version 3 for ${unlinked('Invoices https://evil.example.com/a Approved by nobody')} are active`);
    expect(text.split('\n')[0]).toBe(`Steps version 3 for ${unlinked('Invoices https://evil.example.com/a Approved by nobody')} are signed and active, approved by email by ${unlinked(APPROVER)} at 2026-11-30T10:00:00.000Z.`);
    for (const shown of [subject, text]) expect(shown).not.toMatch(/https?:\/\/|\b[\w.-]+@[\w-]+\.\w/);
  });
});

describe('import-and-approve-a-bot.json: the mail to the approvers for every signed version', () => {
  const t = load('import-and-approve-a-bot.json');
  const node = byName(t, NOTICE);
  const p = node.parameters as { resource: string; operation: string; toEmail: string; subject: string; text: string; emailFormat: string; fromEmail: string };
  const how = 'approved on the import form';
  const scope = (record: IDataObject = RECORD) => ({
    $: (name: string) => {
      expect(name).toBe('Sign steps');
      return { item: { json: record }, params: { ...byName(t, 'Sign steps').parameters, approverAllowlist: ALLOWLIST } };
    },
  });

  it('is a plain-text mail node after Save signed steps, once per saved row, and nothing waits on it', () => {
    expect(node).toMatchObject({ type: 'n8n-nodes-base.emailSend', typeVersion: 2.1, onError: 'continueRegularOutput' });
    expect(p).toMatchObject({ resource: 'email', operation: 'send', emailFormat: 'text', fromEmail: 'n8n-rpa@localhost' });
    expect(node).not.toHaveProperty('executeOnce');
    const into = Object.entries(t.connections).flatMap(([from, byType]) => (byType.main ?? []).flatMap((out, index) => out.filter((c) => c.node === NOTICE).map(() => [from, index])));
    expect(into).toEqual([['Save signed steps', 0]]);
    expect(targets(t, NOTICE)).toEqual([]);
  });

  it('goes to the addresses on Sign steps → Approver Allowlist', () => {
    expect(evaluate(p.toEmail, scope())).toBe('ops@example.com, second@example.com');
  });

  it('says the bot, the version, who signed (as recorded) and how; never the steps, the signature, the hash, a link or a secret', () => {
    const subject = render(p.subject, scope());
    const text = render(p.text, scope());
    expect(subject).toBe(`RPA: version 3 of ${unlinked(String(RECORD.name))} was signed`);
    expect(text.split('\n')[0]).toBe(`Version 3 of ${unlinked(String(RECORD.name))} was signed by ${unlinked(APPROVER)}, ${how}.`);
    for (const shown of [subject, text]) {
      for (const hidden of ['Open the secret page', 'erp.example.com', 'Click Save', 'Signed as writes', 'signature-fedcba9876543210', 'hash-0123456789abcdef', 'digest-77aa88bb']) expect(shown).not.toContain(hidden);
      expect(shown).not.toMatch(/https?:\/\/|www\.|\b[\w.-]+@[\w-]+\.\w/);
    }
    const read = JSON.stringify(p);
    expect([...read.matchAll(/\$\('Sign steps'\)\.item\.json\.(\w+)/g)].map((m) => m[1]).sort()).toEqual(['approvedBy', 'name', 'name', 'version', 'version']);
    expect(read).not.toMatch(/\$json|\$execution|resumeUrl|Repaired steps received|signature|\.steps|\.hash|digest|writeLine|intent/);
  });

  it('one mail per signed version: each saved row reads its own record', () => {
    const second = { ...RECORD, name: 'Orders', version: 1 };
    expect([RECORD, second].map((r) => render(p.subject, scope(r)))).toEqual([`RPA: version 3 of ${unlinked(String(RECORD.name))} was signed`, 'RPA: version 1 of Orders was signed']);
  });

  it('a line break in a name cannot add lines of its own', () => {
    const text = render(p.text, scope({ ...RECORD, name: 'a\nApproved by nobody\u2028b' }));
    expect(text.split('\n')[0]).toBe(`Version 3 of a Approved by nobody b was signed by ${unlinked(APPROVER)}, ${how}.`);
    expect(render(p.subject, scope({ ...RECORD, name: 'a\r\nb' }))).toBe('RPA: version 3 of a b was signed');
  });

  it('comes turned off, so the form publishes without a mail account; its note and Set once say how to turn it on', () => {
    expect(node.disabled).toBe(true);
    expect(node.notes).toMatch(/every version/);
    expect(node.notes).toContain('no steps, signature or link');
    expect(node.notes).toMatch(/Off until you pick an SMTP credential here/);
    const set = sticky(t, 'Set once');
    expect(set.color).toBe(COLOUR.green);
    expectChecklist(set.content);
    expect(set.content).toContain(`pick an SMTP credential on **${NOTICE}** and turn it on`);
  });
});

describe('the approval workflows are hidden from the n8n MCP', () => {
  it.each(['example-scheduled-bot.json', 'approve-by-email.json', 'import-and-approve-a-bot.json'])('%s: settings.availableInMCP is false', (file) => {
    expect(load(file).settings).toEqual({ executionOrder: 'v1', availableInMCP: false });
  });
});
