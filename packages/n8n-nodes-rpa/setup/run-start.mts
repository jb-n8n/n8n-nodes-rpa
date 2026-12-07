// The setup run's first phase: what the options say this run makes (the form's name and address), the addresses said,
// and the check of n8n (setup.mts checkN8n, or checkCli through n8n's command line) for the credential types it writes.
import { detail, warn } from './io.mjs';
import { BROWSER, CONTROL, type Inputs, QUEUE, RUNNER, SAMPLE_SITE, SIGNING, VERIFY, WORKFLOW_NAME } from './options.mjs';
import { shared } from './ownership.mjs';
import { FORM_PATH, siteFormName, siteSlug } from './template.mjs';

/** setup.mts checkN8n or checkCli: n8n answers, and knows the credential types (with these fields) this run writes. */
type Check = (inputs: Inputs, types: { type: string; fields: string[] }[]) => Promise<void>;

/** The start: the form's name and address the options ask for, what n8n is said to be at, and n8n checked. */
export async function startRun(inputs: Inputs, check: Check) {
  const { options, origin } = inputs;
  const basic = options.formLogin === 'basic';
  shared.basic = basic;
  // --new-workflow --site-login: a form of the Site Login's own, beside the first one, which this run never touches. It
  // has its own name, title and address, and signs with the same RPA Step Signing credential (never a new key).
  const siteForm = options.newWorkflow && options.siteLogin !== undefined;
  const baseName = siteForm ? siteFormName(options.siteLogin as string) : WORKFLOW_NAME;
  const slug = siteForm ? siteSlug(options.siteLogin as string) : '';
  const wantPath = !siteForm ? FORM_PATH : slug ? `${FORM_PATH}-${slug}` : undefined;
  if (inputs.plaintext) {
    warn('WARNING: --allow-http: the API key crosses the network unencrypted.');
  }
  // One address for n8n, or two said once with what each is for: the one this command talks to (inside n8n's container,
  // n8n's own port) and the one to open in the browser (n8n's own address, formBase), which the form's address uses.
  const browserBase = inputs.formBase && inputs.formBase !== `${origin}/` ? inputs.formBase : undefined;
  if (inputs.cli) {
    if (browserBase) detail(`  This command checks the form at ${origin}; in your browser, n8n is at ${browserBase}.`);
  } else {
    detail(browserBase ? `Setting up n8n for RPA. This command talks to n8n at ${origin}; in your browser, n8n is at ${browserBase}.` : `Setting up ${origin} for RPA`);
  }
  await check(inputs, [
    { type: SIGNING.type, fields: ['keyId', 'privateKey'] },
    { type: VERIFY.type, fields: ['keys'] },
    ...(inputs.line ? [{ type: RUNNER.type, fields: ['connectionLine'] }] : []),
    ...(options.sampleSite ? [{ type: SAMPLE_SITE.type, fields: Object.keys(SAMPLE_SITE.data) }] : []),
    ...(inputs.browser ? [{ type: BROWSER.type, fields: ['mode', 'wsUrl', 'token', 'privateNetwork', ...(inputs.browser.fingerprint ? ['fingerprint'] : [])] }] : []),
    ...(inputs.control ? [{ type: CONTROL.type, fields: ['url', 'clientKey', 'ca'] }] : []),
    ...(inputs.queue ? [{ type: QUEUE.type, fields: ['url', 'clientKey', 'ca'] }] : []),
  ]);
  return { basic, siteForm, baseName, wantPath };
}

export type Start = Awaited<ReturnType<typeof startRun>>;
