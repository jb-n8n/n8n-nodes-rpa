// The error catalogue (dist/error-catalogue.json, scripts/build-error-catalogue.mjs): every code the engine gives, with
// the node's own guidance as the fix and who acts on it (decidedBy). It is made from the node's guidance
// (nodes/Playwright/guidance.ts), so it never drifts from what n8n shows; these tests keep it and the errors reference
// in step, and keep the agent entry's answer on the same decision.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { blockedActionAddress, type ErrorCode } from 'n8n-rpa-engine';
import { CONTROL_OUTCOME_UNKNOWN, controlOutcomeUnknown } from '../../engine/src/desktop/control-client.js';
import { CONTROL_MACHINE_GAVE, noFreeBrowserSession, runnerTooOldFor } from '../../engine/src/messages.js';
import {
  CAUSES, CHECKED_NOT_RUN, CODE_REFUSED_GUIDANCE, CONFIG_GUIDANCE, DECIDED_BY, decidedByFor, decisionFor, ERRORS_DOCS, errorCatalogue, GUIDANCE, guidanceFor,
  CONTROL_MACHINE_GAVE_WORDS, CONTROL_MACHINE_TOO_OLD_GUIDANCE, LOCK_LOST_GUIDANCE, LOGIN_PAGE_GUIDANCE, MACHINE_REVOKED_GUIDANCE, NO_FREE_MACHINE_GUIDANCE, NO_FREE_SESSION_GUIDANCE, OUTCOME_UNKNOWN_GUIDANCE, OUTCOME_UNKNOWN_WORDS, VALUE_NOT_TAKEN_GUIDANCE,
  writeMarkGuidance, type DecidedBy,
} from '../nodes/Playwright/errors.js';
import { ACTION_ADDRESS_GUIDANCE, DOWNLOAD_TYPE_GUIDANCE, INVALID_STEPS_GUIDANCE, PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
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

  it("gives RPA Control's answers their own fix: no_free_machine, machine_revoked, lock_lost, and a run whose outcome is unknown", () => {
    const rows: [ErrorCode, string, string, DecidedBy][] = [
      ['busy', 'No machine of pool "erp" was free in RPA Control within the wait of 300 s (no_free_machine). Gave up after 1 attempt: the wait for a free machine (300 s) was over.', NO_FREE_MACHINE_GUIDANCE, 'agent'],
      ['runner_unavailable', 'RPA Control says the machine "win-01" was revoked (machine_revoked): an administrator must enroll it again, or choose another machine or pool.', MACHINE_REVOKED_GUIDANCE, 'person'],
      ['runner_unavailable', 'RPA Control refused the connection (lock_lost, HTTP 409).', LOCK_LOST_GUIDANCE, 'person'],
      ['runner_unavailable', `Step 3 (Sign in): the desktop runner did not answer act within 13 s (${controlOutcomeUnknown('win-01')})`, OUTCOME_UNKNOWN_GUIDANCE, 'person'],
      ['runner_unavailable', runnerTooOldFor("a row target (a grid row named by a column's value)", '0.3.0', 'win-01'), CONTROL_MACHINE_TOO_OLD_GUIDANCE, 'person'],
    ];
    for (const [code, message, fix, who] of rows) {
      expect(guidanceFor(code, message), message).toBe(fix);
      expect(decidedByFor(code, message), message).toBe(who);
      expect(catalogue.codes.find((c) => c.code === code)!.causes, message).toContainEqual(expect.objectContaining({ fix, decidedBy: who }));
    }
    // The node's copy of the engine's words for an unknown outcome.
    expect(CONTROL_OUTCOME_UNKNOWN).toContain(OUTCOME_UNKNOWN_WORDS);
    // A machine RPA Control gave the run, too old for the steps: the message names it, and neither the message nor the
    // guidance names the RPA Desktop Runner credential (that run did not use one). Directly, the code's own fix.
    expect(CONTROL_MACHINE_GAVE_WORDS).toBe(CONTROL_MACHINE_GAVE);
    const tooOld = runnerTooOldFor('a readTable step', '0.3.0', 'win-01');
    expect(tooOld).toBe('these steps hold a readTable step, which needs the Windows package 0.3.0 or later on machine "win-01" (the machine RPA Control gave this run): upgrade the Windows package on machine "win-01" to this node\'s version, or choose another machine or pool');
    for (const text of [tooOld, guidanceFor('runner_unavailable', tooOld)]) expect(text).not.toMatch(/Desktop Runner credential|rpa status/);
    expect(guidanceFor('runner_unavailable', runnerTooOldFor('a readTable step', '0.3.0'))).toBe(GUIDANCE.runner_unavailable);
    // It never tells anyone to run the steps again as if nothing had happened.
    expect(OUTCOME_UNKNOWN_GUIDANCE).not.toMatch(/try again|retry|safe/i);
    // A busy desktop runner reached directly, and a runner n8n could not use, keep the code's own fix.
    expect(guidanceFor('busy', 'the desktop runner is busy with another run')).toBe(GUIDANCE.busy);
    expect(guidanceFor('runner_unavailable', 'Could not connect to the desktop runner at wss://runner.example.com:8765/rpa/v1')).toBe(GUIDANCE.runner_unavailable);
  });

  it('gives a browser run with no free session its own fix (no_free_session), and keeps browser_unavailable for the rest', () => {
    const busy = noFreeBrowserSession('ws://browser:3000/', 300);
    expect(guidanceFor('busy', busy)).toBe(NO_FREE_SESSION_GUIDANCE);
    expect(decidedByFor('busy', busy)).toBe('agent');
    expect(catalogue.codes.find((c) => c.code === 'busy')!.causes).toContainEqual(expect.objectContaining({ fix: NO_FREE_SESSION_GUIDANCE, decidedBy: 'agent' }));
    expect(NO_FREE_SESSION_GUIDANCE).toContain('Wait for a Free Browser Session');
    expect(NO_FREE_SESSION_GUIDANCE).not.toMatch(/credential|token/i);
    // Every other browser failure (unreachable, a refused token) keeps the code's own fix.
    expect(guidanceFor('browser_unavailable', 'The browser server at ws://browser:3000/ refused the token. Check the Token in the RPA Browser credential.')).toBe(GUIDANCE.browser_unavailable);
    // The Site Login's lock keeps the busy code's own fix.
    expect(guidanceFor('busy', 'another run using this Site Login is in progress')).toBe(GUIDANCE.busy);
  });

  it('names the option for a download type a step does not accept, and the reference for a step document that does not parse', () => {
    const download = 'Step 4 (Download the invoice): download type image/jpeg is not allowed';
    expect(guidanceFor('incomplete', download)).toBe(DOWNLOAD_TYPE_GUIDANCE);
    expect(DOWNLOAD_TYPE_GUIDANCE).toContain('Allowed File Types');
    // Widening what a run may download is the person's choice.
    expect(decidedByFor('incomplete', download)).toBe('person');
    const invalid = 'invalid steps: steps[0] has unknown key "colour"';
    expect(guidanceFor('policy_violation', invalid)).toBe(INVALID_STEPS_GUIDANCE);
    expect(INVALID_STEPS_GUIDANCE).toContain('docs/reference/steps.md');
    expect(decidedByFor('policy_violation', invalid)).toBe('agent');
    // Other incomplete and not_found messages keep the code's own fix, which says what to check, not only what happened.
    expect(guidanceFor('incomplete', 'run cancelled')).toBe(GUIDANCE.incomplete);
    expect(guidanceFor('not_found', 'HTTP 404 at https://portal.example.com/orders')).toBe(GUIDANCE.not_found);
    for (const code of ['incomplete', 'not_found'] as const) expect(GUIDANCE[code]).toMatch(/details\.log/);
  });

  it('holds the fixes Import Steps gives of its own, with who acts on them', () => {
    const fixes = catalogue.codes.flatMap((c) => c.causes.map((cause) => [c.code, cause.fix, cause.decidedBy]));
    expect(fixes).toContainEqual(['policy_violation', CHECKED_NOT_RUN, 'agent']);
    // A spent Sign-Ins Per Hour is not locked_out: Import Steps codes it sign_in_budget (the agent entry's SIGN_IN_BUDGET).
    expect(fixes.filter(([, fix]) => fix === SIGN_IN_BUDGET_FIX)).toEqual([]);
    // Import Steps decides by the guidance it gave, whatever the message.
    expect(decisionFor('policy_violation', 'step 3: unknown verb', CHECKED_NOT_RUN).decidedBy).toBe('agent');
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
  const t = JSON.parse(readFileSync(new URL('../templates/coding-agent-access.json', import.meta.url), 'utf8')) as { nodes: { name: string; parameters: Record<string, unknown> }[] };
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
