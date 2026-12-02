// `npx n8n-nodes-rpa steps check <file>` (dist/setup.mjs, built by `pnpm test`): offline, the envelope with --json, exit
// 0 when the document has no errors, 2 when it has or cannot be read, 1 for a usage error.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from './fixtures/fake-n8n-api.js';

const SAMPLES_DIR = fileURLToPath(new URL('../../../docs/samples/', import.meta.url));
const SAMPLES = readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.steps.json'));
const dir = mkdtempSync(join(tmpdir(), 'rpa-steps-check-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content: unknown) => {
  const path = join(dir, `doc-${n++}.steps.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const loc = { role: 'button', name: 'Go' };
const START = 'https://portal.example.com/start';
const check = (...args: string[]) => run(['steps', 'check', ...args]);

describe('npx n8n-nodes-rpa steps check', () => {
  it('every sample: ok, no problems, exit 0', async () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(4);
    for (const sample of SAMPLES) {
      const r = await check(join(SAMPLES_DIR, sample), '--json');
      expect(r.code, r.out).toBe(0);
      const env = JSON.parse(r.stdout);
      expect(env).toMatchObject({ ok: true, command: 'steps check', data: { problems: [] } });
      expect(env.data.steps).toBeGreaterThan(0);
      expect(['browser', 'desktop']).toContain(env.data.surface);
    }
  });

  it('a document with errors: ok false, exit 2, every problem with its step, and how far a try would run', async () => {
    const doc = { startUrl: START, steps: [{ intent: 'Open', goto: START }, { intent: 'Tap', tap: loc }, { intent: 'Maybe', click: loc, runIf: 'x' }] };
    const r = await check(file(doc), '--json');
    expect(r.code, r.out).toBe(2);
    const env = JSON.parse(r.stdout);
    expect(env).toMatchObject({ ok: false, command: 'steps check', error: { code: 'STEP_PROBLEMS', decidedBy: 'agent' } });
    expect(env.error.message).toMatch(/1 error/);
    expect(env.data.problems).toEqual([
      expect.objectContaining({ step: 2, level: 'error' }),
      expect.objectContaining({ step: 3, field: 'runIf', level: 'warning' }),
    ]);
    expect(env.data.tryable).toEqual({ upTo: 0, notTried: [] });
  });

  it('warnings alone: ok, exit 0; and the text form names the steps a try does not run', async () => {
    const doc = { startUrl: START, steps: [{ intent: 'Open', goto: START }, { intent: 'Maybe', click: loc, runIf: 'x' }, { intent: 'Send', submit: { button: loc, path: '/send' } }] };
    const json = await check(file(doc), '--json');
    expect(json.code, json.out).toBe(0);
    expect(JSON.parse(json.stdout).data.tryable).toEqual({ upTo: 2, notTried: [{ step: 3, why: expect.stringMatching(/submits a form/) }] });
    const text = await check(file(doc));
    expect(text.code, text.out).toBe(0);
    expect(text.stdout).toMatch(/warning, step 2, runIf: runIf is chosen on the review page; the import removes it/);
    expect(text.stdout).toMatch(/A try runs steps 1 to 2\./);
    expect(text.stdout).toMatch(/Not tried: step 3: it submits a form/);
  });

  it('--start-url gives the start page of a document without one', async () => {
    const path = file({ steps: [{ intent: 'Click', click: loc }] });
    expect((await check(path)).code).toBe(2);
    expect((await check(path, '--start-url', START)).code).toBe(0);
  });

  it('a file it cannot read, or that is not JSON: exit 2 with the reason; no file or an unknown flag: exit 1', async () => {
    const missing = await check(join(dir, 'none.steps.json'), '--json');
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stdout).error.code).toBe('FILE_NOT_READ');
    const notJson = await check(file('{ "steps": ['), '--json');
    expect(notJson.code).toBe(2);
    expect(JSON.parse(notJson.stdout).error.code).toBe('NOT_JSON');
    const large = await check(file(`{"steps":[],"x":"${'a'.repeat(5 * 1024 * 1024)}"}`), '--json');
    expect(large.code).toBe(2);
    expect(JSON.parse(large.stdout).error.code).toBe('FILE_TOO_LARGE');
    for (const args of [[], ['--json'], ['a.json', 'b.json'], ['a.json', '--token', 'sk-typed-secret-0123']]) {
      const r = await check(...args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out).not.toContain('sk-typed-secret');
    }
  });

  it('the text form never prints a control character from the document', async () => {
    const doc = { startUrl: START, steps: [{ intent: 'Open', goto: START, '\u001b[2Jx': 1 }] };
    const r = await check(file(doc));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/unknown key/);
    expect(r.out).not.toMatch(/\u001b/);
  });
});
