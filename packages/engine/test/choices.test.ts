// Optional groups (runIf) and allowed requests (allow): the step rules, the approver's answers, the policy they make,
// and what an import and the trust gate do with them. The browser runs are in run-choices.test.ts.
import { describe, expect, it } from 'vitest';
import { importSource } from '../src/import/index.js';
import { repairPrecondition } from '../src/lane/task.js';
import { checkTrust } from '../src/lane/trust.js';
import { REPAIR_REFUSED_CHOICES, UNSIGNED_WRITES } from '../src/messages.js';
import { effectivePolicy, noWritePolicy } from '../src/policy/derive.js';
import { validateScript } from '../src/policy/validate.js';
import { ALLOWED_INVALID, applyChoices, CHOICES_NOT_STEPS, GROUPS_INVALID, hasChoices, parseAllowedRequests, parseOptionalGroups } from '../src/proposal/choices.js';
import { allowableFound, foundTogether } from '../src/proposal/not-replayed.js';
import { optionalGroups, parseScript, ScriptShapeError } from '../src/steps/parse.js';
import type { PortalPolicy, Script, Step } from '../src/types.js';

const HOST = 'portal.example.com';
const START = `https://${HOST}/start`;
const open = (path = '/exports'): Step => ({ intent: 'Open', goto: `https://${HOST}${path}` });
const click = (name: string): Step => ({ intent: `Click ${name}`, click: { role: 'button', name } });
const wait = (text: string): Step => ({ intent: `Wait for ${text}`, waitFor: { target: { text } } });
const download = (name: string): Step => ({ intent: `Download ${name}`, download: { trigger: { text: name }, check: { name: `^${name}` } } });
const POST = { method: 'POST', host: HOST, path: '/export.asp' };

function issues(steps: Step[]): string[] {
  try {
    parseScript({ startUrl: START, steps });
    return [];
  } catch (err) {
    if (err instanceof ScriptShapeError) return err.issues;
    throw err;
  }
}

