import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { SANDBOX, startPortal } from 'n8n-rpa-sandbox/testing.js';
import { openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import { installInterrupts } from '../src/steps/interrupts.js';
import { runSteps } from '../src/steps/run.js';
import { scrubTrace, stopTrace, wantTrace } from '../src/trace/trace.js';
import { totp } from '../src/secrets/totp.js';
import type { PortalPolicy } from '../src/types.js';
import { baselineScript, LOCAL, policyFor, SECRETS, SIGN_IN_STEPS } from './helpers.js';
import { bound } from './timing.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });

const masker = createMasker([SECRETS.username, SECRETS.password, SECRETS.totpSecret]);
const textOf = (zip: Uint8Array) => Object.values(unzipSync(zip)).map((b) => strFromU8(b)).join('\n');

describe('scrubTrace', () => {
  it('drops login bodies and binary entries, blanks cookies and auth headers, removes stored state, masks secrets', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const network = [
      { type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/acme/login', method: 'POST', cookies: [{ name: 'sid_acme', value: 'SID-123' }], headers: [{ name: 'Cookie', value: 'sid_acme=SID-123' }],
          postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'password', value: SECRETS.password }], _file: 'resources/login.dat' } },
        response: { headers: [{ name: 'Set-Cookie', value: 'sid_acme=SID-456; HttpOnly' }], cookies: [{ name: 'sid_acme', value: 'SID-456' }], content: { _file: 'resources/login-response.html' } } } },
      { type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/acme/home', method: 'GET', headers: [{ name: 'authorization', value: 'Bearer TOKEN-1' }] },
        response: { headers: [], content: { _file: 'resources/home.html' } } } },
    ].map((x) => JSON.stringify(x)).join('\n');
    const trace = [
      JSON.stringify({ type: 'context-options', options: { storageState: { cookies: [{ name: 'sid_acme', value: 'SID-789' }] } } }),
      JSON.stringify({ type: 'before', params: { selector: '#password', value: SECRETS.password } }),
    ].join('\n');
    const raw = zipSync({
      'trace.network': strToU8(network),
      'trace.trace': strToU8(trace),
      'resources/login.dat': strToU8(`username=${SECRETS.username}&password=${SECRETS.password}`),
      'resources/login-response.html': strToU8('<p>welcome</p>'),
      'resources/home.html': strToU8(`<p>Signed in as ${SECRETS.username}</p><pre>Cookie: sid_acme=SID-123\nAuthorization: Bearer TOKEN-1</pre>`),
      'resources/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      'resources/blob.dat': new Uint8Array([0xff, 0xfe, 0x00, 0x81]),
    });
    const out = scrubTrace(Buffer.from(raw), { masker, policy });
    expect(Object.keys(unzipSync(out)).sort()).toEqual(['resources/home.html', 'trace.network', 'trace.trace']);
    const all = textOf(out);
    for (const needle of [SECRETS.password, SECRETS.username, 'SID-123', 'SID-456', 'SID-789', 'TOKEN-1']) expect(all).not.toContain(needle);
    expect(all).toContain('[secret]');
    expect(all).toContain('[removed]');
  });
  it('drops the request body and its resource file for every write, not only login posts', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const snap = (method: string, path: string, postData?: Record<string, unknown>) => JSON.stringify({ type: 'resource-snapshot', snapshot: {
      request: { url: `http://127.0.0.1:9999${path}`, method, headers: [], ...(postData ? { postData } : {}) },
      response: { headers: [], content: {} } } });
    const network = [
      snap('POST', '/public/form/submit', { mimeType: 'application/x-www-form-urlencoded', text: 'name=Ada&message=Kept+out+of+traces' }),
      snap('PUT', '/public/api/item', { mimeType: 'application/json', _sha1: 'put-body.dat' }),
      snap('DELETE', '/public/api/item', { mimeType: 'text/plain', _file: 'resources/delete-body.dat' }),
      snap('GET', '/public/table'),
    ].join('\n');
    const raw = zipSync({
      'trace.network': strToU8(network),
      'resources/put-body.dat': strToU8('{"note":"body-of-put"}'),
      'resources/delete-body.dat': strToU8('body-of-delete'),
    });
    const out = scrubTrace(Buffer.from(raw), { masker, policy });
    expect(Object.keys(unzipSync(out))).toEqual(['trace.network']);
    const all = textOf(out);
    for (const needle of ['Kept+out+of+traces', 'body-of-put', 'body-of-delete', 'postData']) expect(all).not.toContain(needle);
    expect(all).toContain('/public/table');
  });
  it("a try's trace (asTry): no download body, no write's or sign-in's response body; pages and read-only posts stay", () => {
    const policy: PortalPolicy = { ...policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' }), readPosts: [{ host: '127.0.0.1:9999', path: '/erp/read' }] };
    const snap = (method: string, path: string, response: Record<string, unknown>) => JSON.stringify({ type: 'resource-snapshot', snapshot: {
      request: { url: `http://127.0.0.1:9999${path}`, method, headers: [] }, response: { status: 200, ...response } } });
    const header = (name: string, value: string) => ({ headers: [{ name, value }] });
    const network = [
      snap('GET', '/public/table', { ...header('Content-Type', 'text/html'), content: { mimeType: 'text/html', _sha1: 'page.html' } }),
      snap('GET', '/erp/export', { ...header('Content-Disposition', 'attachment; filename="items.csv"'), content: { mimeType: 'text/csv', _sha1: 'download.csv' } }),
      snap('GET', '/erp/plain.csv', { ...header('Content-Type', 'text/csv'), content: { mimeType: 'text/csv', _sha1: 'inline.csv' } }),
      snap('GET', '/erp/blob', { ...header('Content-Type', 'application/octet-stream'), content: { mimeType: 'application/octet-stream', text: 'blob-inline-body' } }),
      snap('POST', '/acme/session', { ...header('Content-Type', 'text/html'), content: { mimeType: 'text/html', _sha1: 'signin-response.html' } }),
      snap('POST', '/acme/reports/export', { ...header('Content-Type', 'text/html'), content: { mimeType: 'text/html', text: 'write-inline-body' } }),
      snap('POST', '/erp/read', { ...header('Content-Type', 'application/json'), content: { mimeType: 'application/json', _sha1: 'read.json' } }),
    ].join('\n');
    const raw = zipSync({
      'trace.network': strToU8(network),
      'resources/page.html': strToU8('<p>page-body</p>'),
      'resources/download.csv': strToU8('download-body'),
      'resources/inline.csv': strToU8('inline-csv-body'),
      'resources/signin-response.html': strToU8('signin-response-body'),
      'resources/read.json': strToU8('{"read":"read-body"}'),
    });
    const asTry = textOf(scrubTrace(Buffer.from(raw), { masker, policy, asTry: true }));
    for (const gone of ['download-body', 'inline-csv-body', 'blob-inline-body', 'signin-response-body', 'write-inline-body']) expect(asTry, gone).not.toContain(gone);
    for (const kept of ['page-body', 'read-body', '/erp/export', 'items.csv', '/acme/session']) expect(asTry, kept).toContain(kept);
    // A run's own trace (not a try) keeps a download's body; the answers of writes and of the sign-in go in every trace.
    const run = textOf(scrubTrace(Buffer.from(raw), { masker, policy }));
    expect(run).toContain('download-body');
    for (const gone of ['signin-response-body', 'write-inline-body']) expect(run, gone).not.toContain(gone);
    expect(run).toContain('read-body');
  });
  it('removes custom auth headers, the response bodies of writes, token values in JSON and session ids in URLs', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const headers = [
      { name: 'X-CSRF-Token', value: 'CSRF-1' }, { name: 'X-API-Key', value: 'APIKEY-1' }, { name: 'x-amz-security-token', value: 'AMZ-1' },
      { name: 'X-Auth-Token', value: 'AUTH-1' }, { name: 'X-Session-Id', value: 'SESS-1' }, { name: 'Client-Secret', value: 'CS-1' },
      { name: 'Accept', value: 'application/json' }, { name: 'X-Request-Id', value: 'REQ-1' },
    ];
    const network = [
      // An OAuth token endpoint that is not a login page: its response body is dropped like that of every write.
      { type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/oauth/token', method: 'POST', headers },
        response: { headers: [{ name: 'Content-Type', value: 'application/json' }], content: { _sha1: 'token-response.json' } } } },
      { type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/api/save', method: 'PUT', headers: [] },
        response: { headers: [], content: { mimeType: 'application/json', text: '{"saved":"INLINE-WRITE-BODY"}' } } } },
      // A read: its body stays, without the values under token, secret and session keys.
      { type: 'resource-snapshot', snapshot: {
        request: { url: 'http://127.0.0.1:9999/app;jsessionid=JSID-1?view=1&access_token=QAT-1/x+y#id_token=FIT-1', method: 'GET', headers },
        response: { headers: [], content: { _sha1: 'session.json' } } } },
    ].map((x) => JSON.stringify(x)).join('\n');
    const trace = [
      JSON.stringify({ type: 'before', method: 'setExtraHTTPHeaders', params: { headers: [{ name: 'X-API-Key', value: 'APIKEY-2' }] } }),
      JSON.stringify({ type: 'before', method: 'goto', params: { url: 'http://127.0.0.1:9999/app;JSESSIONID=JSID-2' } }),
    ].join('\n');
    const raw = zipSync({
      'trace.network': strToU8(network),
      'trace.trace': strToU8(trace),
      'resources/token-response.json': strToU8('{"access_token":"AT-1","refresh_token":"RT-1","token_type":"Bearer"}'),
      'resources/session.json': strToU8('{"user":"Ada","csrfToken":"CSRF-2","id_token":"IDT-1","nested":{"sessionKey":"SK-1","clientSecret":"CS-2","api_key":"AK-3"},"count":3}'),
      'resources/page.html': strToU8('<a href="/next;jsessionid=JSID-3">next</a><pre>GET http://h/ X-API-Key: RAWKEY-1\nAuthor: Ada Lovelace</pre>'),
    });
    const out = scrubTrace(Buffer.from(raw), { masker, policy });
    expect(Object.keys(unzipSync(out)).sort()).toEqual(['resources/page.html', 'resources/session.json', 'trace.network', 'trace.trace']);
    const all = textOf(out);
    for (const needle of [
      'CSRF-1', 'APIKEY-1', 'AMZ-1', 'AUTH-1', 'SESS-1', 'CS-1', 'APIKEY-2', 'AT-1', 'RT-1', 'INLINE-WRITE-BODY',
      'CSRF-2', 'IDT-1', 'SK-1', 'CS-2', 'JSID-1', 'JSID-2', 'JSID-3', 'QAT-1', 'FIT-1', 'RAWKEY-1', 'AK-3',
    ]) expect(all, needle).not.toContain(needle);
    // What is not a secret stays: other headers, other JSON values, the path and query of the URL.
    for (const kept of ['application/json', 'REQ-1', '"user":"Ada"', '"count":3', '/app;jsessionid=[removed]?view=1&access_token=[removed]#id_token=[removed]', '/next;jsessionid=[removed]', 'Author: Ada Lovelace']) {
      expect(all, kept).toContain(kept);
    }
  });
  it('raw text is matched in linear time: long lines with no header, JSON key or URL parameter take no time', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const adversarial = [
      'a-'.repeat(25_000), `${'a-'.repeat(25_000)}token`, `x-${'token-'.repeat(10_000)}x`, `${'a'.repeat(50_000)}-auth`,
      `${'x-api-key'.repeat(5_000)} `,
      // The JSON and URL matchers: quotes behind backslashes, and parameters that are not sensitive, back to back.
      '"\\'.repeat(25_000), '?a='.repeat(15_000), ';a=/'.repeat(12_000), '{"name":"'.repeat(5_000), `"k":${'1'.repeat(50_000)}x`,
    ];
    for (const line of adversarial) {
      const raw = zipSync({ 'resources/page.html': strToU8(`<pre>${line}</pre>`) });
      const t0 = performance.now();
      scrubTrace(Buffer.from(raw), { masker, policy });
      expect(performance.now() - t0, line.slice(0, 20)).toBeLessThan(bound(100));
    }
    // Names of up to 10 parts of up to 40 characters are headers; the value after one is removed.
    const long = `X-${'a'.repeat(40)}-b-c-d-e-f-g-h-Api-Key`;
    const out = textOf(scrubTrace(Buffer.from(zipSync({ 'resources/page.html': strToU8(`<pre>${long}: LONGHDR-1\nContent-Type: text/html x-csrf-token: INLINE-2</pre>`) })), { masker, policy }));
    expect(out).not.toContain('LONGHDR-1');
    expect(out).not.toContain('INLINE-2');
    expect(out).toContain('Content-Type: text/html');
  });
  it('URL parameters are found behind JSON and HTML escapes and encoded separators, and removed to the end of the value', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const html = [
      '<a href="/cb?x=1&amp;access_token=AMP-1">a</a>', '<a href="/cb?x=1&#38;token=NUM-1">b</a>', '<a href="/cb?x=1%26code=PCT-1">c</a>',
      '<a href="/cb?token=SEMI-1;tail?QMARK-1&keep=1">d</a>',
    ].join('');
    const json = '{"next":"https:\\/\\/idp.example\\/cb?state=s&access_token=ESC-1\\/ESC-2\\u002fESC-3&keep=2","alt":"https:\\/\\/h\\/p?a=1\\u0026id_token=UNI-1"}';
    // In an inline script the escapes stay as written; a JSON file is parsed, which undoes them.
    const raw = zipSync({ 'resources/page.html': strToU8(`${html}<script>var next = ${json};</script>`), 'resources/next.json': strToU8(json) });
    const all = textOf(scrubTrace(Buffer.from(raw), { masker, policy }));
    for (const needle of ['AMP-1', 'NUM-1', 'PCT-1', 'SEMI-1', 'QMARK-1', 'ESC-1', 'ESC-2', 'ESC-3', 'UNI-1']) expect(all, needle).not.toContain(needle);
    expect(all).toContain('keep=1');
    expect(all).toContain('keep=2');
    expect(all).toContain('state=s');
  });
  it('a secret-named key or name/value pair loses its value whatever its type', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const network = JSON.stringify({ type: 'resource-snapshot', snapshot: {
      request: {
        url: 'http://127.0.0.1:9999/search', method: 'GET', headers: [{ name: 'X-Otp', value: 'OTPH-1' }, { name: 'X-Pwd', value: 'PWDH-1' }],
        queryString: [{ name: 'code', value: 'CODEQ-1' }, { name: 'q', value: 'shoes' }],
        postData: { params: [{ name: 'password', value: 'PASSP-1' }, { name: 'passwd', value: 'PASSWD-1' }] },
      },
      response: { headers: [], content: { _sha1: 'body.json' } } } });
    const trace = [
      JSON.stringify({ type: 'before', method: 'evaluate', params: { arg: { password: 12345671, tokens: ['TOKA-1'], session: { id: 'SESSO-1' }, keep: 'KEEP-1' } } }),
      // A line that is not JSON: the raw matcher covers numbers, booleans and pairs.
      '{"broken": true, "pin_token": 987654321, "name_value": {"name":"password","value":"RAWPAIR-1"}',
    ].join('\n');
    const raw = zipSync({
      'trace.network': strToU8(network), 'trace.trace': strToU8(trace),
      'resources/body.json': strToU8('{"user":"Ada","password":24681357,"tokens":["TOKB-1"],"session":{"id":"SESSB-1"},"count":3}'),
    });
    const all = textOf(scrubTrace(Buffer.from(raw), { masker, policy }));
    for (const needle of [
      'OTPH-1', 'PWDH-1', 'CODEQ-1', 'PASSP-1', 'PASSWD-1', '12345671', 'TOKA-1', 'SESSO-1', '987654321', 'RAWPAIR-1', '24681357', 'TOKB-1', 'SESSB-1',
    ]) expect(all, needle).not.toContain(needle);
    for (const kept of ['shoes', 'KEEP-1', '"user":"Ada"', '"count":3']) expect(all, kept).toContain(kept);
  });
  it('a secret used as a JSON key is scrubbed too, and a __proto__ key stays an ordinary key', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const body = '{"https://idp.example/cb?state=s&access_token=KEYTOK-1":1,"X-Api-Key: KEYHDR-1":true,"__proto__":{"password":"PROTO-1","note":"PROTO-KEPT"}}';
    const event = JSON.stringify({ type: 'before', method: 'evaluate', params: { arg: { 'https://h/p?code=EVKEY-1': 'v' } } });
    const raw = zipSync({ 'resources/keys.json': strToU8(body), 'trace.trace': strToU8(event) });
    const all = textOf(scrubTrace(Buffer.from(raw), { masker, policy }));
    for (const needle of ['KEYTOK-1', 'KEYHDR-1', 'PROTO-1', 'EVKEY-1']) expect(all, needle).not.toContain(needle);
    expect(all).toContain('"__proto__":{"password":"[removed]","note":"PROTO-KEPT"}');
    expect(all).toContain('state=s');
  });
  it('a secret header name of any length is found, however long its parts and however many', () => {
    const policy = policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' });
    const lines = [`X-${'a'.repeat(50)}-Api-Key: LONGRUN-1`, `X-${'b'.repeat(200)}Token: LONGRUN-2`, 'X-a-b-c-d-e-f-g-h-i-j-k-l-Auth-Token: MANYSEG-1'];
    const raw = zipSync({ 'resources/page.html': strToU8(`<pre>${lines.join('\n')}\nContent-Type: text/html</pre>`) });
    const all = textOf(scrubTrace(Buffer.from(raw), { masker, policy }));
    for (const needle of ['LONGRUN-1', 'LONGRUN-2', 'MANYSEG-1']) expect(all, needle).not.toContain(needle);
    expect(all).toContain('Content-Type: text/html');
  });
  it('wantTrace follows the saveTrace mode', () => {
    expect([wantTrace(undefined, false), wantTrace(undefined, true)]).toEqual([true, false]);
    expect([wantTrace('always', true), wantTrace('never', false), wantTrace('onFailure', false)]).toEqual([true, false, true]);
  });
});

