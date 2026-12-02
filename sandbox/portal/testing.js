// Test helper: start the sandbox portal in-process on a free port with a throwaway state file.
// One call per process: the server and its state are module singletons.
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BULLETINS } from './notices.js';
import { LEDGER, LINE_ITEM_HEADER } from './erp.js';

export const SANDBOX = {
  username: 'summit-ops',
  password: 'demo-password',
  totpSecret: 'JBSWY3DPEHPK3PXP',
  // The two other partner accounts (server.js ACCOUNTS): each home page names its own partner. Only lakeside-ops asks for a code.
  accounts: {
    lakeside: { username: 'lakeside-ops', password: 'lakeside-password', totpSecret: 'LAKESIDE2345ABCD', name: 'Lakeside Trading', partner: 'LA-4410' },
    harbor: { username: 'harbor-ops', password: 'harbor-password', name: 'Harbor Goods', partner: 'HB-2290' },
  },
  // Sign-in MFA "Code by email" (mfa 'email'): every account's code mail, from one sender, to its own address.
  codeMail: {
    from: 'no-reply@acme-portal.example',
    subject: 'Your Acme Partner Portal sign-in code',
    to: { 'summit-ops': 'ops@summit-supply.example', 'lakeside-ops': 'ops@lakeside-trading.example', 'harbor-ops': 'ops@harbor-goods.example' },
    page: '/acme/verify-email',
  },
  bulletins: BULLETINS,
  erp: {
    header: LINE_ITEM_HEADER,
    company: '1000',
    from: '2026-09-01',
    to: '2026-09-30',
    rowsInSeptember1000: LEDGER.filter((r) => r.company === '1000' && r.postingDate >= '2026-09-01' && r.postingDate <= '2026-09-30').length,
    emptyFrom: '2026-12-01',
    emptyTo: '2026-12-31',
    idPattern: '19\\d{8}',
    webguiPath: '/sap/bc/gui/sap/its/webgui',
    fioriPath: '/sap/bc/ui2/flp',
    readPosts: (host) => [{ host, path: '/sap*/bc/gui/sap/its/webgui' }, { host, path: '/sap/opu/odata/sap/ZLINEITEMS_SRV/$batch' }],
  },
};

// opts.sap picks the look-alike ('light' by default), and opts.sapLogin how the realistic one signs in ('sap' by default, or
// 'sso' or 'sso2' for the identity provider). They set SANDBOX_SAP and SANDBOX_SAP_LOGIN for the process, which the server reads per request.
export async function startPortal(opts = {}) {
  process.env.SANDBOX_SAP = opts.sap === 'realistic' ? 'realistic' : 'light';
  process.env.SANDBOX_SAP_LOGIN = ['sso', 'sso2'].includes(opts.sapLogin) ? opts.sapLogin : 'sap';
  if (!process.env.STATE_FILE) process.env.STATE_FILE = join(mkdtempSync(join(tmpdir(), 'pw-sandbox-')), 'state.json');
  const mod = await import('./server.js');
  mod.resetState();
  await new Promise((resolve) => mod.server.listen(0, '127.0.0.1', resolve));
  const { port } = mod.server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    port,
    setState: (change) => mod.applyChange(change),
    reset: () => mod.resetState(),
    state: () => mod.currentState(),
    close: () => new Promise((resolve) => { mod.server.closeAllConnections(); mod.server.close(() => resolve()); }),
  };
}

/**
 * Test helper: a small SMTP server on loopback that keeps every mail it is given ({ from, to, data, at }), for the sample
 * site's code mails (set PORTAL_SMTP to its `address`). `codes(to)` lists the sign-in codes mailed to that address.
 */
export async function startMailbox() {
  const mails = [];
  const server = net.createServer((socket) => {
    let mail = {};
    let inData = false;
    let buffer = '';
    socket.write('220 test ESMTP\r\n');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          mail.data = buffer.slice(0, end);
          mail.at = Date.now();
          buffer = buffer.slice(end + 5);
          inData = false;
          mails.push(mail);
          mail = {};
          socket.write('250 OK queued\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        if (/^EHLO /i.test(line)) socket.write('250-test\r\n250 8BITMIME\r\n');
        else if (/^MAIL FROM:/i.test(line)) { mail.from = line.slice(10); socket.write('250 OK\r\n'); }
        else if (/^RCPT TO:/i.test(line)) { mail.to = line.slice(8); socket.write('250 OK\r\n'); }
        else if (/^DATA$/i.test(line)) { inData = true; socket.write('354 go on\r\n'); }
        else if (/^QUIT$/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('500 what\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${server.address().port}`,
    mails,
    codes: (to) => mails.filter((m) => m.to === `<${to}>`).map((m) => /sign-in code is (\d{6})\./.exec(m.data)?.[1]).filter(Boolean),
    close: () => new Promise((resolve) => { server.close(() => resolve()); }),
  };
}
