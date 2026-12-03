#!/usr/bin/env node
// A TLS front for tests: RPA Control speaks plain HTTP and is meant to sit behind a TLS proxy, and every client of it
// (the engine, the RPA node, the machines) accepts only https:// and wss://. This terminates TLS with a certificate the
// test made and pipes the bytes both ways to the plain address, so HTTP requests and WebSocket upgrades (and the
// WebSocket traffic after them) pass unchanged. It adds no header (no X-Forwarded-For): RPA Control sees the front's own
// address. Test-only: deploy/test/control-e2e.sh runs it in a container, and the Windows end-to-end test runs the same
// file. Node 22, no dependencies.
//
//   node deploy/test/tls-front.mjs --listen <host:port> --to <host:port> --cert <pem file> --key <pem file>
//
// --cert is the server certificate (its chain may follow it in the same file), --key its private key. Prints one
// "listening" line, then one line per TLS handshake that failed (its error code only). A bad argument or a file that is
// not a certificate and its key exits 2 with the reason; an address it cannot listen on exits 1.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createSecureContext, createServer } from 'node:tls';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node deploy/test/tls-front.mjs --listen <host:port> --to <host:port> --cert <pem file> --key <pem file>';

function usage(problem) {
  process.stderr.write(`tls-front: ${problem}\n${USAGE}\n`);
  process.exit(2);
}

/** host:port, the host a name, an IPv4 address or an IPv6 address in brackets, the port 1 to 65535. */
function address(flag, text) {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.-]+)):([0-9]{1,5})$/.exec(text);
  const port = m ? Number(m[3]) : Number.NaN;
  if (!m || port < 1 || port > 65535) usage(`${flag} must be <host>:<port> (an IPv6 host in brackets), with a port from 1 to 65535`);
  return { host: m[1] ?? m[2], port, shown: text };
}

function pem(flag, path) {
  try {
    return readFileSync(path);
  } catch (err) {
    return usage(`${flag}: the file could not be read (${err.code ?? 'error'})`);
  }
}

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2),
    options: { listen: { type: 'string' }, to: { type: 'string' }, cert: { type: 'string' }, key: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  }));
} catch (err) {
  usage(err.message);
}
for (const flag of ['listen', 'to', 'cert', 'key']) if (!values[flag]) usage(`--${flag} is required`);
const listen = address('--listen', values.listen);
const to = address('--to', values.to);
const cert = pem('--cert', values.cert);
const key = pem('--key', values.key);
try {
  // Refuses a file that is not PEM, and a key that does not belong to the certificate, before anything listens.
  createSecureContext({ cert, key });
} catch {
  usage('--cert and --key must be a PEM certificate and its private key');
}

const server = createServer({ cert, key, minVersion: 'TLSv1.2', allowHalfOpen: true }, (client) => {
  const upstream = connect({ host: to.host, port: to.port, allowHalfOpen: true });
  // A byte pipe: each side's end is passed on, and when either socket is gone both go.
  const both = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', both);
  upstream.on('error', both);
  client.on('close', both);
  upstream.on('close', both);
  client.pipe(upstream);
  upstream.pipe(client);
});
server.on('tlsClientError', (err) => process.stdout.write(`tls-front: a TLS handshake failed (${err.code ?? 'error'})\n`));
server.on('error', (err) => {
  process.stderr.write(`tls-front: cannot listen on ${listen.shown} (${err.code ?? err.message})\n`);
  process.exit(1);
});
server.listen(listen.port, listen.host, () => {
  process.stdout.write(`tls-front: listening on ${listen.shown} (TLS), passing each connection to ${to.shown}\n`);
});

const stop = () => {
  server.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
