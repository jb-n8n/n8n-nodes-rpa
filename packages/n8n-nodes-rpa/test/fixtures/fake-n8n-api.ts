import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import * as engine from 'n8n-rpa-engine';
import { afterEach } from 'vitest';
import { scriptSigningResult, stepVerifyResult } from '../../nodes/Playwright/credential-tests.js';

export const CLI = fileURLToPath(new URL('../../dist/setup.mjs', import.meta.url));
export const FAKE_TTY = fileURLToPath(new URL('./fake-tty.mjs', import.meta.url));
export const TEMPLATE = fileURLToPath(new URL('../../templates/import-and-approve-a-bot.json', import.meta.url));
// n8n 2.x API keys are JWTs whose subject is the user (PublicApiKeyService). The fake's: the owner's, and a key of
// another form (an older n8n's), which does not say whose it is.
export const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const PLAIN_KEY = 'n8n-api-key-0123456789-abcdefghij-KLMNOP';
export const API_KEY = [b64({ alg: 'HS256', typ: 'JWT' }), b64({ sub: 'u-owner', iss: 'n8n', aud: 'public-api' }), PLAIN_KEY].join('.');
// A key made with an expiry carries it (exp, seconds): 2026-12-01 00:00 UTC.
export const EXPIRING_KEY = [b64({ alg: 'HS256', typ: 'JWT' }), b64({ sub: 'u-owner', iss: 'n8n', aud: 'public-api', exp: 1796083200 }), PLAIN_KEY].join('.');
export const FINGERPRINT = 'AB'.repeat(32);
export const RUNNER_TOKEN = 'runner-token-ZYXWVUTSRQPONMLKJIHGFEDCBA-98765';
export const LINE = `rpa-runner://win-1.example.internal:8765/rpa/v1#token=${RUNNER_TOKEN}&fingerprint=${FINGERPRINT}`;
// The line of the same machine printed again, with the address n8n can reach (rpa connection -Address): made up.
export const NEW_TOKEN = 'made-up-new-runner-token';
export const NEW_LINE = `rpa-runner://rpa.example.com:8765/rpa/v1#token=${NEW_TOKEN}&fingerprint=${'CD'.repeat(32)}`;
export const BROWSER_TOKEN = 'browser-token-abcdefghijklmnopqrstuvwxyz-0123456789';
// The node's own test messages for an RPA Desktop Runner (the engine's runnerConnected and runnerUnreachable).
export const RUNNER_CONNECTED = 'Connected to the desktop runner (it has no Windows session to work in yet)';
export const RUNNER_UNREACHABLE = 'Could not connect to the desktop runner at wss://win-1.example.internal:8765/rpa/v1 (no answer within 60 s). Is it running, and is the port open?';
// The node's own test messages for an RPA Browser (credential-tests browserTestResult and the engine's refused token).
export const BROWSER_CONNECTED = 'Connected to the browser server (1.63)';
export const BROWSER_REFUSED = 'The browser server at wss://browser.example:3000/ refused the token. Check the Token in the RPA Browser credential.';
// The node's own test messages for RPA Control (control.ts checkRpaControl).
export const CONTROL_CONNECTED = 'Connected to RPA Control at https://rpa.example.com:443: it accepted the client key.';
export const CONTROL_REFUSED = 'RPA Control at https://rpa.example.com:443 refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another RPA Control.';
// The node's own test messages for RPA Queue (control.ts checkRpaControl, for the queue service).
export const QUEUE_CONNECTED = 'Connected to RPA Queue at https://queue.example.com:443: it accepted the client key.';
export const QUEUE_REFUSED = 'RPA Queue at https://queue.example.com:443 refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another RPA Queue.';
export const FIELDS: Record<string, string[]> = {
  rpaControlApi: ['about', 'url', 'clientKey', 'ca'],
  rpaQueueApi: ['about', 'url', 'clientKey', 'ca'],
  playwrightScriptSigningApi: ['keyType', 'ed25519Notice', 'notice', 'keyId', 'privateKey', 'secretKey'],
  rpaStepVerifyApi: ['about', 'keys', 'revokedVersions', 'legacySecretKey', 'legacyNotice'],
  rpaDesktopRunnerApi: ['about', 'connectionLine', 'url', 'token', 'fingerprint'],
  playwrightBrowserApi: ['notice', 'mode', 'wsUrl', 'token', 'fingerprint', 'privateNetwork', 'headless', 'slowMo'],
  httpBasicAuth: ['user', 'password'],
  playwrightSiteLoginApi: ['notice', 'loginUrl', 'username', 'password', 'totpSecret', 'navHosts', 'subresourceHosts', 'frameHosts', 'login', 'allowedSubmits', 'approversMayAllowRequests', 'readPosts'],
};

