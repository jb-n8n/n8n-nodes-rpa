// The RPA Browser a run is given (--browser-url, with the token in RPA_BROWSER_TOKEN) when the project has one already:
// its address and token are replaced only when the person says so at a terminal, and only after the new ones passed the
// node's own test, as offerLine does for a Connection Line (runner.mts). The token is never printed.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserCredentialData, clean, type Client } from './n8n-api.mjs';
import { ask, detail, interactive, say, warn } from './io.mjs';
import { BROWSER, type Inputs } from './options.mjs';
import { type Ref, replaceData } from './ownership.mjs';
import { oneLine, type RunnerTest } from './runner.mjs';


/** The name of the short-lived credential new browser values are tested in (the API key way). */
const TRIAL = 'RPA Browser (testing a new address)';
/** A credential this run made only to test new values: removed in every case, also when the run is stopped. */
let trial: { client: Client; id: string } | undefined;

/**
 * The installed RPA node's own test of an RPA Browser (credential-tests browserTestResult with the engine), loaded from
 * n8n's folder: the code n8n runs when it tests the credential, on the same machine and network path. Its messages never
 * repeat the token. Throws when that node has no such test.
 */
async function nodeBrowserTest(folder: string, data: Record<string, unknown>): Promise<{ status: string; message: string }> {
  const dir = join(folder, 'nodes', 'node_modules', 'n8n-nodes-rpa', 'dist', 'nodes', 'Playwright');
  const load = async (file: string) => {
    const m: any = await import(/* @vite-ignore */ pathToFileURL(join(dir, file)).href);
    return { ...(m.default && typeof m.default === 'object' ? m.default : {}), ...m };
  };
  const tests = await load('credential-tests.js');
  const { loadEngine } = await load('engine.js');
  if (typeof tests.browserTestResult !== 'function' || typeof loadEngine !== 'function') throw new Error('the RPA node installed in n8n has no test of a browser');
  return tests.browserTestResult(data, await loadEngine());
}

/**
 * Tests browser values before they replace a credential's: on n8n's command line way the node's own test runs here; on
 * the API key way n8n tests them in a credential of their own that is removed right after. The credential is not touched.
 */
async function tryBrowser(inputs: Inputs, data: Record<string, unknown>, projectId: string | undefined): Promise<RunnerTest> {
  const { client } = inputs;
  if (inputs.cli) {
    detail("testing  the new browser address and token: this computer connects with the RPA node's own test");
    try {
      const r = await nodeBrowserTest(inputs.cli.folder, data);
      const message = oneLine(r?.message, 600) || (r?.status === 'OK' ? 'OK' : 'the test gave no reason');
      return { result: r?.status === 'OK' ? 'connected' : 'failed', message };
    } catch (err) {
      return { result: 'untested', message: `the RPA node's own test could not run here (${oneLine(clean((err as Error)?.message), 200)})` };
    }
  }
  const made = await client.api('POST', '/credentials', { name: TRIAL, type: BROWSER.type, data, ...(projectId ? { projectId } : {}) });
  if ((made.status !== 200 && made.status !== 201) || !made.json?.id) return { result: 'untested', message: `n8n did not make a credential to test them in: ${client.reason(made)}` };
  trial = { client, id: String(made.json.id) };
  try {
    detail('testing  the new browser address and token: n8n connects to the browser');
    const r = await client.api('POST', `/credentials/${encodeURIComponent(String(made.json.id))}/test`, undefined, { timeoutMs: 90_000 }).catch(() => undefined);
    const status = r?.status === 200 ? r.json?.status : undefined;
    const message = oneLine(r?.json?.message, 600);
    if (status === 'OK') return { result: 'connected', message: message || 'OK' };
    if (status === 'Error') return { result: 'failed', message: message || 'n8n gave no reason' };
    const scope = r?.status === 403 ? ' For this command to test it, the API key needs the scope credential:read.' : '';
    return { result: 'untested', message: `${r ? client.reason(r) : 'no answer from n8n'}${scope}` };
  } finally {
    await removeBrowserTrial();
  }
}

/** Deletes the credential tryBrowser made. When n8n does not let it, its token is overwritten, and the run says to delete it. */
export async function removeBrowserTrial() {
  if (!trial) return;
  const { client, id } = trial;
  trial = undefined;
  const removed = await client.api('DELETE', `/credentials/${encodeURIComponent(id)}`).catch(() => undefined);
  if (removed && (removed.status === 200 || removed.status === 204)) return;
  const blank = await client.api('PATCH', `/credentials/${encodeURIComponent(id)}`, { name: TRIAL, type: BROWSER.type, data: browserCredentialData('ws://removed.invalid:1/', 'removed') }).catch(() => undefined);
  warn(`The credential "${TRIAL}" (id ${clean(id)}) that tested the new browser address is still in n8n${blank?.status === 200 ? ', without the token' : ', with the new token in it'}: delete it there${removed ? ` (n8n did not let this run delete it: ${client.reason(removed)})` : ''}.`);
}

/**
 * --browser-url, and the project's RPA Browser was not made by this run: it is kept as it is, said in the normal output,
 * unless the person says yes at a terminal to a question that names the new address (never the token). The new values are
 * tested first and replace the old ones only when the test passes; where they cannot be tested, the person is asked
 * again, told that the old ones will be gone, default no.
 */
export async function offerBrowser(inputs: Inputs, ref: Ref, browser: { href: string; token: string }, projectId: string | undefined): Promise<void> {
  const what = `the RPA Browser "${clean(ref.name, ref.id)}" (id ${clean(ref.id)})`;
  const kept = `${what[0].toUpperCase()}${what.slice(1)} was kept as it is: its address and token were not changed.`;
  const yes = (answer: string) => /^y(es)?$/i.test(answer);
  if (!interactive()) {
    say(`${kept} To use ${browser.href} and the token in RPA_BROWSER_TOKEN, run this again at a terminal and answer y, or change them in that credential in n8n.`);
    return;
  }
  say(`Your project has ${what}.`);
  if (!yes(await ask(`Replace its address and token with ${browser.href} and the token in RPA_BROWSER_TOKEN? (y/N) `))) {
    say(kept);
    return;
  }
  const data = browserCredentialData(browser.href, browser.token);
  const tried = await tryBrowser(inputs, data, projectId);
  const replace = async (how: string) => {
    await replaceData(inputs.client, ref, BROWSER.type, data);
    say(`Replaced the address and token of ${what}: it now points at ${browser.href}, ${how}.`);
  };
  if (tried.result === 'connected') return replace(`after they passed the test (${tried.message})`);
  if (tried.result === 'failed') {
    say(`Not replaced: the new address and token did not pass the test: ${tried.message}`);
    say(`  ${kept} Check the address and the token, then run this again.`);
    return;
  }
  say(`The new address and token could not be tested first (${tried.message}).`);
  if (!yes(await ask('Replace them untested? The old address and token will be gone. (y/N) '))) {
    say(kept);
    return;
  }
  return replace('untested');
}
