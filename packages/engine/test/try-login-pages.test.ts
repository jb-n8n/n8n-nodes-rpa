// The agent entry's try (import/try.ts) on the sandbox's identity-first sign-in (the email page, then a password page,
// then a code): with a Site Login that lists no sign-in pages, the run allows its Login Page URL's page alone, and the
// pages a try says it needs name that page too, since a list the person types replaces it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { tryDraft, type TryOutcome, type TryResult } from '../src/import/try.js';
import type { Script } from '../src/types.js';
import { LOCAL } from './helpers.js';

const result = (o: TryOutcome): TryResult => {
  if (!o.ok) throw new Error(o.message);
  return o.result;
};

describe('try mode: the pages a Site Login with none listed needs', () => {
  let idp: Awaited<ReturnType<typeof startPortal>>;
  beforeAll(async () => { idp = await startPortal({ sap: 'realistic', sapLogin: 'sso2' }); });
  afterAll(async () => { await idp.close(); });
  const IDP_SECRETS = { username: 'rpa-bot@rpa.example', password: 'idp-demo-password', totpSecret: 'JBSWY3DPEHPK3PXP' };
  const signIn = (): Script => ({
    startUrl: `${idp.url}/idp/login`,
    steps: [{
      intent: 'Sign in at the identity provider',
      signIn: {
        username: { label: 'Email' }, next: { role: 'button', name: 'Next' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' },
        totp: { field: { label: 'Code' }, submit: { role: 'button', name: 'Verify' } },
      },
    }],
  });
  // What config.ts makes of a Site Login whose Pages Where the Password May Be Typed is empty: its Login Page URL's page alone.
  const policy = (login: { host: string; path: string }[]) => ({
    startUrl: `${idp.url}/idp/login`, navHosts: [idp.host], subresourceHosts: [], login, allowedSubmits: [], allowPrivateNetwork: true, privateHosts: [idp.host],
  });
  const LOGIN_PAGE = () => [{ host: idp.host, path: '/idp/login' }];
  const asEntries = (pages: string[]) => pages.map((page) => ({ host: idp.host, path: page.slice(idp.host.length) }));
  const go = (login: { host: string; path: string }[], defaultLoginPage: boolean) =>
    tryDraft({ draft: signIn(), policy: policy(login), secrets: IDP_SECRETS, endpoint: LOCAL, defaultStepTimeoutMs: 5000, siteLogin: true, ...(defaultLoginPage ? { defaultLoginPage } : {}) });

  it('names the Login Page URL with the pages it needs, so listing exactly those lines never stops the next try where the last one passed', async () => {
    const first = result(await go(LOGIN_PAGE(), true));
    expect(first.stopped).toBeDefined();
    expect(first.siteLoginNeeds?.pages?.[0]).toBe(`${idp.host}/idp/login`);
    expect(first.siteLoginNeeds?.pages).toContain(`${idp.host}/idp/password`);
    // The person lists those lines (the list now replaces the default) and adds what each next try names.
    let listed = asEntries(first.siteLoginNeeds!.pages!);
    let last: TryResult | undefined;
    for (let k = 0; k < 4; k++) {
      idp.reset();
      last = result(await go(listed, false));
      const pages = last.siteLoginNeeds?.pages ?? [];
      expect(pages, `try ${k + 2}`).not.toContain(`${idp.host}/idp/login`);
      expect(pages, `try ${k + 2}`).not.toContain(`${idp.host}/idp/password`);
      if (!pages.length) break;
      listed = [...listed, ...asEntries(pages)];
    }
    expect(last?.stopped).toBeUndefined();
  }, 120_000);

  it('a list the person wrote stays theirs: only the pages it lacks', async () => {
    const own = result(await go(LOGIN_PAGE(), false));
    expect(own.siteLoginNeeds?.pages).not.toContain(`${idp.host}/idp/login`);
    expect(own.siteLoginNeeds?.pages).toContain(`${idp.host}/idp/password`);
  }, 60_000);
});