describe('stopTrace (live)', () => {
  it('a real form POST keeps no request body in the scrubbed trace', async () => {
    const policy: PortalPolicy = {
      startUrl: `${portal.url}/public/form`, navHosts: [portal.host], subresourceHosts: [], login: [],
      allowedSubmits: [{ host: portal.host, path: '/public/form/submit', method: 'POST' }], allowPrivateNetwork: true,
    };
    const s = await openSession({ endpoint: LOCAL, policy, masker, trace: true });
    try {
      await s.page.goto(`${portal.url}/public/form`);
      await s.page.getByLabel('Name').fill('Ada Lovelace');
      await s.page.getByLabel('Message').fill('Kept out of traces');
      s.armSubmit(policy.allowedSubmits[0]);
      await s.page.getByRole('button', { name: 'Send' }).click();
      await s.page.waitForSelector('#echo');
      const zip = await stopTrace(s, { masker, policy });
      const all = textOf(zip as Buffer);
      expect(all).toContain('/public/form/submit'); // the POST itself is in the trace...
      expect(all).not.toContain('Kept+out+of+traces'); // ...but not its urlencoded body
      expect(all).not.toContain('Kept%20out%20of%20traces');
    } finally { await s.close(); }
  });
  it('a read-only POST keeps no body in the trace', async () => {
    portal.reset();
    const policy = { ...policyFor(portal), readPosts: SANDBOX.erp.readPosts(portal.host) };
    const s = await openSession({ endpoint: LOCAL, policy, masker, trace: true });
    try {
      await s.page.goto(`${portal.url}/acme/login`);
      const r = await runSteps({
        page: s.page, script: baselineScript(portal.url), policy, secrets: SECRETS, vars: {}, masker, defaultTimeoutMs: 3000,
        violations: s.violations, interrupts: await installInterrupts(s.page, []),
      }, SIGN_IN_STEPS);
      expect(r.ok).toBe(true);
      await s.page.goto(`${portal.url}${SANDBOX.erp.webguiPath}`);
      const token = await s.page.locator('input[name="~sec_sesstoken"]').inputValue();
      await s.page.getByRole('button', { name: 'Line Item Report' }).click();
      await s.page.getByLabel('Company Code').selectOption('1000');
      await s.page.getByLabel('From').fill(SANDBOX.erp.from);
      await s.page.getByLabel('To').fill(SANDBOX.erp.to);
      await s.page.getByRole('button', { name: 'Execute' }).click();
      await s.page.getByRole('grid').waitFor();
      expect(s.writesSent).toBe(0);
      const zip = await stopTrace(s, { masker, policy });
      const all = textOf(zip as Buffer);
      expect(all).toContain('/bc/gui/sap/its/webgui');
      // The request side (trace.network) keeps neither the body nor the token. DOM snapshots in trace.trace still carry the
      // page's hidden-input value: that is page content, which scrubTrace has never stripped.
      const network = strFromU8(unzipSync(zip as Buffer)['trace.network']);
      const posts = network.split('\n').filter((l) => l.includes('"type":"resource-snapshot"')).map((l) => JSON.parse(l).snapshot.request)
        .filter((r: { url: string; method: string }) => r.method === 'POST' && r.url.includes('/bc/gui/sap/its/webgui'));
      expect(posts.length).toBeGreaterThanOrEqual(2);
      for (const r of posts) expect(r.postData).toBeUndefined();
      expect(network).not.toContain(token);
      expect(all).not.toContain('S_BUKRS=');
    } finally { await s.close(); }
  });
  it('returns a scrubbed trace of a real sign-in with no secret or session cookie in it', async () => {
    const policy = policyFor(portal);
    const s = await openSession({ endpoint: LOCAL, policy, masker, trace: true });
    try {
      await s.page.goto(`${portal.url}/acme/login`);
      const r = await runSteps({
        page: s.page, script: baselineScript(portal.url), policy, secrets: SECRETS, vars: {}, masker, defaultTimeoutMs: 3000,
        violations: s.violations, interrupts: await installInterrupts(s.page, []),
      }, SIGN_IN_STEPS);
      expect(r.ok).toBe(true);
      const sid = (await s.context.cookies()).find((c) => c.name === 'sid_acme')?.value as string;
      const zip = await stopTrace(s, { masker, policy });
      expect(zip).toBeDefined();
      expect(unzipSync(zip as Buffer)['trace.trace']).toBeDefined();
      const all = textOf(zip as Buffer);
      for (const needle of [SECRETS.password, SECRETS.username, sid]) expect(all).not.toContain(needle);
    } finally { await s.close(); }
  });
  it('the typed TOTP code (and the adjacent windows) is masked in the scrubbed trace', async () => {
    portal.setState({ mfa: 'totp' });
    const policy = policyFor(portal);
    // The run's masker: the same object the steps, the session and the trace scrubbing share.
    const runMasker = createMasker([SECRETS.username, SECRETS.password, SECRETS.totpSecret]);
    const s = await openSession({ endpoint: LOCAL, policy, masker: runMasker, trace: true });
    try {
      await s.page.goto(`${portal.url}/acme/login`);
      const r = await runSteps({
        page: s.page, script: baselineScript(portal.url), policy, secrets: SECRETS, vars: {}, masker: runMasker, defaultTimeoutMs: 3000,
        violations: s.violations, interrupts: await installInterrupts(s.page, []),
      }, SIGN_IN_STEPS);
      expect(r.ok).toBe(true);
      const now = Date.now();
      const codes = [...new Set([-60_000, -30_000, 0, 30_000].map((d) => totp(SECRETS.totpSecret as string, now + d)))];
      const zip = await stopTrace(s, { masker: runMasker, policy });
      const all = textOf(zip as Buffer);
      // The fill call's recorded value, and the code field's value in DOM snapshots.
      for (const code of codes) {
        expect(all, code).not.toContain(`"value":"${code}"`);
        expect(all, code).not.toMatch(new RegExp(`value="${code}"|"${code}"`));
      }
      expect(all).toContain('"value":"[secret]"');
      expect(runMasker.mask(`code ${codes[2]} typed`)).toBe('code [secret] typed');
    } finally { await s.close(); }
  });
  it('keeps the trace of a session that a policy violation closed', async () => {
    const s = await openSession({ endpoint: LOCAL, policy: policyFor(portal), masker, trace: true });
    try {
      await s.page.goto(`${portal.url}/acme/login`);
      await s.page.goto(`http://localhost:${portal.port}/acme/login`).catch(() => undefined);
      await expect.poll(() => s.closed).toBe(true);
      expect(s.closeReason).toBe('violation');
      const zip = await stopTrace(s, { masker, policy: policyFor(portal) });
      expect(zip?.length).toBeGreaterThan(100);
    } finally { await s.close(); }
  });
});