describe('optional groups in the steps (runIf)', () => {
  it('a contiguous group of top-level steps parses, and optionalGroups names it with its steps from 1', () => {
    const steps: Step[] = [open(), download('inventory'), { ...open(), runIf: 'exportSales' }, { ...download('sales'), runIf: 'exportSales' }];
    expect(issues(steps)).toEqual([]);
    expect(optionalGroups(parseScript({ startUrl: START, steps }).steps)).toEqual([{ name: 'exportSales', from: 3, to: 4 }]);
  });

  it('a group split by another step, a sign-in in a group, a name that is no variable and a group inside paginate are refused', () => {
    expect(issues([{ ...open(), runIf: 'a' }, download('x'), { ...download('y'), runIf: 'a' }])).toContain('the steps that run only when a is true must follow one another');
    const signIn: Step = { intent: 'Sign in', signIn: { username: { label: 'User' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } }, runIf: 'a' };
    expect(issues([open(), signIn])).toContain('steps[1].runIf: a sign-in is never in an optional group');
    expect(issues([open(), { ...download('x'), runIf: '1st' }])).toContain('steps[1].runIf must be a variable name: letters, digits and _, not starting with a digit');
    const paged: Step = { intent: 'Page', paginate: { next: { text: 'Next' }, until: 'absent', max: 3, each: [{ ...download('x'), runIf: 'a' }] } };
    expect(issues([open(), paged])).toContain('steps[1].paginate.each[0].runIf is only for top-level steps');
  });

  it('a group may not hold step 1: the start page opens before the steps run', () => {
    expect(issues([{ ...open(), runIf: 'g' }, { ...download('x'), runIf: 'g' }])).toContain('the optional group g may not hold step 1: the first step opens the start page and always runs');
  });

  it('applyChoices refuses steps that are not a step document, before any answer is applied', () => {
    for (const bad of [null, 'x', { steps: 'x' }, { steps: [null] }, { steps: [[1]] }]) {
      expect(applyChoices(bad as never, [{ name: 'g', from: 1, to: 1 }], [])).toEqual({ ok: false, reasons: [CHOICES_NOT_STEPS] });
    }
  });

  it('foundTogether lists at most 50 in step order and counts the rest', () => {
    const many = Array.from({ length: 60 }, (_, k) => ({ step: 60 - k, method: 'POST', host: HOST, path: `/p${k}` }));
    const r = foundTogether(many, many.slice(0, 5), 3, 7);
    expect(r.found).toHaveLength(50);
    expect(r.found[0].step).toBe(1);
    // The distinct total is at least the first run's 60 + 3: 13 left out.
    expect(r.more).toBe(13);
  });

  it('allowableFound: a write method, an exact unmasked address, not a sign-in or paginate step', () => {
    const steps: Step[] = [open(), { intent: 'Sign in', signIn: { username: { label: 'User' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } }, click('Export')];
    const f = (over: object) => ({ step: 3, method: 'POST', host: HOST, path: '/export', ...over });
    expect(allowableFound(steps, f({}))).toBe(true);
    for (const bad of [{ method: 'GET' }, { step: 2 }, { step: 9 }, { path: '/a/[secret]' }, { path: '/sap(…)/x' }, { host: '[secret]' }]) expect(allowableFound(steps, f(bad)), JSON.stringify(bad)).toBe(false);
  });

  it('a group may not use the variable a secret fill types', () => {
    const fill: Step = { intent: 'Type the export password', fill: { field: { label: 'Export password' }, value: '{{var.pw}}', secret: true } };
    expect(issues([open(), fill, { ...download('x'), runIf: 'pw' }])).toContain('an optional group may not use pw: a secret fill types it or a password change sets it');
  });

  it('R4: a group that holds a check may not be skipped when a write comes after it', () => {
    const guarded = 'steps 2 to 3 include a check that guards the write at step 4: it cannot be skipped';
    const submit: Step = { intent: 'Send', submit: { path: '/export.asp', button: { role: 'button', name: 'Export' } } };
    // A waitFor, a detect and an expect each count as a check; a submit, a download through a form and an allowed request each as a write.
    expect(issues([open(), { ...open(), runIf: 'g' }, { ...wait('Ready'), runIf: 'g' }, submit])).toContain(guarded);
    const detect: Step = { intent: 'Check', detect: { name: 'd', checks: { ok: { text: 'Ready' } }, require: 'ok' }, runIf: 'g' };
    const via: Step = { intent: 'Export', download: { trigger: { text: 'Export' }, via: { path: '/export.asp' } } };
    expect(issues([open(), { ...open(), runIf: 'g' }, detect, via])).toContain(guarded);
    const expected: Step = { ...click('Go'), expect: { heading: 'Ready' }, runIf: 'g' };
    expect(issues([open(), { ...open(), runIf: 'g' }, expected, { ...click('Export'), allow: [POST] }])).toContain(guarded);
    expect(issues([open(), { ...wait('Ready'), runIf: 'g' }, open(), submit])).toContain('step 2 includes a check that guards the write at step 4: it cannot be skipped');
    // A write before the group, or a group without a check, is fine.
    expect(issues([open(), submit, { ...open(), runIf: 'g' }, { ...wait('Ready'), runIf: 'g' }])).toEqual([]);
    expect(issues([open(), { ...open(), runIf: 'g' }, { ...download('x'), runIf: 'g' }, submit])).toEqual([]);
  });
});

describe('allowed requests in the steps (allow)', () => {
  it('an exact method, host and path on a top-level step parses', () => {
    expect(issues([open(), { ...click('Export'), allow: [POST, { method: 'DELETE', host: `${HOST}:8443`, path: '/sap(abc)/x;v=1' }] }])).toEqual([]);
  });

  it('a GET, a wildcard, a query, a masked part, more than 5, a sign-in, a paginate and a nested step are refused', () => {
    const one = (entry: object) => issues([open(), { ...click('Export'), allow: [entry] } as Step]);
    expect(one({ ...POST, method: 'GET' })).toContain('steps[1].allow[0].method must be one of POST, PUT, PATCH, DELETE');
    expect(one({ ...POST, path: '/orders/*' })).toContain('steps[1].allow[0].path must be an exact path from "/", without a query, a wildcard or a masked value');
    expect(one({ ...POST, path: '/x?y=1' }).length).toBe(1);
    expect(one({ ...POST, path: '/a/[secret]' }).length).toBe(1);
    expect(one({ ...POST, path: '/sap(…)/x' }).length).toBe(1);
    expect(one({ ...POST, host: 'https://portal.example.com' })).toContain('steps[1].allow[0].host must be an exact host, such as portal.example.com');
    expect(one({ ...POST, body: 'x' })).toContain('steps[1].allow[0] has unknown key "body"');
    expect(issues([open(), { ...click('Export'), allow: Array.from({ length: 6 }, () => POST) }])).toContain('steps[1].allow must be an array of 1 to 5 requests');
    const signIn: Step = { intent: 'Sign in', signIn: { username: { label: 'User' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } }, allow: [POST] };
    expect(issues([open(), signIn])).toContain("steps[1].allow: a sign-in sends only to the Site Login's Pages Where the Password May Be Typed");
    const paged: Step = { intent: 'Page', paginate: { next: { text: 'Next' }, until: 'absent', max: 3, each: [{ ...click('x'), allow: [POST] }] }, allow: [POST] };
    expect(issues([open(), paged])).toEqual(expect.arrayContaining(['steps[1].allow is not for paginate steps', 'steps[1].paginate.each[0].allow is only for top-level steps']));
  });
});

describe('the approver\'s answers', () => {
  it('Optional Groups: first-last variable per line, a single step, separators, and anything else refused', () => {
    expect(parseOptionalGroups('9-14 exportSales\n16 to 18 exportRecall; 20 one')).toEqual([
      { name: 'exportSales', from: 9, to: 14 }, { name: 'exportRecall', from: 16, to: 18 }, { name: 'one', from: 20, to: 20 },
    ]);
    expect(parseOptionalGroups('  ')).toEqual([]);
    expect(parseOptionalGroups('9-14')).toEqual({ error: GROUPS_INVALID });
    expect(parseOptionalGroups('9-14 export sales')).toEqual({ error: GROUPS_INVALID });
  });

  it('Allowed Requests: a typed line and a ticked label read the same, duplicates once, and anything else refused', () => {
    expect(parseAllowedRequests(`7 POST ${HOST}/export.asp\nStep 7 sends POST ${HOST}/export.asp\nstep 9: put ${HOST}/a`)).toEqual([
      { step: 7, ...POST }, { step: 9, method: 'PUT', host: HOST, path: '/a' },
    ]);
    expect(parseAllowedRequests('')).toEqual([]);
    for (const bad of [`7 GET ${HOST}/x`, `7 POST ${HOST}/x/*`, `POST ${HOST}/x`, `7 POST ${HOST}/x?y=1`, '7 POST /x']) {
      expect(parseAllowedRequests(bad), bad).toEqual({ error: ALLOWED_INVALID });
    }
  });

  it('applyChoices adds runIf and allow to a copy, and refuses steps out of range, overlaps and a name used twice', () => {
    const doc: Script = { startUrl: START, steps: [open(), click('Export'), open('/sales'), download('sales')] };
    const r = applyChoices(doc, [{ name: 'exportSales', from: 3, to: 4 }], [{ step: 2, ...POST }]);
    if (!r.ok) throw new Error(r.reasons.join('; '));
    expect(r.doc.steps[1].allow).toEqual([POST]);
    expect(r.doc.steps.map((s) => s.runIf)).toEqual([undefined, undefined, 'exportSales', 'exportSales']);
    expect(doc.steps[1].allow).toBeUndefined();
    expect(hasChoices(r.doc)).toBe(true);
    expect(hasChoices(doc)).toBe(false);
    const bad = applyChoices(doc, [{ name: 'a', from: 2, to: 5 }, { name: 'b', from: 3, to: 2 }, { name: 'c', from: 1, to: 2 }, { name: 'd', from: 2, to: 3 }, { name: 'c', from: 4, to: 4 }], [{ step: 9, ...POST }]);
    expect(bad).toEqual({
      ok: false, reasons: [
        'the optional group a names a step the steps do not have (they have 4)', 'the optional group b starts after it ends (3-2)',
        'step 2 is in two optional groups (c and d)', 'c names more than one optional group: put its steps in one group',
        `the allowed request POST ${HOST}/export.asp names step 9, which the steps do not have (they have 4)`,
      ],
    });
  });
});

describe('the policy allowed requests make', () => {
  const steps: Step[] = [open(), { ...click('Export'), allow: [POST] }, { intent: 'Send', submit: { path: '/listed', button: { text: 'Send' } } }];
  const script = parseScript({ startUrl: START, steps });
  const siteLogin: PortalPolicy = {
    startUrl: START, navHosts: [HOST], subresourceHosts: [], login: [], allowedSubmits: [{ host: HOST, path: '/listed', method: 'POST' }],
  };
  const labels = (p: PortalPolicy) => p.allowedSubmits.map((a) => `${a.method} ${a.host}${a.path}`).sort();

  it('with a Site Login and Approvers May Allow Requests on (signedRequestsNeedForms unset): a signed step\'s request passes on its sites without Forms It May Submit', () => {
    expect(labels(effectivePolicy(siteLogin, script, { signed: true, hasSecrets: true }))).toEqual([`POST ${HOST}/export.asp`, `POST ${HOST}/listed`]);
    // Unsigned, or on a host the Site Login does not open, it does not.
    expect(labels(effectivePolicy(siteLogin, script, { signed: false, hasSecrets: true }))).toEqual([`POST ${HOST}/listed`]);
    expect(labels(effectivePolicy({ ...siteLogin, navHosts: ['other.example.com'] }, script, { signed: true, hasSecrets: true }))).toEqual([`POST ${HOST}/listed`]);
  });

  it('with Approvers May Allow Requests off, the request must be in Forms It May Submit too, and the load check says so', () => {
    const strict = { ...siteLogin, signedRequestsNeedForms: true };
    const p = effectivePolicy(strict, script, { signed: true, hasSecrets: true });
    expect(labels(p)).toEqual([`POST ${HOST}/listed`]);
    expect(validateScript(script, { policy: p, mode: 'load' }).violations).toEqual([
      `step "Click Export": the allowed request POST ${HOST}/export.asp is not one this run may send: its host must be a site the run may open, and the Site Login's Forms It May Submit must list it (its Approvers May Allow Requests is off)`,
    ]);
    const listed = { ...strict, allowedSubmits: [...strict.allowedSubmits, { host: HOST, path: '/export.asp', method: 'POST' }] };
    expect(labels(effectivePolicy(listed, script, { signed: true, hasSecrets: true }))).toEqual([`POST ${HOST}/export.asp`, `POST ${HOST}/listed`]);
  });

  it('without a Site Login the request passes on a navigation host, and a no-write session never gets one', () => {
    const own: PortalPolicy = { ...siteLogin, allowedSubmits: [], submitsFromSteps: true };
    expect(labels(effectivePolicy(own, script, { signed: true, hasSecrets: false }))).toEqual([`POST ${HOST}/export.asp`, `POST ${HOST}/listed`]);
    expect(effectivePolicy(noWritePolicy(siteLogin), script, { signed: true, hasSecrets: true }).allowedSubmits).toEqual([]);
  });

  it('unsigned steps with an allowed request need Allow Unsigned Writes, and AI repair is refused on steps with choices', () => {
    const raw = { startUrl: START, steps };
    expect(checkTrust(raw, { required: false }, { policy: siteLogin, firstRun: false })).toMatchObject({ ok: false, message: UNSIGNED_WRITES });
    expect(checkTrust({ startUrl: START, steps: [open(), { ...download('x'), runIf: 'g' }] }, { required: false }, { policy: siteLogin, firstRun: false })).toEqual({ ok: true, signed: false });
    expect(repairPrecondition({ startUrl: START, steps: [open(), { ...download('x'), runIf: 'g', check: { name: 'x' } }] }, undefined, {})).toBe(REPAIR_REFUSED_CHOICES);
  });
});

describe('an import removes the approver\'s choices', () => {
  it('a step document with runIf and allow imports without them, with a note', () => {
    const doc = { startUrl: START, steps: [open(), { ...click('Export'), allow: [POST] }, { ...open('/sales'), runIf: 'g' }, { ...download('sales'), runIf: 'g' }] };
    const r = importSource('steps', JSON.stringify(doc), { name: 'two-exports', hasSiteLogin: false });
    expect(r.drafts).toHaveLength(1);
    expect(hasChoices(r.drafts[0].script)).toBe(false);
    expect(r.report.items).toContainEqual({
      at: '', kind: 'converted', what: 'Optional groups and allowed requests',
      reason: 'optional groups (runIf) and allowed requests (allow) are chosen on the review page, so the import removed them from the steps',
    });
  });
});
