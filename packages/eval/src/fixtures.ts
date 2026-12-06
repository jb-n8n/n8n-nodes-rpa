import { generateKeyPairSync } from 'node:crypto';
import { parseStepPrivateKey, type BrowserEndpoint, type KeyPairSigner, type OutputSpec, type PortalPolicy, type PortalSecrets, type Script, type Step, type TrustInput } from 'n8n-rpa-engine';

// Same baseline as the engine test helpers: the script the sandbox's baseline release was written for.
export const APPROVER = 'eval@example.com';
// The approval key pair, made at run time: no file holds a key block.
const PAIR = generateKeyPairSync('ed25519');
const PRIVATE_KEY = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
/** The private key's base64 body, which no output may hold. */
export const SIGNING_KEY_BODY = PRIVATE_KEY.split('\n').filter((l) => l.trim() && !l.startsWith('-----')).join('');
/** The n8n instance the eval's approvals are for. */
const INSTANCE = 'eval-instance';
/** Sign Steps' signer: the eval's key pair, approvals for INSTANCE that last 30 days and allow AI repair, never pictures. */
export const SIGNER: KeyPairSigner = {
  kid: 'eval', key: parseStepPrivateKey(PRIVATE_KEY, 'Private Key'), instance: INSTANCE, days: 30, ai: { repair: true, pictures: false },
};
/** What Run Steps checks an approval with: RPA Step Verification's public key for this instance. */
export const VERIFY: NonNullable<TrustInput['verify']> = {
  keys: [PAIR.publicKey.export({ format: 'pem', type: 'spki' }) as string], trusted: 'any-candidate', instance: INSTANCE,
};
export const SECRETS: PortalSecrets = { username: 'summit-ops', password: 'demo-password', totpSecret: 'JBSWY3DPEHPK3PXP' };
export const LOCAL: BrowserEndpoint = { mode: 'local', headless: true };
/** The data-feed template's Stated Total Pattern (the acceptance suite checks they agree). */
export const TOTAL_PATTERN = 'Showing \\d+-\\d+ of (\\d+)';
export const OUTPUT: OutputSpec = { idPattern: 'N26-\\d{4}', totalPattern: TOTAL_PATTERN };
/** The data-feed template's Run steps → Goal (the acceptance suite checks they agree). */
export const GOAL = 'Read every current notice and hold bulletin for this location (IDs look like N26-0417). The section may be renamed or moved in the menu; skip archived bulletins.';

export function policyFor(portal: { url: string; host: string }): PortalPolicy {
  return {
    startUrl: `${portal.url}/acme/login`,
    navHosts: [portal.host],
    subresourceHosts: [],
    login: [{ host: portal.host, path: '/acme/login' }, { host: portal.host, path: '/acme/mfa' }],
    allowedSubmits: [{ host: portal.host, path: '/acme/reports/export', method: 'POST' }],
    allowPrivateNetwork: true,
    // As the node reads a Site Login saved without Approvers May Allow Requests: the strict rule.
    signedRequestsNeedForms: true,
  };
}

const SIGN_IN_STEPS: Step[] = [
  {
    intent: 'Sign in',
    signIn: {
      username: { label: 'Partner user ID' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' },
      totp: { field: { label: 'Authentication code' }, submit: { role: 'button', name: 'Verify' } },
    },
  },
  { intent: 'Skip the survey', when: { visible: { css: '#survey-later' } }, click: { css: '#survey-later' } },
  {
    intent: 'Check sign-in worked',
    detect: { name: 'afterLogin', checks: { logged_in: { css: 'body[data-page=home]' }, mfa_sms: { css: '#sms-code' }, login_failed: { css: '#login-error' } }, require: 'logged_in' },
  },
];

/**
 * The baseline as the agent's own first run builds it: compile anchors the sign-in detect on the first element clicked
 * after sign-in (here the Service nav link), not on a page attribute no release changes. The eval's default since
 * 2026-10-13: a release that hides the nav now breaks the detect, as it does for customers.
 */
export function bootstrapBaseline(url: string, version = 1): Script & { name: string; version: number } {
  const s = structuredClone(baselineScript(url, version));
  for (const step of s.steps) {
    if ('detect' in step) {
      step.detect.checks = {
        ...step.detect.checks,
        logged_in: { role: 'link', name: 'Service', exact: true, within: { role: 'navigation' }, fallbacks: [{ role: 'link', name: 'Service', exact: true }, { css: '#nav-service' }] },
      };
    }
  }
  return s;
}

/** A versioned, named script (both stay required here: the eval signs it). */
export function baselineScript(url: string, version = 1): Script & { name: string; version: number } {
  return {
    name: 'demo-sandbox',
    version,
    startUrl: `${url}/acme/login`,
    interrupts: [
      { target: { css: '#cookie-overlay' }, click: { role: 'button', name: 'Accept all' } },
      { target: { css: '#whats-new' }, click: { css: '#whats-new-dismiss' } },
    ],
    steps: [
      ...SIGN_IN_STEPS,
      { intent: 'Open Service', click: { role: 'link', name: 'Service', exact: true, within: { role: 'navigation' }, fallbacks: [{ css: '#nav-service' }] } },
      { intent: 'Open Notices & Holds', click: { role: 'link', name: 'Notices & Holds' }, expect: { heading: 'Notices & Holds' }, checkpoint: true },
      {
        intent: 'Read every page of notices',
        paginate: {
          next: { text: 'Next page' }, until: 'absent', max: 10,
          each: [{ intent: 'Read notices on this page', extract: { scope: { css: 'main' }, idPattern: 'N26-\\d{4}', textMode: 'textContent' } }],
        },
      },
    ],
  };
}
