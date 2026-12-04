// The step editor page (editor/, built by scripts/build-editor.mjs): what it lets run and fetch (one script and one
// style, by their hashes, and no request), that it checks steps exactly as `steps check` does (the engine's
// checkDocument, on the engine's own fixtures), and how it behaves in a browser: under n8n's sandbox it shows step text
// as text and makes no request, outside one it opens no steps. The template side is in template-import-form-editor.test.ts.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkDocument } from '../../engine/src/steps/check.js';
import { browser as browserDoc, FIXTURES, loc } from '../../engine/test/fixtures/steps-check.js';
import { buildEditorPage } from '../scripts/build-editor.mjs';

/** What n8n 2.45 to 2.50 put on every webhook answer (n8n-core getHtmlSandboxCSP): an origin of its own, scripts on. */
export const N8N_SANDBOX = 'sandbox allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-presentation allow-scripts allow-top-navigation-by-user-activation allow-top-navigation-to-custom-protocols';

const SAMPLES_DIR = new URL('../../../docs/samples/', import.meta.url);
const SAMPLES = readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.steps.json')).map((f) => ({ f, doc: JSON.parse(readFileSync(new URL(f, SAMPLES_DIR), 'utf8')) as unknown }));

interface Api {
  check: (doc: unknown) => unknown;
  fromFragment: (hash: string) => { text: string } | { error: string } | undefined;
  parseDocument: (text: string) => { doc: unknown } | { error: string };
  stepWords: (step: unknown, desktop: boolean, startUrl?: string) => { said: string; describedAs?: string; marks: string[] };
}

let page = '';
let script = '';
let style = '';
let api: Api;
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const sha = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

beforeAll(async () => {
  page = await buildEditorPage();
  script = /<script>([\s\S]*)<\/script>/.exec(page)![1];
  style = /<style>([\s\S]*)<\/style>/.exec(page)![1];
  // The page's script without a document: it only defines its functions (rpaStepEditor), as in a browser before it starts.
  const ctx: Record<string, unknown> = { TextEncoder, structuredClone, URL };
  runInNewContext(script, ctx);
  api = ctx.rpaStepEditor as Api;
}, 120_000);

describe('the step editor page', () => {
  it('is one self-contained page under 100 KB: its Content-Security-Policy allows its one script and one style by hash, and no request at all', () => {
    expect(Buffer.byteLength(page)).toBeLessThan(100_000);
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)?.[1];
    expect(policy).toBe(["default-src 'none'", `script-src ${sha(script)}`, `style-src ${sha(style)}`, "connect-src 'none'", "img-src 'none'", "form-action 'none'", "base-uri 'none'"].join('; '));
    // The policy comes before anything it governs.
    expect(page.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(page.indexOf('<style>'));
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page.match(/<style/g)).toHaveLength(1);
    expect(page).toContain('<meta name="referrer" content="no-referrer">');
    // No markup that loads anything: no link, image, frame, form, object, and no src or href anywhere outside the script.
    const markup = page.replace(script, '').replace(style, '');
    expect(markup).not.toMatch(/<(link|img|iframe|frame|form|object|embed|base|audio|video|source)\b|\b(src|href|action)=/i);
    // The script reaches nothing outside the page, and puts nothing into it as HTML.
    for (const word of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'Function(', 'importScripts', 'import(', 'postMessage', 'window.open', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie']) {
      expect(script, word).not.toContain(word);
    }
  });

  it('checks steps exactly as steps check does: every sample and every fixture of the engine\'s step check gives the same answer', () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(4);
    expect(FIXTURES.length).toBeGreaterThanOrEqual(15);
    for (const { f, doc } of SAMPLES) {
      expect(plain(api.check(doc)), f).toEqual(plain(checkDocument(doc)));
      expect(checkDocument(doc).problems, f).toEqual([]);
    }
    for (const { what, doc, level } of FIXTURES) {
      const page = plain(api.check(doc)) as { problems: { level: string }[] };
      expect(page, what).toEqual(plain(checkDocument(doc)));
      expect(page.problems.some((p) => p.level === level), what).toBe(true);
    }
    // A bare list of steps and a document that is not one, as the import reads them.
    for (const doc of [[{ intent: 'Open', goto: 'https://portal.example.com/' }], 7, null, { steps: 'x' }]) expect(plain(api.check(doc))).toEqual(plain(checkDocument(doc)));
  });

  it('reads the steps a link carries in its fragment, and refuses what is not JSON or is larger than an import takes', () => {
    const text = JSON.stringify(browserDoc({ intent: 'Type "$1" & <b>', fill: { field: loc, value: 'ü € 😀 $& %' } }));
    expect(api.fromFragment(`#steps=${encodeURIComponent(text)}`)).toEqual({ text });
    expect(api.fromFragment('')).toBeUndefined();
    expect(api.fromFragment('#other')).toBeUndefined();
    expect(api.fromFragment('#steps=%E0%A4%A')).toEqual({ error: expect.stringMatching(/^The steps in this link could not be read/) });
    expect(plain(api.parseDocument(text))).toEqual({ doc: JSON.parse(text) });
    expect(api.parseDocument('{ "steps": [')).toEqual({ error: expect.stringMatching(/^The steps are not valid JSON/) });
    expect(api.parseDocument(`"${'x'.repeat(5 * 1024 * 1024)}"`)).toEqual({ error: expect.stringMatching(/^The steps are larger than 5 MiB/) });
  });

  it('words a row target as the review page does: the grid, the column, the value or variable, and the cell', () => {
    const GRID = { controlType: 'DataGrid', automationId: 'gridResults' };
    const row = (column: string, equals: string, cell?: string) => ({ uia: { path: [GRID, { row: { column, equals, ...(cell ? { cell } : {}) } }] } });
    const where = 'the row of "gridResults" where "Document" is';
    expect(plain(api.stepWords({ intent: 'Open the document', doubleClick: row('Document', '{{var.document}}') }, true)))
      .toEqual({ said: `Double-click ${where} the variable document`, describedAs: 'Open the document', marks: ['variable document'] });
    expect(api.stepWords({ intent: 'Pick it', click: row('Document', '1000-0007') }, true).said).toBe(`Click ${where} "1000-0007"`);
    expect(api.stepWords({ intent: 'Read its status', read: { target: row('Document', '{{var.document}}', 'Status'), as: 'status' } }, true))
      .toEqual({ said: `Read the "Status" cell of ${where} the variable document`, marks: ['variable document', 'gives its text to n8n as status'] });
  });
});

