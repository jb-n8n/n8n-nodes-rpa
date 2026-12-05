// The names of the workflows that ship with the package: each template has the name and file the table below gives,
// nothing public names them by their numbered names up to 0.2.0 but the one list of those names in code, and every
// lookup by name accepts both (setup renames the import form and the agent entry: setup-entries.test.ts "named as up to 0.2.0").
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { APPROVAL_NAMES } from '../setup/entry.mjs';
import { renamedForm, siteFormName, siteFormNames, WORKFLOW_NAMES } from '../setup/template.mjs';

/** The table the renaming follows: the name up to 0.2.0 (null for a workflow first shipped later), the name now, and the template's file now. */
const TABLE: [string | null, string, string][] = [
  ['RPA: 5 Import a bot', 'RPA: Import and approve a bot', 'import-and-approve-a-bot.json'],
  ['RPA: 3 Approve steps', 'RPA: Approve by email', 'approve-by-email.json'],
  ['RPA: 7 Agent entry', 'RPA: Coding agent access', 'coding-agent-access.json'],
  ['RPA: 6 One-time code', 'RPA: One-time sign-in code', 'one-time-sign-in-code.json'],
  ['RPA: 2 Data feed', 'RPA example: Scheduled bot with self-repair', 'example-scheduled-bot.json'],
  ['RPA: 0 Connection check', 'RPA example: Connection check', 'example-connection-check.json'],
  ['RPA: Hello world', 'RPA example: Hello world', 'example-hello-world.json'],
  [null, 'RPA: Operations', 'operations.json'],
  [null, 'RPA: Approved steps', 'approved-steps.json'],
];
const TEMPLATES = new URL('../templates/', import.meta.url);
const ROOT = new URL('../../../', import.meta.url);

describe('the shipped workflows\' names', () => {
  it('every template has the name and the file of the table, and the list in code is the table', () => {
    expect(readdirSync(TEMPLATES).filter((f) => f.endsWith('.json')).sort()).toEqual(TABLE.map(([, , file]) => file).sort());
    for (const [, name, file] of TABLE) expect(JSON.parse(readFileSync(new URL(file, TEMPLATES), 'utf8')).name, file).toBe(name);
    expect(Object.values(SHIPPED_WORKFLOWS).map((w) => [w.was, w.name, w.file])).toEqual(TABLE);
  });

  it('required workflows and examples are told apart by name: only the examples start with "RPA example:"', () => {
    const examples = TABLE.filter(([, name]) => name.startsWith('RPA example: ')).map(([, , file]) => file);
    expect(examples).toEqual(TABLE.map(([, , file]) => file).filter((f) => f.startsWith('example-')));
    for (const [, name] of TABLE) expect(name).not.toMatch(/\d/);
  });

  it('the approval workflow is found by its name or its name up to 0.2.0, with a copy\'s brackets', () => {
    for (const name of ['RPA: Approve by email', 'RPA: 3 Approve steps', 'RPA: Approve by email (Site B)', 'RPA: 3 Approve steps (Site B)']) expect(APPROVAL_NAMES.test(name), name).toBe(true);
    for (const name of ['RPA: Approve by email copy', 'RPA: 3 Approve steps!', 'My RPA: Approve by email', 'RPA: Approve steps']) expect(APPROVAL_NAMES.test(name), name).toBe(false);
  });

  it('the import form is found by either name, dated or not; a name up to 0.2.0 gets the new one in front, and only that', () => {
    for (const name of ['RPA: Import and approve a bot', 'RPA: 5 Import a bot', 'RPA: Import and approve a bot (2026-01-02)', 'RPA: 5 Import a bot (2026-01-02 10-30)']) {
      expect(WORKFLOW_NAMES.test(name), name).toBe(true);
    }
    for (const name of ['RPA: Import and approve a bot (Orders)', 'RPA: 5 Import a bot copy', 'RPA: Import a bot']) expect(WORKFLOW_NAMES.test(name), name).toBe(false);
    expect(renamedForm('RPA: 5 Import a bot')).toBe('RPA: Import and approve a bot');
    expect(renamedForm('RPA: 5 Import a bot (2026-01-02)')).toBe('RPA: Import and approve a bot (2026-01-02)');
    expect(renamedForm('RPA: 5 Import a bot (Orders)')).toBe('RPA: Import and approve a bot (Orders)');
    for (const name of ['RPA: Import and approve a bot', 'RPA: 5 Import a bot copy', 'Mine']) expect(renamedForm(name), name).toBeUndefined();
    // n8n refuses a name over 128 characters: a form whose new name would be longer keeps its name.
    const long = `RPA: 5 Import a bot (${'L'.repeat(79)}…) (2026-01-02 10-30)`;
    expect(long.length).toBeLessThanOrEqual(128);
    expect(renamedForm(long)).toBeUndefined();
  });

  it("a Site Login's own form: its name and its dated name fit n8n's 128 characters; found by either name", () => {
    const site = 'S'.repeat(200);
    expect(`${siteFormName(site)} (2026-01-02 10-30)`.length).toBeLessThanOrEqual(128);
    expect(siteFormNames('Orders').test('RPA: Import and approve a bot (Orders)')).toBe(true);
    expect(siteFormNames('Orders').test('RPA: 5 Import a bot (Orders) (2026-01-02)')).toBe(true);
    expect(siteFormNames(site).test(`RPA: 5 Import a bot (${site.slice(0, 79)}…)`)).toBe(true);
    expect(siteFormNames(site).test(`RPA: Import and approve a bot (${site.slice(0, 79)}…)`)).toBe(true);
    expect(siteFormNames('Orders').test('RPA: Import and approve a bot (Other)')).toBe(false);
  });

  it('no public file names a workflow by its numbered name, but the one list of those names and what is history', () => {
    // Where the old names belong: the list in code (and the deploy script's own, in a script with no dependencies, with its
    // test), this test, the changelog, and what 0.1.0 shipped or described (kept as it was).
    const ALLOWED = new Set([
      'packages/n8n-nodes-rpa/nodes/Playwright/shipped-workflows.ts',
      'deploy/scripts/configure-n8n.mjs',
      'deploy/scripts/test/configure-n8n.test.mjs',
      'packages/n8n-nodes-rpa/test/workflow-names.test.ts',
      'CHANGELOG.md',
      'packages/n8n-nodes-rpa/setup/template-010.mts',
      // What each release shipped, as its tag has it (0.2.0's workflows carry their names up to 0.2.0).
      'packages/n8n-nodes-rpa/setup/shipped-versions.json',
      'packages/n8n-nodes-rpa/test/fixtures/template-0.1.0-5-import-a-bot.json',
      'packages/n8n-nodes-rpa/test/fixtures/node-v1-description.json',
    ]);
    const old = new RegExp(`RPA: ?\\d|${TABLE.flatMap(([was]) => (was === null ? [] : [was])).map((was) => was.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}`);
    const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => f && !ALLOWED.has(f) && !/\.(png|jpe?g|gif|ico|webp|mp4|zip|pdf|woff2?|ttf|exe|dll|nupkg)$/i.test(f));
    const found: string[] = [];
    for (const f of files) {
      let text: string;
      try {
        text = readFileSync(new URL(f, ROOT), 'utf8');
      } catch {
        continue; // a link or a file this checkout does not have
      }
      text.split('\n').forEach((line, i) => {
        if (old.test(line)) found.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(found).toEqual([]);
  });
});
