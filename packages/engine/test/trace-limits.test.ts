// The size limit on a run's trace (MAX_TRACE_BYTES): a trace file over it is never read, a zip whose kept text unpacks
// past it is refused before that text is unpacked, binary and dropped entries are never unpacked, and a trace under it
// is scrubbed exactly as when every entry was unpacked. fflate's unzipSync is wrapped to record what its filter lets
// through (the library unpacks exactly those entries), and node:fs/promises to make a trace file look large and to see
// whether it is read (the file handle it opens).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, unzipSync, zipSync, type UnzipOptions, type Zippable } from 'fflate';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { openSession } from '../src/browser/session.js';
import { runScriptLane, type ScriptLaneInput } from '../src/lane/script-lane.js';
import { createMasker } from '../src/secrets/mask.js';
import { keptTrace, MAX_TRACE_BYTES, scrubTrace, stopTrace, TRACE_TOO_LARGE, TraceTooLargeError } from '../src/trace/trace.js';
import type { PortalPolicy, Script } from '../src/types.js';
import { baselineScript, LOCAL, policyFor, SECRETS, signedLaneInput } from './helpers.js';

const { unpacked, unpackAll, largeFile, traceReads } = vi.hoisted(() => ({
  /** The entries unzipSync's filter let through, in order: the ones the library unpacked. */
  unpacked: [] as string[],
  /** Unpack every entry, whatever the filter says: how the scrub read a trace before the limit. */
  unpackAll: { on: false },
  /** Every trace file the session saves looks one byte over the limit. */
  largeFile: { on: false },
  /** The trace files the session read. */
  traceReads: [] as string[],
}));

vi.mock('fflate', async (importOriginal) => {
  const mod = await importOriginal<typeof import('fflate')>();
  return {
    ...mod,
    unzipSync: (data: Uint8Array, opts?: UnzipOptions) => {
      const filter = opts?.filter;
      if (!filter) return mod.unzipSync(data);
      if (unpackAll.on) {
        mod.unzipSync(data, { filter: (file) => { filter(file); return false; } });
        return mod.unzipSync(data);
      }
      return mod.unzipSync(data, { filter: (file) => { const yes = filter(file); if (yes) unpacked.push(file.name); return yes; } });
    },
  };
});

// The session opens its trace file once, checks its size on that handle, then reads it from the same handle.
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>();
  const isTrace = (path: unknown) => /pw-trace-[^/\\]*[/\\]trace\.zip$/.test(String(path));
  type Handle = { stat: (...a: unknown[]) => Promise<{ size: number }>; readFile: (...a: unknown[]) => Promise<unknown> };
  const open = mod.open as unknown as (path: unknown, ...rest: unknown[]) => Promise<Handle>;
  return {
    ...mod,
    open: async (path: unknown, ...rest: unknown[]) => {
      const file = await open(path, ...rest);
      if (!isTrace(path)) return file;
      const stat = file.stat.bind(file);
      const readFile = file.readFile.bind(file);
      return Object.assign(file, {
        stat: async (...a: unknown[]) => {
          const s = await stat(...a);
          // MAX_TRACE_BYTES + 1 (a mock factory cannot use the import).
          return largeFile.on ? Object.assign(s, { size: 32 * 1024 * 1024 + 1 }) : s;
        },
        readFile: (...a: unknown[]) => {
          traceReads.push(String(path));
          return readFile(...a);
        },
      });
    },
  };
});

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); unpacked.length = 0; traceReads.length = 0; unpackAll.on = false; largeFile.on = false; });
afterEach(() => { vi.useRealTimers(); });

const masker = createMasker([SECRETS.username, SECRETS.password, SECRETS.totpSecret]);
const POLICY: PortalPolicy = { ...policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' }), readPosts: [{ host: '127.0.0.1:9999', path: '/erp/read' }] };
const MIB = 1024 * 1024;
/** `n` bytes of text that pack small: the zip stays far under the limit however large the text. */
const text = (n: number) => new Uint8Array(n).fill(0x61);
/** A zip of large fixtures, packed at the fastest level. */
const pack = (files: Zippable) => zipSync(files, { level: 1 });
const snap = (method: string, path: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'resource-snapshot', snapshot: {
  request: { url: `http://127.0.0.1:9999${path}`, method, headers: [] }, response: { status: 200, headers: [], content: {} }, ...extra } });
