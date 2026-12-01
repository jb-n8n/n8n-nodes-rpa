// The error catalogue (dist/error-catalogue.json, scripts/build-error-catalogue.mjs): every code the engine gives, with
// the node's own guidance as the fix and who acts on it (decidedBy). It is made from the node's guidance
// (nodes/Playwright/guidance.ts), so it never drifts from what n8n shows; these tests keep it and the errors reference
// in step, and keep the agent entry's answer on the same decision.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { blockedActionAddress } from 'n8n-rpa-engine';
import {
  CAUSES, CHECKED_NOT_RUN, CODE_REFUSED_GUIDANCE, CONFIG_GUIDANCE, DECIDED_BY, decidedByFor, decisionFor, ERRORS_DOCS, errorCatalogue, GUIDANCE, guidanceFor,
  LOGIN_PAGE_GUIDANCE, VALUE_NOT_TAKEN_GUIDANCE, writeMarkGuidance,
} from '../nodes/Playwright/errors.js';
import { ACTION_ADDRESS_GUIDANCE, PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { SIGN_IN_BUDGET_FIX } from '../nodes/Playwright/sign-in-budget.js';
import { evaluate } from './template-harness.js';

const root = new URL('../../../', import.meta.url);
const ERRORS_MD = readFileSync(new URL('docs/reference/errors.md', root), 'utf8');
const CATALOGUE_FILE = new URL('../dist/error-catalogue.json', import.meta.url);
const CODES = Object.keys(GUIDANCE).sort();

/** The codes of the errors reference's Codes table, in its order. */
function codesOfTheTable(): string[] {
  const start = ERRORS_MD.indexOf('\n## Codes\n');
  const table = ERRORS_MD.slice(start, ERRORS_MD.indexOf('\n## ', start + 5));
  return [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
}
/** The anchors of the errors reference's headings, as GitHub makes them. */
const anchors = new Set([...ERRORS_MD.matchAll(/^#{1,4} (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')));

describe('the error catalogue', () => {
  const catalogue = errorCatalogue();

  it('is built into dist/error-catalogue.json as the node gives it', () => {
    expect(JSON.parse(readFileSync(CATALOGUE_FILE, 'utf8'))).toEqual(JSON.parse(JSON.stringify(catalogue)));
  });

  it('covers every code the engine gives, and every row of the errors reference, both ways', () => {
    const listed = catalogue.codes.map((c) => c.code).sort();
    expect(listed).toEqual(CODES);
    expect(codesOfTheTable().sort()).toEqual(listed);
  });

  it('gives each code, each cause and the configuration error a fix and who acts on it', () => {
    for (const entry of catalogue.codes) {
      expect(entry.fix, entry.code).toBe(GUIDANCE[entry.code]);
      expect(['agent', 'person'], entry.code).toContain(entry.decidedBy);
      expect(entry.decidedBy, entry.code).toBe(DECIDED_BY[entry.code]);
      for (const cause of entry.causes) {
        expect(['agent', 'person'], `${entry.code}: ${cause.when}`).toContain(cause.decidedBy);
        expect(cause.fix.length, cause.when).toBeGreaterThan(20);
        expect(cause.when.length, cause.fix).toBeGreaterThan(10);
      }
    }
    expect(catalogue.configError).toEqual({ code: 'config_error', fix: CONFIG_GUIDANCE, decidedBy: 'person', docs: `${ERRORS_DOCS}#errors-reference` });
    expect(catalogue.codes.flatMap((c) => c.causes)).toHaveLength(CAUSES.length);
  });

  it('links the errors reference at this version\'s tag', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(PACKAGE_VERSION).toBe(pkg.version);
    expect(ERRORS_DOCS).toBe(`https://github.com/jb-n8n/n8n-nodes-rpa/blob/v${pkg.version}/docs/reference/errors.md`);
    // Every link to the repository's files from the package (its README, the setup command, the credentials) is at the tag.
    const files = ['README.md', 'setup/setup.mts', ...readdirSync(new URL('../credentials/', import.meta.url)).filter((f) => f.endsWith('.ts')).map((f) => `credentials/${f}`)];
    let links = 0;
    for (const f of files) {
      for (const m of readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').matchAll(/github\.com\/jb-n8n\/n8n-nodes-rpa\/(?:blob|tree)\/([^/\s)'`]+)/g)) {
        links++;
        expect([`v${pkg.version}`, 'v${PACKAGE_VERSION}'], `${f}: ${m[0]}`).toContain(m[1]);
      }
    }
    expect(links).toBeGreaterThan(15);
  });

  it('links each entry to a part of the errors reference that exists', () => {
    for (const entry of catalogue.codes) {
      for (const docs of [entry.docs, ...entry.causes.map((c) => c.docs)]) {
        expect(docs.startsWith(`${ERRORS_DOCS}#`), docs).toBe(true);
        expect(anchors, docs).toContain(docs.slice(docs.indexOf('#') + 1));
      }
    }
  });

  it('a person acts on what an agent may not change: credentials, reset keys, login pages, the runner, private network', () => {
    for (const code of ['login_failed', 'account_locked', 'auth_blocked', 'locked_out', 'browser_unavailable', 'policy_violation', 'password_change_failed', 'runner_unavailable'] as const) {
      expect(DECIDED_BY[code], code).toBe('person');
    }
    for (const code of ['drift_detected', 'not_found', 'incomplete', 'script_untrusted', 'busy', 'site_down'] as const) expect(DECIDED_BY[code], code).toBe('agent');
    // The site's address: a wrong one in the steps is the agent's; a certificate the browser does not trust, the person's.
    const unreachable = 'The site sandbox:8080 could not be found (browser: page.goto: net::ERR_NAME_NOT_RESOLVED at http://sandbox:8080/)';
    const certificate = 'The site could not be reached (browser: page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://portal.example.com/)';
    expect(guidanceFor('site_down', unreachable)).toBe(guidanceFor('site_down', certificate));
    expect(decidedByFor('site_down', unreachable)).toBe('agent');
    expect(decidedByFor('site_down', certificate)).toBe('person');
    expect(decisionFor('site_down', certificate, guidanceFor('site_down', certificate)).decidedBy).toBe('person');
    // A step that opens an address that looks like an action: the agent changes the step.
    const action = blockedActionAddress('GET portal.example.com/account/logout');
    expect(guidanceFor('policy_violation', action)).toBe(ACTION_ADDRESS_GUIDANCE);
    expect(decidedByFor('policy_violation', action)).toBe('agent');
    // Code mails and their matching settings: the person's (the mailbox setup is security-relevant).
    expect(decidedByFor('auth_blocked', 'detected:mfa_code: Several code mails arrived for this sign-in')).toBe('person');
    expect(decidedByFor('auth_blocked', 'detected:mfa_code: the one-time code workflow returned no item')).toBe('person');
    expect(decidedByFor('auth_blocked', 'detected:mfa_code: the site rejected the one-time code from the workflow twice')).toBe('person');
    expect(decidedByFor('policy_violation', 'signIn: https://portal.example.com/sso is not one of the Pages Where the Password May Be Typed')).toBe('person');
    expect(decidedByFor('policy_violation', 'Step 2 (Type into From): the field "From" did not take the value "x"')).toBe('agent');
    expect(decidedByFor('policy_violation', 'Step 9 (Click Post): the target is a declared write control and needs write: true')).toBe('person');
    expect(decidedByFor('drift_detected', 'No element found for Visible Text "Go"')).toBe('agent');
  });

  it('decides by the same cause the guidance is chosen by', () => {
    const samples: [string, string][] = [
      ['auth_blocked', 'detected:mfa_code: the site rejected the one-time code from the workflow twice'],
      ['policy_violation', 'signIn: https://portal.example.com/sso is not one of the Pages Where the Password May Be Typed'],
      ['policy_violation', 'Step 2 (Type into From): the field "From" did not take the value "x"'],
      ['policy_violation', 'Step 9 (Click Post): the target is a declared write control and needs write: true'],
    ];
    for (const [code, message] of samples) {
      const cause = CAUSES.find((c) => c.code === code && c.is?.(message));
      expect(cause, message).toBeDefined();
      expect(guidanceFor(code as never, message)).toBe(cause!.guidance(message));
      expect(decidedByFor(code as never, message)).toBe(cause!.decidedBy);
    }
    expect(guidanceFor('auth_blocked', 'detected:mfa_code: the site rejected the one-time code from the workflow twice')).toBe(CODE_REFUSED_GUIDANCE);
    expect(guidanceFor('policy_violation', 'signIn: x is not one of the Pages Where the Password May Be Typed')).toBe(LOGIN_PAGE_GUIDANCE);
    expect(guidanceFor('policy_violation', 'Step 2 (Type into From): the field "From" did not take the value "x"')).toBe(VALUE_NOT_TAKEN_GUIDANCE);
    expect(guidanceFor('policy_violation', 'Step 9 (Click Post): the target is a declared write control and needs write: true')).toBe(writeMarkGuidance('9'));
  });

  it('holds the fixes Import Steps gives of its own, with who acts on them', () => {
    const fixes = catalogue.codes.flatMap((c) => c.causes.map((cause) => [c.code, cause.fix, cause.decidedBy]));
    expect(fixes).toContainEqual(['policy_violation', CHECKED_NOT_RUN, 'agent']);
    expect(fixes).toContainEqual(['locked_out', SIGN_IN_BUDGET_FIX, 'person']);
    // Import Steps decides by the guidance it gave, whatever the message.
    expect(decisionFor('policy_violation', 'step 3: unknown verb', CHECKED_NOT_RUN).decidedBy).toBe('agent');
    expect(decisionFor('locked_out', 'This account signed in 10 times in the last hour', SIGN_IN_BUDGET_FIX).decidedBy).toBe('person');
    // A message that says what to do (no guidance): the person, and the fix says so.
    expect(decisionFor('policy_violation', 'May Be Typed Into does not list erp.example.com', '')).toMatchObject({ decidedBy: 'person', fix: expect.stringMatching(/message says what to do/) });
  });

  it('notes for script_untrusted that the n8n MCP binds credentials by type, so the agent binds them by id', () => {
    const entry = catalogue.codes.find((c) => c.code === 'script_untrusted')!;
    expect(entry.agentNote).toMatch(/by type/);
    expect(entry.agentNote).toMatch(/list_credentials/);
    expect(entry.agentNote).toMatch(/by (its|their) id/);
    expect(entry.agentNote).toMatch(/RPA Step Signing/);
  });

  it('names no Playwright, and promises nothing', () => {
    const text = JSON.stringify(catalogue);
    expect(text).not.toMatch(/\b(secure\w*|safe\w*|guarantee\w*)\b/i);
    expect(text.replace(/playwright_(steps|runs)/g, '')).not.toMatch(/playwright/i);
  });
});

describe('the agent entry decides as the catalogue does', () => {
  const t = JSON.parse(readFileSync(new URL('../templates/7-agent-entry.json', import.meta.url), 'utf8')) as { nodes: { name: string; parameters: Record<string, unknown> }[] };
  const importFailed = t.nodes.find((n) => n.name === 'Import failed')!;
  const answer = (json: unknown) => (evaluate(String(importFailed.parameters.jsonOutput), { $json: json, $: () => ({ first: () => ({ json: { action: 'approve' } }) }) }) as { envelope: { error: Record<string, string> } }).envelope.error;

  it('Import failed passes on the fix and decidedBy of Import Steps\' error item', () => {
    expect(answer({ message: 'login_failed: rejected', details: { code: 'login_failed', guidance: GUIDANCE.login_failed, decidedBy: 'person' } }))
      .toEqual({ code: 'LOGIN_FAILED', message: 'login_failed: rejected', fix: GUIDANCE.login_failed, decidedBy: 'person' });
    expect(answer({ message: 'policy_violation: x', details: { code: 'policy_violation', guidance: CHECKED_NOT_RUN, decidedBy: 'agent' } })).toMatchObject({ fix: CHECKED_NOT_RUN, decidedBy: 'agent' });
    // An item without decidedBy (a configuration error) is the person's.
    expect(answer({ message: 'Try Only must be set directly', details: { code: null, configError: true, guidance: CONFIG_GUIDANCE } })).toMatchObject({ code: 'SETTING', decidedBy: 'person' });
  });
});