export interface Cred { id: string; name: string; type: string; data: Record<string, any>; projectId?: string; sharedWith?: string[] }
export interface Wf { id: string; name: string; active: boolean; versionId: string; activeVersionId?: string; nodes: any[]; connections: unknown; settings: unknown; projectId?: string; updatedAt?: string; isArchived?: boolean }
/** A Data Table and its rows, as n8n 2.45's public API lists them (GET /data-tables, GET /data-tables/{id}/rows). */
export interface Table { id: string; name: string; projectId?: string; rows: Record<string, unknown>[] }
export interface Options {
  teamName?: string; knowsNode?: boolean; echo?: 'credentials' | 'activate' | 'rpaControlApi' | 'rpaQueueApi'; credentials?: Cred[]; workflows?: Wf[]; patch?: boolean; ownership?: boolean;
  /** GET /users/{id}: false answers 403 (a key whose owner may not read users). */
  users?: boolean;
  /** POST /credentials/{id}/test: the node's own message, a failed test, or 403 (a key without credential:read). */
  test?: 'ok' | 'error' | 'forbidden';
  /** What a failed test says (default RUNNER_UNREACHABLE). */
  testMessage?: string;
  /** With test 'error': the test passes once the credential's Connection Line holds this text (a corrected line). */
  testOkWhen?: string;
  /** POST /credentials/{id}/test of an RPA Browser: the node's own message, or a refused token. */
  browserTest?: 'ok' | 'error';
  /** POST /credentials/{id}/test of RPA Control: the node's own message, or a refused key. */
  controlTest?: 'ok' | 'error';
  /** POST /credentials/{id}/test of RPA Queue: the node's own message, or a refused key. */
  queueTest?: 'ok' | 'error';
  /** DELETE /credentials/{id}: false answers 403 (a key without credential:delete). */
  deleteCredentials?: boolean;
  /** Workflows the API key cannot see (not listed), whose forms still hold their paths. */
  hiddenForms?: Wf[];
  /** GET and POST /projects: with n8n's projects licence, or a 403 as n8n answers without it. */
  projects?: 'licensed' | 'unlicensed';
  /** Team projects there before the run (with `projects: 'licensed'`). */
  teamProjects?: { id: string; name: string }[];
  /**
   * GET /projects/{id}/users: the members of each project (a project made through the API has its maker, the API key's
   * owner, as project:admin), or 'forbidden': a 403, as for a key without the scope user:list.
   */
  members?: Record<string, Member[]> | 'forbidden';
  /** The Data Tables the API key may read; without it n8n has no route for them (as before n8n's Data Table API). */
  dataTables?: Table[];
  /** Called with each request as it arrives, before it is answered: someone changing n8n while the run goes on. */
  onRequest?: (request: { method: string; path: string; body: string }, state: { workflows: Wf[]; credentials: Cred[] }) => void;
}
export type Member = { id: string; email: string; firstName?: string; lastName?: string; role: string };
const KEY_OWNER_MEMBER: Member = { id: 'u-owner', email: 'owner@example.com', firstName: 'O', lastName: 'Wner', role: 'project:admin' };

// The fake's projects, as n8n 2.45 describes them: two personal projects and a team project.
export const PROJECTS: Record<string, { id: string; name: string; type: string; creatorId: string | null }> = {
  'P-owner': { id: 'P-owner', name: 'Owner <owner@example.com>', type: 'personal', creatorId: 'u-owner' },
  'P-other': { id: 'P-other', name: 'Other <other@example.com>', type: 'personal', creatorId: 'u-other' },
  'P-team': { id: 'P-team', name: 'Ops', type: 'team', creatorId: 'u-other' },
};
export const HOME = 'P-owner'; // the owner's personal project: where a call without projectId puts things

