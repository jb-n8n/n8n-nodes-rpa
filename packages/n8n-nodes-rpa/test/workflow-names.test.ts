// The names of the workflows that ship with the package: each template has the name and file the table below gives,
// and nothing public names a workflow by a numbered name ("RPA: 5 …").
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { APPROVAL_NAMES } from '../setup/entry.mjs';
import { siteFormName, siteFormNames, WORKFLOW_NAMES } from '../setup/template.mjs';

/** Each shipped workflow's name and the template's file. */
const TABLE: [string, string][] = [
  ['RPA: Import and approve a bot', 'import-and-approve-a-bot.json'],
  ['RPA: Approve by email', 'approve-by-email.json'],
  ['RPA: Coding agent access', 'coding-agent-access.json'],
  ['RPA: One-time sign-in code', 'one-time-sign-in-code.json'],
  ['RPA example: Scheduled bot with self-repair', 'example-scheduled-bot.json'],
  ['RPA example: Connection check', 'example-connection-check.json'],
  ['RPA example: Hello world', 'example-hello-world.json'],
  ['RPA: Operations', 'operations.json'],
  ['RPA: Approved steps', 'approved-steps.json'],
];
const TEMPLATES = new URL('../templates/', import.meta.url);
const ROOT = new URL('../../../', import.meta.url);

describe('the shipped workflows\' names', () => {
  it('every template has the name and the file of the table, and the list in code is the table', () => {
    expect(readdirSync(TEMPLATES).filter((f) => f.endsWith('.json')).sort()).toEqual(TABLE.map(([, file]) => file).sort());
    for (const [name, file] of TABLE) expect(JSON.parse(readFileSync(new URL(file, TEMPLATES), 'utf8')).name, file).toBe(name);
    expect(Object.values(SHIPPED_WORKFLOWS).map((w) => [w.name, w.file])).toEqual(TABLE);
  });

  it('required workflows and examples are told apart by name: only the examples start with "RPA example:"', () => {
    const examples = TABLE.filter(([name]) => name.startsWith('RPA example: ')).map(([, file]) => file);
    expect(examples).toEqual(TABLE.map(([, file]) => file).filter((f) => f.startsWith('example-')));
    for (const [name] of TABLE) expect(name).not.toMatch(/\d/);
  });

  it('the approval workflow is found by its name, with a copy\'s brackets', () => {
    for (const name of ['RPA: Approve by email', 'RPA: Approve by email (Site B)']) expect(APPROVAL_NAMES.test(name), name).toBe(true);
    for (const name of ['RPA: Approve by email copy', 'My RPA: Approve by email', 'RPA: Approve steps']) expect(APPROVAL_NAMES.test(name), name).toBe(false);
  });

  it('the import form is found by its name, dated or not', () => {
    for (const name of ['RPA: Import and approve a bot', 'RPA: Import and approve a bot (2026-01-02)', 'RPA: Import and approve a bot (2026-01-02 10-30)']) {
      expect(WORKFLOW_NAMES.test(name), name).toBe(true);
    }
    for (const name of ['RPA: Import and approve a bot (Orders)', 'RPA: Import and approve a bot copy', 'RPA: Import a bot']) expect(WORKFLOW_NAMES.test(name), name).toBe(false);
  });

  it("a Site Login's own form: its name and its dated name fit n8n's 128 characters; found by its name, dated or not", () => {
    const site = 'S'.repeat(200);
    expect(`${siteFormName(site)} (2026-01-02 10-30)`.length).toBeLessThanOrEqual(128);
    expect(siteFormNames('Orders').test('RPA: Import and approve a bot (Orders)')).toBe(true);
    expect(siteFormNames('Orders').test('RPA: Import and approve a bot (Orders) (2026-01-02)')).toBe(true);
    expect(siteFormNames(site).test(siteFormName(site))).toBe(true);
    expect(siteFormNames('Orders').test('RPA: Import and approve a bot (Other)')).toBe(false);
  });

  it('no public file names a workflow by a numbered name, but this test and the changelog (history)', () => {
    const ALLOWED = new Set(['packages/n8n-nodes-rpa/test/workflow-names.test.ts', 'CHANGELOG.md']);
    const old = /RPA: ?\d/;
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