const writeWithBody = JSON.stringify({ type: 'resource-snapshot', snapshot: {
  request: { url: 'http://127.0.0.1:9999/public/api/item', method: 'PUT', headers: [], postData: { mimeType: 'text/plain', _file: 'resources/put-body.dat' } },
  response: { status: 200, headers: [], content: { _sha1: 'put-answer.json' } } } });

describe('scrubTrace limits', () => {
  it('a trace over 32 MiB is refused before any entry is unpacked', () => {
    expect(MAX_TRACE_BYTES).toBe(32 * MIB);
    expect(TRACE_TOO_LARGE).toBe('The trace was larger than 32 MiB, so it was not kept.');
    expect(() => scrubTrace(Buffer.alloc(MAX_TRACE_BYTES + 1), { masker, policy: POLICY })).toThrow(TraceTooLargeError);
    expect(unpacked).toEqual([]);
  });
  it('event files that unpack past 32 MiB are refused before any entry is unpacked', () => {
    const raw = pack({ 'trace.trace': text(MAX_TRACE_BYTES + 1), 'resources/page.html': strToU8('<p>page</p>') });
    expect(raw.length).toBeLessThan(MIB);
    expect(() => scrubTrace(raw, { masker, policy: POLICY })).toThrow(TRACE_TOO_LARGE);
    expect(unpacked).toEqual([]);
  });
  it('kept entries that together unpack past 32 MiB are refused without unpacking any of them', () => {
    const raw = pack({
      'trace.network': strToU8([snap('GET', '/public/table'), writeWithBody].join('\n')),
      'resources/page-1.html': text(17 * MIB),
      'resources/page-2.html': text(17 * MIB),
      'resources/after.html': strToU8('<p>after</p>'),
    });
    expect(raw.length).toBeLessThan(MIB);
    expect(() => scrubTrace(raw, { masker, policy: POLICY })).toThrow(TraceTooLargeError);
    expect(unpacked).toEqual(['trace.network']);
  });
  it('binary entries and dropped entries are never unpacked, and do not count toward the limit', () => {
    const raw = pack({
      'trace.network': strToU8([snap('GET', '/public/table'), writeWithBody].join('\n')),
      'resources/logo.png': text(40 * MIB),
      'resources/font.woff2': new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
      'resources/put-body.dat': text(40 * MIB),
      'resources/put-answer.json': strToU8('{"saved":"record"}'),
      'resources/page.html': strToU8('<p>page</p>'),
    });
    expect(raw.length).toBeLessThan(MAX_TRACE_BYTES);
    const out = scrubTrace(raw, { masker, policy: POLICY });
    expect(unpacked).toEqual(['trace.network', 'resources/page.html']);
    expect(Object.keys(unzipSync(out))).toEqual(['trace.network', 'resources/page.html']);
  });
  it('a trace under the limits is scrubbed byte for byte as when every entry was unpacked', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:20:30Z'));
    const network = [
      JSON.stringify({ type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/acme/login', method: 'POST', cookies: [{ name: 'sid_acme', value: 'SID-123' }], headers: [{ name: 'Cookie', value: 'sid_acme=SID-123' }],
          postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'password', value: SECRETS.password }], _file: 'resources/login.dat' } },
        response: { headers: [{ name: 'Set-Cookie', value: 'sid_acme=SID-456; HttpOnly' }], content: { _file: 'resources/login-response.html' } } } }),
      snap('GET', '/acme/home?token=T-1&page=2'),
      writeWithBody,
      snap('POST', '/erp/read', { response: { status: 200, headers: [], content: { _sha1: 'read-answer.json' } } }),
      JSON.stringify({ type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/public/export', method: 'GET', headers: [] },
        response: { status: 200, headers: [{ name: 'Content-Disposition', value: 'attachment; filename="rows.csv"' }], content: { mimeType: 'text/csv', _sha1: 'rows.csv' } } } }),
      'not json Authorization: Bearer TOKEN-1',
    ].join('\n');
    const raw = zipSync({
      'trace.trace': strToU8([
        JSON.stringify({ type: 'context-options', options: { storageState: { cookies: [{ name: 'sid_acme', value: 'SID-789' }] } } }),
        JSON.stringify({ type: 'before', params: { selector: '#password', value: SECRETS.password } }),
      ].join('\n')),
      'trace.network': strToU8(network),
      'resources/login.dat': strToU8(`username=${SECRETS.username}&password=${SECRETS.password}`),
      'resources/login-response.html': strToU8('<p>welcome</p>'),
      'resources/home.html': strToU8(`<p>Signed in as ${SECRETS.username}</p><pre>Cookie: sid_acme=SID-123</pre><a href="/x?sid=S-9">x</a>`),
      'resources/put-body.dat': strToU8('body-of-put'),
      'resources/put-answer.json': strToU8('{"saved":"record"}'),
      'resources/read-answer.json': strToU8('{"rows":[1,2],"access_token":"AT-1"}'),
      'resources/rows.csv': strToU8('downloaded,rows'),
      'resources/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      'resources/blob.dat': new Uint8Array([0xff, 0xfe, 0x00, 0x81]),
      '7': strToU8('a numbered entry'),
    });
    for (const asTry of [false, true]) {
      unpackAll.on = false;
      const now = scrubTrace(raw, { masker, policy: POLICY, asTry });
      unpackAll.on = true;
      const before = scrubTrace(raw, { masker, policy: POLICY, asTry });
      expect(Buffer.compare(now, before), `asTry ${asTry}`).toBe(0);
    }
  });
  it('keptTrace gives the trace, the sentence for a trace too large, and nothing for any other failure', async () => {
    const zip = Buffer.from('zip');
    expect(await keptTrace(Promise.resolve(zip))).toEqual({ trace: zip });
    expect(await keptTrace(Promise.resolve(undefined))).toBeUndefined();
    expect(await keptTrace(Promise.reject(new TraceTooLargeError()))).toEqual({ traceNote: TRACE_TOO_LARGE });
    expect(await keptTrace(Promise.reject(new Error('invalid zip data')))).toBeUndefined();
  });
});