/**
 * A fake n8n 2.45: the public API routes the command uses (two items a page, so lists page), the API key check, who owns
 * what (credential list items: shared[] { id, name, role }; workflow list items: shared[] { role, workflowId,
 * projectId }; GET /workflows/{id}: shared[].project { id, type, creatorId }; `ownership: false` leaves all of it out),
 * the form (401 without the login once its workflow is active), and a request log. `echo` makes a call fail with the
 * request body in its message, as a careless proxy or server might: every credential, the activation, or the Client Key
 * of an RPA Control or RPA Queue credential it is asked to create ('rpaControlApi', 'rpaQueueApi').
 */
export async function fakeN8n(o: Options = {}) {
  const own = o.ownership !== false;
  const state = {
    credentials: (o.credentials ?? []).map((c) => ({ projectId: HOME, ...c })) as Cred[],
    workflows: (o.workflows ?? []).map((w) => ({ projectId: HOME, ...w })) as Wf[],
    requests: [] as { method: string; path: string; body: string }[],
    projects: { ...PROJECTS, ...Object.fromEntries((o.teamProjects ?? []).map((p) => [p.id, { ...p, type: 'team', creatorId: 'u-other' }])) } as typeof PROJECTS,
    members: { ...(o.members === 'forbidden' ? {} : o.members) } as Record<string, Member[]>,
  };
  let n = 0;
  const server = createServer((req, res) => {
    // Decoded once at the end: a character split across two chunks of a large workflow stays whole.
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://fake');
      state.requests.push({ method: req.method ?? '', path: url.pathname, body });
      o.onRequest?.(state.requests.at(-1)!, state);
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      const form = /^\/form\/(.+)$/.exec(url.pathname);
      if (form) {
        // n8n 2.45's Form Trigger answers at its Form Path (Options → Form Path) when it has one, else at its webhook id.
        const trigger = state.workflows.filter((w) => w.active).flatMap((w) => w.nodes).find((x) => /\.formTrigger$/.test(x.type) && (x.parameters?.options?.path || x.webhookId) === form[1]);
        if (!trigger) return send(404, { message: 'not registered' });
        // n8n's sign-in: the browser goes to n8n's authorize page, then its sign-in. Basic Auth: 401.
        if (trigger.parameters?.authentication === 'n8nUserAuth') {
          res.writeHead(302, { location: `http://127.0.0.1/mcp-oauth/authorize?response_type=code&client_id=c1&redirect_uri=${encodeURIComponent(url.href)}` });
          return res.end();
        }
        return send(401, { message: 'Authorization is required!' });
      }
      if (![API_KEY, PLAIN_KEY, EXPIRING_KEY].includes(String(req.headers['x-n8n-api-key']))) return send(401, { message: "'X-N8N-API-KEY' header required" });
      const page = (items: unknown[]) => {
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 2);
        return { data: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? String(offset + limit) : null };
      };
      // n8n lists each project a credential is in: its owner, and those it is only shared into (credential:user).
      const credItem = ({ data: _d, projectId, sharedWith, ...c }: Cred) => ({
        ...c,
        ...(own ? { shared: [{ id: projectId, name: state.projects[projectId!]?.name, role: 'credential:owner' }, ...(sharedWith ?? []).map((p) => ({ id: p, name: state.projects[p]?.name, role: 'credential:user' }))] } : {}),
      });
      const project = (id: string) => (id === 'P-team' && o.teamName !== undefined ? { ...PROJECTS[id], name: o.teamName } : state.projects[id]);
      const wfItem = ({ projectId, ...w }: Wf, full = false) => ({
        ...w,
        ...(own ? { shared: [{ role: 'workflow:owner', workflowId: w.id, projectId, ...(full ? { project: project(projectId!) } : {}) }] } : {}),
      });
      const route = `${req.method} ${url.pathname}`;
      let m: RegExpExecArray | null;
      if ((m = /^GET \/api\/v1\/credentials\/schema\/(\w+)$/.exec(route))) {
        const fields = FIELDS[m[1]];
        if (!fields || (o.knowsNode === false && m[1] !== 'httpBasicAuth')) return send(404, { message: 'Not Found' });
        return send(200, { additionalProperties: false, type: 'object', properties: Object.fromEntries(fields.map((f) => [f, { type: 'string' }])), required: [] });
      }
      if ((m = /^GET \/api\/v1\/users\/([\w-]+)$/.exec(route))) {
        if (o.users === false) return send(403, { message: 'Forbidden' });
        return m[1] === 'u-owner' ? send(200, { id: 'u-owner', email: 'owner@example.com', firstName: 'O', lastName: 'Wner' }) : send(404, { message: 'Not Found' });
      }
      if (o.projects && (route === 'GET /api/v1/projects' || route === 'POST /api/v1/projects')) {
        // n8n 2.45 without the projects licence: 403 with FeatureNotLicensedError's message.
        if (o.projects === 'unlicensed') return send(403, { message: 'Your license does not allow for feat:projectRole:admin. To enable feat:projectRole:admin, please upgrade to a license that supports this feature.' });
        if (req.method === 'GET') return send(200, page(Object.values(state.projects)));
        const made = { id: `P-${++n}`, name: JSON.parse(body).name, type: 'team', creatorId: 'u-owner' };
        state.projects[made.id] = made;
        state.members[made.id] = [KEY_OWNER_MEMBER];
        return send(201, { ...made, role: 'project:admin' });
      }
      if (o.projects === 'licensed' && (m = /^GET \/api\/v1\/projects\/([\w-]+)\/users$/.exec(route))) {
        if (o.members === 'forbidden') return send(403, { message: 'Forbidden' });
        if (!state.projects[m[1]]) return send(404, { message: 'Not Found' });
        return send(200, page(state.members[m[1]] ?? []));
      }
      if (route === 'GET /api/v1/credentials') return send(200, page(state.credentials.map(credItem)));
      if (route === 'POST /api/v1/credentials') {
        const c = JSON.parse(body);
        if (o.echo === 'credentials') return send(400, { message: `request.body.data is not valid: ${body}` });
        // The Client Key first, so that it is within the part of the message the command shows.
        if ((o.echo === 'rpaControlApi' || o.echo === 'rpaQueueApi') && c.type === o.echo) return send(400, { message: `invalid clientKey: ${c.data?.clientKey}` });
        const created = { id: `c${++n}`, name: c.name, type: c.type, data: c.data, projectId: c.projectId ?? HOME };
        state.credentials.push(created);
        return send(200, { id: created.id, name: created.name, type: created.type });
      }
      if ((m = /^POST \/api\/v1\/credentials\/([\w-]+)\/test$/.exec(route))) {
        if (o.test === 'forbidden') return send(403, { message: 'Forbidden' });
        const tested = state.credentials.find((x) => x.id === m![1]);
        if (!tested) return send(404, { message: 'Not Found' });
        if (tested.type === 'rpaControlApi') {
          return send(200, o.controlTest === 'error' ? { status: 'Error', message: CONTROL_REFUSED } : { status: 'OK', message: CONTROL_CONNECTED });
        }
        if (tested.type === 'rpaQueueApi') {
          return send(200, o.queueTest === 'error' ? { status: 'Error', message: QUEUE_REFUSED } : { status: 'OK', message: QUEUE_CONNECTED });
        }
        if (tested.type === 'playwrightBrowserApi') {
          return send(200, o.browserTest === 'error' ? { status: 'Error', message: BROWSER_REFUSED } : { status: 'OK', message: BROWSER_CONNECTED });
        }
        // The node's own tests of the signing and verify credentials: one sentence, never the key.
        if (tested.type === 'playwrightScriptSigningApi') return send(200, scriptSigningResult(tested.data, engine));
        if (tested.type === 'rpaStepVerifyApi') return send(200, stepVerifyResult(tested.data, engine));
        const fixed = o.testOkWhen !== undefined && String(tested.data?.connectionLine ?? '').includes(o.testOkWhen);
        if (o.test === 'error' && !fixed) return send(200, { status: 'Error', message: o.testMessage ?? RUNNER_UNREACHABLE });
        return send(200, { status: 'OK', message: RUNNER_CONNECTED });
      }
      if ((m = /^DELETE \/api\/v1\/credentials\/([\w-]+)$/.exec(route))) {
        if (o.deleteCredentials === false) return send(403, { message: 'Forbidden' });
        const c = state.credentials.find((x) => x.id === m![1]);
        if (!c) return send(404, { message: 'Not Found' });
        state.credentials = state.credentials.filter((x) => x !== c);
        return send(200, { id: c.id, name: c.name, type: c.type });
      }
      if ((m = /^PATCH \/api\/v1\/credentials\/([\w-]+)$/.exec(route))) {
        if (o.patch === false) return send(405, { message: 'Method not allowed' });
        const c = state.credentials.find((x) => x.id === m![1]);
        if (!c) return send(404, { message: 'Not Found' });
        // isPartialData (n8n 2.45's public API): the data given is merged into what the credential has.
        const patch = JSON.parse(body);
        c.data = patch.isPartialData === true ? { ...c.data, ...patch.data } : patch.data;
        return send(200, { id: c.id, name: c.name, type: c.type });
      }
      if (o.dataTables && route === 'GET /api/v1/data-tables') return send(200, page(o.dataTables.map(({ rows: _rows, ...t }) => t)));
      if (o.dataTables && (m = /^GET \/api\/v1\/data-tables\/([\w-]+)\/rows$/.exec(route))) {
        const table = o.dataTables.find((t) => t.id === m![1]);
        return table ? send(200, page(table.rows)) : send(404, { message: 'Not Found' });
      }
      if (route === 'GET /api/v1/workflows') return send(200, page(state.workflows.map((w) => wfItem(w))));
      if (route === 'POST /api/v1/workflows') {
        const w = JSON.parse(body);
        const created: Wf = { id: `w${++n}`, active: false, versionId: `v-${n}`, ...w, projectId: w.projectId ?? HOME, updatedAt: new Date().toISOString() };
        state.workflows.push(created);
        return send(200, wfItem(created));
      }
      if ((m = /^(GET|PUT|DELETE) \/api\/v1\/workflows\/([\w-]+)$/.exec(route))) {
        const w = state.workflows.find((x) => x.id === m![2]);
        if (!w) return send(404, { message: 'Not Found' });
        if (m[1] === 'PUT') Object.assign(w, JSON.parse(body), { versionId: `v-${++n}` });
        // ?publishIfActive=true (n8n 2.45): a published workflow's new version is published at once.
        if (m[1] === 'PUT' && w.active && url.searchParams.get('publishIfActive') === 'true') w.activeVersionId = w.versionId;
        if (m[1] === 'DELETE') state.workflows = state.workflows.filter((x) => x !== w);
        return send(200, wfItem(w, true));
      }
      if ((m = /^POST \/api\/v1\/workflows\/([\w-]+)\/(activate|archive)$/.exec(route))) {
        if (o.echo === 'activate' && m[2] === 'activate') return send(400, { message: `could not activate: ${JSON.stringify(state.workflows[0])}` });
        const w = state.workflows.find((x) => x.id === m![1]);
        if (!w) return send(404, { message: 'Not Found' });
        // n8n refuses a form path an active workflow holds already, also one this key cannot see: n8n 2.45's public API
        // answers 409 with this message (seen on a real n8n).
        const pathOf = (x: Wf) => x.nodes.find((y) => /\.formTrigger$/.test(y.type))?.parameters?.options?.path;
        if (m[2] === 'activate' && pathOf(w) && [...state.workflows, ...(o.hiddenForms ?? [])].some((x) => x !== w && x.active && pathOf(x) === pathOf(w))) {
          return send(409, { message: 'There is a conflict with one of the webhooks.' });
        }
        if (m[2] === 'activate') w.active = true;
        return send(200, wfItem(w));
      }
      return send(404, { message: `no route ${route}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const posts = () => state.requests.filter((r) => r.method !== 'GET');
  return { url, state, posts, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export let open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()));
  open = [];
});
export async function n8n(o?: Options) {
  const s = await fakeN8n(o);
  open.push(s);
  return s;
}

/** Runs the command without a terminal (stdin closed): it never prompts. */
export function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env }, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}`, stdout });
    });
    child.stdin?.end();
  });
}

/** Runs the command as if at a terminal (test/fixtures/fake-tty.mjs), answering each prompt as it shows. */
export function runAtTerminal(args: string[], env: Record<string, string>, answers: [RegExp, string][]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', FAKE_TTY, CLI, ...args], { env: { PATH: process.env.PATH, ...env } });
    let out = '';
    const pending = [...answers];
    const onOutput = (chunk: Buffer) => {
      out += chunk.toString();
      if (pending.length && pending[0][0].test(out)) {
        child.stdin.write(`${pending.shift()![1]}\n`);
        // After the last answer the pipe is closed: a pipe read without echo (askHidden) keeps the process alive after it
        // pauses, which a terminal does not.
        if (!pending.length) child.stdin.end();
      }
    };
    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}
