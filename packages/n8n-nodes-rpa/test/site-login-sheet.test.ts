// `npx n8n-nodes-rpa site-login sheet [--from try-result.json]`: every RPA Site Login field by the name n8n shows, with
// what to fill in; from a try's answer, the lines it found the Site Login needs. It never prints a secret: only
// siteLoginNeeds is read from the file, and each line must fit its field's format.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PlaywrightSiteLoginApi } from '../credentials/PlaywrightSiteLoginApi.credentials.js';
import { SITE_LOGIN_SHEET_USAGE } from '../setup/options.mjs';
import { DECLARED_NOTE, sheet, siteLoginSheet, type SheetField } from '../setup/site-login-sheet.mjs';

const dir = mkdtempSync(join(tmpdir(), 'rpa-site-login-sheet-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content: unknown) => {
  const path = join(dir, `try-${n++}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const fieldsOf = (r: ReturnType<typeof siteLoginSheet>) => (r.env as { data: { fields: SheetField[] } }).data.fields;
const field = (fields: SheetField[], key: string) => fields.find((f) => f.key === key)!;

// What a try may hold beside its needs: page text, masked values, notes. None of it may reach the sheet.
const SECRETS = ['hunter2-Pa55word', 'JBSWY3DPEHPK3PXP', '481516', 'ops-user@summit.example'];
const NEEDS = {
  pages: ['login.example.com/u/login', 'idp.example.com/oauth/authorize'],
  sites: ['idp.example.com', 'files.example.com:8443'],
  forms: ['POST erp.example.com/export', 'PUT erp.example.com/items/7'],
};
const TRY = {
  ran: 3, upTo: 3, total: 5,
  trace: [{ step: 1, intent: 'Sign in', status: 'failed', note: `signIn refused: ${SECRETS[0]} ${SECRETS[3]}` }],
  notTried: [{ step: 4, why: 'it submits a form (submit)' }],
  foundRequests: [{ step: 2, method: 'POST', host: 'login.example.com', path: '/u/login', body: SECRETS[0] }],
  files: [],
  mismatch: { step: 3, candidates: [{ role: 'textbox', name: SECRETS[1], label: SECRETS[2] }] },
  siteLoginNeeds: NEEDS,
  password: SECRETS[0],
  totpSecret: SECRETS[1],
};

describe('npx n8n-nodes-rpa site-login sheet', () => {
  it('without a try: every field of the RPA Site Login, in n8n\'s order and names, the secrets with no value', () => {
    const r = siteLoginSheet(['--json']);
    expect(r.env).toMatchObject({ ok: true, command: 'site-login sheet' });
    const fields = fieldsOf(r);
    const credential = new PlaywrightSiteLoginApi().properties.filter((p) => p.type !== 'notice');
    expect(fields.map((f) => [f.key, f.field])).toEqual(credential.map((p) => [p.name, p.displayName]));
    expect(fields.filter((f) => f.secret).map((f) => f.key)).toEqual(['password', 'totpSecret']);
    expect(fields.filter((f) => f.typedByPerson).map((f) => f.key)).toEqual(['username', 'password', 'totpSecret']);
    for (const f of fields) {
      expect(f.how.length, f.key).toBeGreaterThan(20);
      if (f.secret) expect(f.typedByPerson, f.key).toBe(true);
      if (f.typedByPerson) expect(f, f.key).not.toHaveProperty('value');
      expect(f).not.toHaveProperty('add');
    }
    expect(field(fields, 'approversMayAllowRequests').value).toBe(false);
    expect(field(fields, 'requireInstancePolicy').value).toBe(false);
    expect(r.text).toMatch(/^Password \(secret: the person types it, never shares it\)$/m);
    expect(r.text).toMatch(/^Username \(typed by the person\)$/m);
    expect(sheet()).toEqual(fields);
  });

  it('from a try: adds its pages, sites and forms to their fields, and prints no secret the file holds', () => {
    for (const shape of [{ envelope: { ok: true, command: 'try', data: TRY } }, { ok: true, command: 'try', data: TRY }, TRY, [{ json: { envelope: { ok: true, command: 'try', data: TRY } } }]]) {
      const path = file(shape);
      const json = siteLoginSheet(['--from', path, '--json']);
      const text = siteLoginSheet(['--from', path]);
      const fields = fieldsOf(json);
      expect(field(fields, 'login').add).toEqual(NEEDS.pages);
      expect(field(fields, 'navHosts').add).toEqual(NEEDS.sites);
      expect(field(fields, 'allowedSubmits').add).toEqual(NEEDS.forms);
      expect(fields.filter((f) => f.add).map((f) => f.key)).toEqual(['navHosts', 'login', 'allowedSubmits']);
      expect((json.env as { data: { fromTry: unknown } }).data.fromTry).toEqual({ found: true, skipped: 0 });
      expect(text.text).toMatch(/^Pages Where the Password May Be Typed: add these lines\n {4}login\.example\.com\/u\/login\n {4}idp\.example\.com\/oauth\/authorize$/m);
      for (const s of SECRETS) {
        expect(JSON.stringify(json), s).not.toContain(s);
        expect(text.text, s).not.toContain(s);
      }
      expect(JSON.stringify(json)).not.toContain(path);
    }
  });

  it('lines only the steps declare are shown apart, with a line to check them before adding; seen lines are added as before', () => {
    const labelled = {
      siteLoginNeeds: {
        ...NEEDS,
        labels: {
          'login.example.com/u/login': 'seen', 'idp.example.com/oauth/authorize': 'seen',
          'idp.example.com': 'seen', 'files.example.com:8443': 'declared',
          'POST erp.example.com/export': 'declared', 'PUT erp.example.com/items/7': 'declared',
        },
      },
    };
    const path = file(labelled);
    const fields = fieldsOf(siteLoginSheet(['--from', path, '--json']));
    expect(field(fields, 'login')).toMatchObject({ add: NEEDS.pages });
    expect(field(fields, 'login')).not.toHaveProperty('declared');
    expect(field(fields, 'navHosts')).toMatchObject({ add: ['idp.example.com'], declared: ['files.example.com:8443'] });
    expect(field(fields, 'allowedSubmits')).toMatchObject({ declared: NEEDS.forms });
    expect(field(fields, 'allowedSubmits')).not.toHaveProperty('add');
    const { text } = siteLoginSheet(['--from', path]);
    const note = DECLARED_NOTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(text).toMatch(new RegExp(`^Sites the Browser May Open: add these lines\n {4}idp\\.example\\.com\n  ${note}\n {4}files\\.example\\.com:8443$`, 'm'));
    expect(text).toMatch(new RegExp(`^Forms It May Submit: check these lines before adding them\n  ${note}\n {4}POST erp\\.example\\.com/export\n {4}PUT erp\\.example\\.com/items/7$`, 'm'));
    // A try without labels (an older one): every line counts as seen.
    expect(field(fieldsOf(siteLoginSheet(['--from', file({ siteLoginNeeds: NEEDS }), '--json'])), 'allowedSubmits')).toEqual(expect.objectContaining({ add: NEEDS.forms }));
  });

  it('a line that does not fit its field\'s format is left out and counted: never printed', () => {
    const odd = { siteLoginNeeds: { pages: ['login.example.com/ok', `${SECRETS[0]} has spaces`, 7, '\u001b[31mx.example.com/red'], sites: ['https://not-a-host.example.com/'], forms: ['post lower.example.com/x'] } };
    const r = siteLoginSheet(['--from', file(odd), '--json']);
    const fields = fieldsOf(r);
    expect(field(fields, 'login').add).toEqual(['login.example.com/ok']);
    expect(field(fields, 'navHosts')).not.toHaveProperty('add');
    expect(field(fields, 'allowedSubmits')).not.toHaveProperty('add');
    expect(JSON.stringify(r)).not.toContain(SECRETS[0]);
    expect(JSON.stringify(r)).not.toContain('\u001b');
    expect((r.env as { data: { fromTry: { skipped: number } } }).data.fromTry.skipped).toBeGreaterThanOrEqual(4);
  });

  it('a try with nothing to add, a failed try, and files that are not a try result', () => {
    const none = siteLoginSheet(['--from', file({ ok: true, command: 'try', data: { ran: 2, upTo: 2, total: 2, trace: [], notTried: [], foundRequests: [], files: [] } }), '--json']);
    expect(none.env).toMatchObject({ ok: true, data: { fromTry: { found: false, skipped: 0 } } });
    expect(fieldsOf(none).some((f) => f.add)).toBe(false);
    const cases: [unknown, string][] = [
      [{ ok: false, command: 'try', error: { code: 'TRY_REFUSED', message: SECRETS[0], fix: 'x', decidedBy: 'agent' } }, 'TRY_FAILED'],
      [{ ok: true, command: 'steps check', data: { problems: [] } }, 'NOT_A_TRY_RESULT'],
      [{ hello: 'world' }, 'NOT_A_TRY_RESULT'],
      ['not json {', 'NOT_JSON'],
    ];
    for (const [content, code] of cases) {
      const r = siteLoginSheet(['--from', file(content), '--json']);
      expect(r.env).toMatchObject({ ok: false, command: 'site-login sheet', error: { code, decidedBy: 'agent' } });
      expect(JSON.stringify(r)).not.toContain(SECRETS[0]);
    }
    expect(siteLoginSheet(['--from', join(dir, 'missing.json')]).env).toMatchObject({ ok: false, error: { code: 'FILE_NOT_READ' } });
    expect(siteLoginSheet(['--from', dir]).env).toMatchObject({ ok: false, error: { code: 'FILE_NOT_READ' } });
    const big = siteLoginSheet(['--from', file(`{"siteLoginNeeds":{"pages":[]},"pad":"${'x'.repeat(1024 * 1024)}"}`)]);
    expect(big.env).toMatchObject({ ok: false, error: { code: 'FILE_TOO_LARGE', decidedBy: 'agent' } });
    expect((big.env as { error: { message: string } }).error.message).toMatch(/too large/);
  });

  it('usage: --help, an unknown option or an argument (never echoed)', () => {
    expect(siteLoginSheet(['--help']).text).toBe(SITE_LOGIN_SHEET_USAGE);
    for (const argv of [['--password', 'sk-typed-secret-0123'], ['sk-typed-secret-0123'], ['--from']]) {
      const r = siteLoginSheet(argv);
      expect(r.env).toMatchObject({ ok: false, error: { code: 'USAGE' } });
      expect(JSON.stringify(r)).not.toContain('sk-typed-secret-0123');
    }
  });
});
