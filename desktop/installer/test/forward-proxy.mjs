#!/usr/bin/env node
// A forward proxy for the Windows scenario through RPA Control (Invoke-CiControlScenario.ps1): CONNECT only, with
// Basic sign-in, as a company's proxy asks it. A CONNECT without the user name and password of --users is answered
// 407 with Proxy-Authenticate: Basic; one to a target that is not --allow is answered 403; anything but CONNECT 405.
// An allowed, signed-in CONNECT is answered 200 and the bytes go both ways unchanged, so the TLS inside is between the
// client and RPA Control. Test-only. Node 22, no dependencies.
//
//   node desktop/installer/test/forward-proxy.mjs --listen <host:port> --allow <host:port> --users <file> --log <file>
//
// --users is a file with the user name on its first line and the password on its second, read again for each CONNECT,
// so that a test can change the proxy's password as a company does while the proxy runs. Appends to --log (opened
// for each line, so that the test can read it at any time) one "listening" line, then one line per CONNECT: its target
// and what it was answered ("tunnel", "407 no credentials", "407 wrong credentials", "403 not allowed"). No line ever
// holds a header's value. A bad argument exits 2 with the reason; an
// address it cannot listen on exits 1.
import { appendFileSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node desktop/installer/test/forward-proxy.mjs --listen <host:port> --allow <host:port> --users <file> --log <file>';

function usage(problem) {
  process.stderr.write(`forward-proxy: ${problem}\n${USAGE}\n`);
  process.exit(2);
}

/** host:port, the host a name or an IPv4 address, the port 1 to 65535. */
function address(flag, text) {
  const m = /^([A-Za-z0-9.-]+):([0-9]{1,5})$/.exec(text);
  const port = m ? Number(m[2]) : Number.NaN;
  if (!m || port < 1 || port > 65535) usage(`${flag} must be <host>:<port>, with a port from 1 to 65535`);
  return { host: m[1], port, shown: text };
}

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2),
    options: { listen: { type: 'string' }, allow: { type: 'string' }, users: { type: 'string' }, log: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  }));
} catch (err) {
  usage(err.message);
}
for (const flag of ['listen', 'allow', 'users', 'log']) if (!values[flag]) usage(`--${flag} is required`);
const say = (line) => appendFileSync(values.log, `${line}\n`);
const listen = address('--listen', values.listen);
const allow = address('--allow', values.allow);
/** The Proxy-Authorization header --users makes now, or undefined when the file cannot be read or holds no user. */
function expectedNow() {
  try {
    const [user, password] = readFileSync(values.users, 'utf8').replace(/^﻿/, '').split(/\r?\n/);
    if (!user || !password) return undefined;
    return Buffer.from(`Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`, 'utf8');
  } catch {
    return undefined;
  }
}
if (expectedNow() === undefined) usage('--users must be a file with the user name on its first line and the password on its second');

/** Whether the Proxy-Authorization header is the one --users makes now, compared in constant time. */
function signedIn(given) {
  const expected = expectedNow();
  if (given === undefined || expected === undefined) return false;
  const bytes = Buffer.from(given.trim(), 'utf8');
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

const answer = (socket, status, extra = '') => socket.end(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);

const server = createServer((socket) => {
  socket.on('error', () => socket.destroy());
  let head = Buffer.alloc(0);
  const onData = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) {
      if (head.length > 16384) socket.destroy();
      return;
    }
    socket.off('data', onData);
    const rest = head.subarray(end + 4);
    const lines = head.subarray(0, end).toString('latin1').split('\r\n');
    const [method, target] = lines[0].split(' ');
    if (method !== 'CONNECT') return answer(socket, '405 Method Not Allowed');
    const auth = lines.slice(1).find((l) => /^proxy-authorization:/i.test(l));
    if (!signedIn(auth?.slice(auth.indexOf(':') + 1))) {
      say(`CONNECT ${target}: 407 ${auth === undefined ? 'no credentials' : 'wrong credentials'}`);
      return answer(socket, '407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="rpa-ci"\r\n');
    }
    if (target !== allow.shown) {
      say(`CONNECT ${target}: 403 not allowed`);
      return answer(socket, '403 Forbidden');
    }
    let open = false;
    const upstream = connect(allow.port, allow.host, () => {
      open = true;
      say(`CONNECT ${target}: tunnel`);
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (rest.length > 0) upstream.write(rest);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => {
      if (!open && !socket.destroyed) answer(socket, '502 Bad Gateway');
      else socket.destroy();
    });
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  };
  socket.on('data', onData);
});
server.on('error', (err) => {
  process.stderr.write(`forward-proxy: cannot listen on ${listen.shown} (${err.code ?? 'error'})\n`);
  process.exit(1);
});
server.listen(listen.port, listen.host, () => say(`forward-proxy: listening on ${listen.shown}, tunnels to ${allow.shown} only`));
