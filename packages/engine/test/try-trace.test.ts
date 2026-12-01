// tryDraft's own clamp on a try's trace (import/try.ts): whatever trace the run returns, the try hands back one with no
// download body and no write's response body (scrubTrace asTry). The run is replaced so its trace can carry them.
import { describe, expect, it, vi } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { tryDraft } from '../src/import/try.js';
import type { Script } from '../src/types.js';
import { LOCAL, publicPolicy } from './helpers.js';

const HOST = 'portal.example';
const snap = (method: string, path: string, headers: { name: string; value: string }[], sha1: string) => JSON.stringify({ type: 'resource-snapshot', snapshot: {
  request: { url: `https://${HOST}${path}`, method, headers: [] }, response: { status: 200, headers, content: { mimeType: 'text/plain', _sha1: sha1 } } } });
/** Playwright's own record of a download (page.on('download')), as a trace event. */
const downloadEvent = (path: string, name: string) => JSON.stringify({ type: 'event', class: 'BrowserContext', method: 'download', params: { pageId: 'page@1', url: `https://${HOST}${path}`, suggestedFilename: name } });
const TRACE = Buffer.from(zipSync({
  'trace.network': strToU8([
    snap('GET', '/public/table', [{ name: 'Content-Type', value: 'text/html' }], 'page.html'),
    snap('GET', '/public/export', [{ name: 'Content-Disposition', value: 'attachment; filename="rows.csv"' }], 'rows.csv'),
    snap('POST', '/public/api/search', [{ name: 'Content-Type', value: 'application/json' }], 'answer.json'),
    // Saved through a link's download attribute, answered as plain text and as JSON with no Content-Disposition.
    snap('GET', '/public/notes/notes.txt', [{ name: 'Content-Type', value: 'text/plain' }], 'notes.txt'),
    JSON.stringify({ type: 'resource-snapshot', snapshot: {
      request: { url: `https://${HOST}/public/notes/totals.json#top`, method: 'GET', headers: [] },
      response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], content: { mimeType: 'application/json', size: 30, text: '{"totals":"saved-json-body"}' } } } }),
    snap('GET', '/public/notes/shown.txt', [{ name: 'Content-Type', value: 'text/plain' }], 'shown.txt'),
  ].join('\n')),
  'trace.trace': strToU8([downloadEvent('/public/notes/notes.txt', 'notes.txt'), downloadEvent('/public/notes/totals.json', 'totals.json')].join('\n')),
  'resources/page.html': strToU8('page-body'),
  'resources/rows.csv': strToU8('downloaded-rows'),
  'resources/answer.json': strToU8('write-answer'),
  'resources/notes.txt': strToU8('saved-text-body'),
  'resources/shown.txt': strToU8('shown-text-body'),
}));

vi.mock('../src/lane/draft.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lane/draft.js')>()),
  tryRun: async () => ({
    result: { ok: true, lane: 'script', rows: [], files: [], outputs: [], log: [{ index: 0, intent: 'Open', status: 'ok' }], violations: [], blockedRequests: [], trace: TRACE },
    files: [{ name: 'rows.csv', size: 15 }],
  }),
}));

describe("a try's trace", () => {
  it('comes back without the download body or the write response, whatever trace the run returned', async () => {
    const draft: Script = { startUrl: `https://${HOST}/public/table`, steps: [{ intent: 'Open', goto: `https://${HOST}/public/table` }] };
    const o = await tryDraft({ draft, policy: publicPolicy({ url: `https://${HOST}`, host: HOST }), endpoint: LOCAL, saveTrace: 'always' });
    if (!o.ok) throw new Error(o.message);
    const files = unzipSync(new Uint8Array(o.traceFile as Buffer));
    const text = Object.values(files).map((b) => strFromU8(b)).join('\n');
    expect(text).toContain('page-body');
    expect(text).toContain('rows.csv');
    expect(text).not.toContain('downloaded-rows');
    expect(text).not.toContain('write-answer');
  });

  it('drops the body of every file Playwright saw downloaded, whatever its type; a text the page showed stays', async () => {
    const draft: Script = { startUrl: `https://${HOST}/public/table`, steps: [{ intent: 'Open', goto: `https://${HOST}/public/table` }] };
    const o = await tryDraft({ draft, policy: publicPolicy({ url: `https://${HOST}`, host: HOST }), endpoint: LOCAL, saveTrace: 'always' });
    if (!o.ok) throw new Error(o.message);
    const files = unzipSync(new Uint8Array(o.traceFile as Buffer));
    const text = Object.values(files).map((b) => strFromU8(b)).join('\n');
    expect(text).not.toContain('saved-text-body');
    expect(text).not.toContain('saved-json-body');
    expect(files['resources/notes.txt']).toBeUndefined();
    // Their requests stay, with the type and size.
    expect(text).toContain('/public/notes/notes.txt');
    expect(text).toContain('"mimeType":"application/json","size":30');
    expect(text).toContain('shown-text-body');
  });
});
