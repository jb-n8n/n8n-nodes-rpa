// A small stock site for the many-logins repair tests: one Site Login per run, each login works for its own account
// (its code is in every address), an export page whose three type boxes are ticked when it opens, a renamed export
// button and an export that moves into a disclosure menu (the release switches), and a one-time file address per export.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PortalPolicy, Script, Step } from '../src/types.js';

export interface StockLogin { username: string; password: string; account: string; code: string }
export const STOCK_LOGINS: StockLogin[] = [
  { username: 'north-ops', password: 'north-pass-1', account: 'Northfield Cars', code: 'NF-4101' },
  { username: 'south-ops', password: 'south-pass-2', account: 'Southgate Autos', code: 'SG-4202' },
];
const ROWS = [['S-1', 'Roadster', 'New'], ['S-2', 'Tourer', 'Demo'], ['S-3', 'Wagon', 'Used'], ['S-4', 'Coupe', 'New']];
const HEADER = 'Stock No,Model,Type';

export interface StockState { exportButton: 'Export file' | 'Download report'; exportsNav: 'top' | 'menu' }
const BASELINE: StockState = { exportButton: 'Export file', exportsNav: 'top' };

export interface StockPortal {
  url: string;
  host: string;
  setState(s: Partial<StockState>): void;
  reset(): void;
  close(): Promise<void>;
}

const page = (title: string, body: string, nav = '') =>
  `<!doctype html><html><head><title>${title}</title></head><body>${nav}<main>${body}</main></body></html>`;

export async function startStockPortal(): Promise<StockPortal> {
  let state: StockState = { ...BASELINE };
  const sessions = new Map<string, StockLogin>();
  const files = new Map<string, { csv: string; name: string; user: string }>();
  const send = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    if (p === '/login' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const who = STOCK_LOGINS.find((l) => l.username === f.get('username') && l.password === f.get('password'));
      if (!who) return send(res, 303, '', { Location: '/login?error=1' });
      const sid = randomBytes(8).toString('hex');
      sessions.set(sid, who);
      return send(res, 303, '', { Location: '/home', 'Set-Cookie': `sid=${sid}; Path=/; HttpOnly` });
    }
    if (p === '/login') {
      const err = url.searchParams.get('error') ? '<p id="login-error">Wrong username or password.</p>' : '';
      return send(res, 200, page('Sign in', `<h1>Sign in</h1>${err}<form method="post" action="/login">
        <label for="u">Username</label><input id="u" name="username"><label for="p">Password</label><input id="p" name="password" type="password">
        <button type="submit">Sign in</button></form>`));
    }
    const sid = /(?:^|;\s*)sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
    const who = sid ? sessions.get(sid) : undefined;
    if (!who) return send(res, 303, '', { Location: '/login' });
    if (p === '/home') return send(res, 200, page('Home', `<h1>Welcome</h1><p><a href="/account/${who.code}">Login as ${who.account}</a></p>`));
    const m = /^\/account\/([A-Z]{2}-\d{4})(\/.*)?$/.exec(p);
    if (!m || m[1] !== who.code) return send(res, 404, page('Not found', '<h1>Not found</h1>'));
    const code = m[1];
    const rest = m[2] ?? '';
    const nav = state.exportsNav === 'top'
      ? `<nav><a href="/account/${code}">Dashboard</a><a href="/account/${code}/exports">Exports</a></nav>`
      : `<nav><a href="/account/${code}">Dashboard</a><details><summary>Reports</summary><a href="/account/${code}/sales">Sales summary</a><a href="/account/${code}/exports">Stock exports</a></details></nav>`;
    if (rest === '') return send(res, 200, page('Dashboard', `<h1>${who.account}</h1><p>${ROWS.length} vehicles in stock.</p>`, nav));
    if (rest === '/sales') return send(res, 200, page('Sales summary', '<h1>Sales summary</h1><p>Nothing to export here.</p>', nav));
    if (rest === '/exports') {
      return send(res, 200, page('Exports', `<h1>Exports</h1><form method="get" action="/account/${code}/export">
        <label><input type="checkbox" id="type-new" name="new" value="1" checked> New</label>
        <label><input type="checkbox" id="type-demo" name="demo" value="1" checked> Demo</label>
        <label><input type="checkbox" id="type-used" name="used" value="1" checked> Used</label>
        <button id="export" type="submit">${state.exportButton}</button></form>`, nav));
    }
    if (rest === '/export') {
      const want = ['new', 'demo', 'used'].filter((k) => url.searchParams.get(k));
      const rows = ROWS.filter((r) => want.includes(r[2].toLowerCase()));
      const token = randomBytes(9).toString('hex');
      files.set(token, { csv: `${[HEADER, ...rows.map((r) => r.join(','))].join('\n')}\n`, name: `stock-${code}.csv`, user: who.username });
      return send(res, 200, page('Your file', `<h1>Your file is ready</h1><p><a id="download" href="/account/${code}/files/${token}.csv">Click here to download</a></p>`, nav));
    }
    const f = /^\/files\/([0-9a-f]{18})\.csv$/.exec(rest);
    const file = f ? files.get(f[1]) : undefined;
    if (file && file.user === who.username) {
      return send(res, 200, file.csv, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file.name}"` });
    }
    return send(res, 404, page('Not found', '<h1>Not found</h1>', nav));
  };
  const server = createServer((req, res) => { handle(req, res).catch(() => send(res, 500, 'error')); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}`, host,
    setState(s) { state = { ...state, ...s }; },
    reset() { state = { ...BASELINE }; sessions.clear(); files.clear(); },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export function stockPolicy(portal: StockPortal): PortalPolicy {
  return {
    startUrl: `${portal.url}/login`, navHosts: [portal.host], subresourceHosts: [],
    login: [{ host: portal.host, path: '/login' }], allowedSubmits: [], allowPrivateNetwork: true,
  };
}

/** The approved steps: sign in, open this login's account (a variable), tick the three boxes, export, download. */
export function stockSteps(portal: StockPortal): Script {
  const tick = (name: string): Step => ({ intent: `Tick ${name}`, check: { field: { role: 'checkbox', name, exact: true }, checked: true } });
  return {
    name: 'stock', version: 1, startUrl: `${portal.url}/login`,
    steps: [
      { intent: 'Sign in', signIn: { username: { label: 'Username' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } },
      { intent: 'Check sign-in worked', detect: { name: 'afterLogin', checks: { logged_in: { text: 'Welcome' }, login_failed: { css: '#login-error' } }, require: 'logged_in' } },
      { intent: "Open this login's account", click: { role: 'link', name: 'Login as {{var.account}}', exact: true } },
      { intent: 'Open Exports', click: { role: 'link', name: 'Exports', exact: true } },
      tick('New'), tick('Demo'), tick('Used'),
      { intent: 'Export the stock file', click: { role: 'button', name: 'Export file', exact: true } },
      { intent: 'Download the stock file', download: { trigger: { role: 'link', name: 'Click here to download', exact: true }, check: { name: '^stock-.*\\.csv$', minBytes: 10 } } },
    ],
  };
}
export const stockSecrets = (l: StockLogin) => ({ username: l.username, password: l.password });
export const stockVars = (l: StockLogin) => ({ account: l.account });
export const STOCK_HEADER = HEADER;
export const STOCK_ROWS = ROWS.length;