describe('the step editor page in a browser', () => {
  let browser: Browser;
  let server: Server;
  let base = '';
  beforeAll(async () => {
    // As n8n serves it (the Step editor page node's headers, n8n's sandbox), and once without the sandbox.
    server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url !== '/plain') res.setHeader('Content-Security-Policy', N8N_SANDBOX);
      res.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  /** The page opened with `doc` in its fragment, and every request it made. */
  async function open(doc: unknown, path = '/sandboxed'): Promise<{ tab: Page; requests: string[] }> {
    const tab = await (await browser.newContext({ acceptDownloads: true })).newPage();
    const requests: string[] = [];
    // A blob: address (Download's) is the page's own memory, not a request; the browser asks for a favicon by itself.
    tab.on('request', (r) => {
      if (!r.url().startsWith('blob:') && !r.url().endsWith('/favicon.ico')) requests.push(r.url());
    });
    await tab.goto(`${base}${path}#steps=${encodeURIComponent(JSON.stringify(doc))}`);
    await tab.waitForLoadState('load');
    return { tab, requests };
  }
  const output = async (tab: Page) => JSON.parse(await tab.locator('textarea.out').inputValue()) as { steps: { intent: string }[] };
  /** Waits until the page shows a text (vitest's expect has no locator matchers). */
  const shows = (tab: Page, text: string | RegExp) => tab.getByText(text).first().waitFor({ timeout: 15_000 });
  const disabled = (tab: Page, name: string) => tab.getByRole('button', { name, exact: true }).isDisabled();

  it('under n8n\'s sandbox shows step text as text: markup and script in a step never run, and the page makes no request', async () => {
    const hostile = browserDoc(
      { intent: '<img src=x onerror="window.__ran=1">', click: loc },
      { intent: 'Type', fill: { field: { label: 'Name' }, value: '</textarea><script>window.__ran=2</script>' } },
      { intent: '<b>Tap</b>', tap: loc },
    );
    const { tab, requests } = await open(hostile);
    expect(await tab.evaluate(() => self.origin)).toBe('null');
    await shows(tab, /^4 browser steps: 1 error/);
    expect(await tab.evaluate(() => (window as unknown as { __ran?: number }).__ran)).toBeUndefined();
    expect(await tab.locator('img, script:not(:first-of-type)').count()).toBe(0);
    expect(await tab.locator('li.step').nth(1).innerText()).toContain('<img src=x onerror="window.__ran=1">');
    // Errors: Copy and Download are off.
    expect(await disabled(tab, 'Download')).toBe(true);
    expect(await disabled(tab, 'Copy')).toBe(true);
    // Removing the step with the error turns them on.
    await tab.locator('li.step').nth(3).getByRole('button', { name: 'Remove', exact: true }).click();
    await shows(tab, /^3 browser steps: /);
    expect(await tab.locator('li.step').count()).toBe(3);
    expect(await disabled(tab, 'Download')).toBe(false);
    expect(requests).toEqual([`${base}/sandboxed`]);
  });

  it('edits, duplicates, moves and removes steps, checks them at once, and downloads exactly the edited steps', async () => {
    const doc = SAMPLES.find((s) => s.f === 'sandbox-line-items.steps.json')!.doc as { steps: { intent: string }[] };
    const { tab, requests } = await open(doc);
    const n = doc.steps.length;
    await shows(tab, new RegExp(`^${n} browser steps: no problems\\.$`));
    expect(await tab.locator('li.step').count()).toBe(n);
    // Edit step 2's intent.
    const act = (i: number, name: string) => tab.locator('li.step').nth(i).getByRole('button', { name, exact: true }).click();
    await act(1, 'Edit');
    const box = tab.locator('li.step').nth(1).locator('textarea');
    await box.fill(JSON.stringify({ ...doc.steps[1], intent: 'Edited here' }));
    await act(1, 'Save');
    expect((await output(tab)).steps[1].intent).toBe('Edited here');
    // A step that is not valid JSON is not taken.
    await act(1, 'Edit');
    await tab.locator('li.step').nth(1).locator('textarea').fill('{ "intent": ');
    await act(1, 'Save');
    await shows(tab, /^This step is not valid JSON/);
    await act(1, 'Cancel');
    // Duplicate, move down, remove.
    await act(1, 'Duplicate');
    expect((await output(tab)).steps.map((s) => s.intent).slice(1, 3)).toEqual(['Edited here', 'Edited here']);
    await act(2, 'Remove');
    await act(1, 'Down');
    expect((await output(tab)).steps.map((s) => s.intent)).toEqual([doc.steps[0].intent, doc.steps[2].intent, 'Edited here', ...doc.steps.slice(3).map((s) => s.intent)]);
    // A change that breaks the steps shows at once: an unknown action on step 1.
    await act(0, 'Edit');
    await tab.locator('li.step').nth(0).locator('textarea').fill(JSON.stringify({ intent: 'Tap', tap: loc }));
    await act(0, 'Save');
    expect((await tab.locator('li.step').nth(0).locator('.problem.error').allInnerTexts()).join(' ')).toContain('exactly one action');
    expect(await disabled(tab, 'Download')).toBe(true);
    await act(0, 'Edit');
    await tab.locator('li.step').nth(0).locator('textarea').fill(JSON.stringify(doc.steps[0]));
    await act(0, 'Save');
    expect(await disabled(tab, 'Download')).toBe(false);
    // Download gives the edited steps, as the page shows them.
    const [file] = await Promise.all([tab.waitForEvent('download'), tab.getByRole('button', { name: 'Download', exact: true }).click()]);
    expect(file.suggestedFilename()).toMatch(/\.steps\.json$/);
    const saved = readFileSync(await file.path(), 'utf8');
    expect(saved).toBe(await tab.locator('textarea.out').inputValue());
    expect(checkDocument(JSON.parse(saved)).problems.filter((p) => p.level === 'error')).toEqual([]);
    expect(requests).toEqual([`${base}/sandboxed`]);
  });

  it('without a sandbox opens no steps and says why', async () => {
    const { tab, requests } = await open(SAMPLES[0].doc, '/plain');
    await tab.getByRole('heading', { name: 'This page is not running in a sandbox, so it opens no steps' }).waitFor({ timeout: 15_000 });
    expect(await tab.locator('li.step').count()).toBe(0);
    expect(await tab.locator('textarea').count()).toBe(0);
    expect(requests).toEqual([`${base}/plain`]);
  });

  it('opens pasted steps, and says so when they are not JSON', async () => {
    const tab = await (await browser.newContext()).newPage();
    await tab.goto(`${base}/sandboxed`);
    await tab.getByRole('heading', { name: 'Open steps', exact: true }).waitFor({ timeout: 15_000 });
    await tab.locator('textarea').fill('{ nope');
    await tab.getByRole('button', { name: 'Open these steps' }).click();
    await shows(tab, /^The steps are not valid JSON/);
    await tab.locator('textarea').fill(JSON.stringify(SAMPLES[0].doc));
    await tab.getByRole('button', { name: 'Open these steps' }).click();
    await shows(tab, /^\d+ (browser|desktop) steps?: no problems\.$/);
  });
});