describe('a trace file over the limit (live)', () => {
  it('is never read: takeTrace and stopTrace refuse it', async () => {
    largeFile.on = true;
    const s = await openSession({ endpoint: LOCAL, policy: policyFor(portal), masker, trace: true });
    try {
      await s.page.goto(`${portal.url}/acme/login`);
      await expect(s.takeTrace()).rejects.toBeInstanceOf(TraceTooLargeError);
      await expect(stopTrace(s, { masker, policy: policyFor(portal) })).rejects.toThrow(TRACE_TOO_LARGE);
      expect(traceReads).toEqual([]);
    } finally { await s.close(); }
  });
  it('a failed run keeps no trace, says why beside its result, and its code and message are unchanged', async () => {
    const input = (script: Script): ScriptLaneInput => signedLaneInput(script, {
      policy: policyFor(portal), secrets: SECRETS, output: { idPattern: 'N26-\\d{4}', totalPattern: 'Showing \\d+[-–]\\d+ of (\\d+)' },
      endpoint: LOCAL, defaultStepTimeoutMs: 3000,
    });
    portal.setState({ label: 'Field Actions' });
    const kept = await runScriptLane(input(baselineScript(portal.url)));
    if (kept.ok) throw new Error('expected failure');
    expect(kept.trace?.length).toBeGreaterThan(1000);
    expect(kept.traceNote).toBeUndefined();
    expect(traceReads).toHaveLength(1);
    traceReads.length = 0;
    largeFile.on = true;
    const large = await runScriptLane(input(baselineScript(portal.url)));
    if (large.ok) throw new Error('expected failure');
    expect(traceReads).toEqual([]);
    expect(large.trace).toBeUndefined();
    expect(large.traceNote).toBe(TRACE_TOO_LARGE);
    expect({ code: large.code, message: large.message, failure: large.failure?.intent }).toEqual({ code: kept.code, message: kept.message, failure: kept.failure?.intent });
  });
});
