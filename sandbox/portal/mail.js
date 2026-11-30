// The sample site's outgoing mail: its sign-in code mails, sent over plain SMTP to the mail server PORTAL_SMTP names
// (host:port; in the compose stack Mailpit, mailpit:1025). No dependencies, no authentication, no TLS: a test mail
// server on the stack's own network only. Without PORTAL_SMTP nothing is sent.
import net from 'node:net';
import { randomBytes } from 'node:crypto';

const TIMEOUT_MS = 10_000;

/** The mail server from PORTAL_SMTP, read at each send: { host, port }, or undefined when it is not set or not host:port. */
export function mailServer(value = process.env.PORTAL_SMTP) {
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(String(value ?? '').trim());
  return m && Number(m[2]) > 0 && Number(m[2]) < 65536 ? { host: m[1], port: Number(m[2]) } : undefined;
}

/** A header value on one line: no line breaks, so nothing can add a header. */
const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ');
/** An address as SMTP takes it: no brackets, spaces or line breaks. */
const address = (v) => {
  const a = String(v);
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(a)) throw new Error(`not a mail address: ${oneLine(a).slice(0, 80)}`);
  return a;
};

/**
 * Sends one plain-text mail. Resolves when the server took it (250 after DATA); rejects with the server's answer, on a
 * closed connection, or after TIMEOUT_MS. `fromName` is the From line's display name.
 */
export async function sendMail({ from, fromName, to, subject, text }, server = mailServer()) {
  if (!server) throw new Error('no mail server is set (PORTAL_SMTP)');
  const sender = address(from);
  const recipient = address(to);
  const domain = sender.split('@')[1];
  const body = String(text).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
  const message = [
    `From: "${oneLine(fromName ?? '').replace(/"/g, '')}" <${sender}>`,
    `To: <${recipient}>`,
    `Subject: ${oneLine(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');
  // What to send after each answer, and the answer code it must have.
  const script = [
    [220, `EHLO ${domain}`],
    [250, `MAIL FROM:<${sender}>`],
    [250, `RCPT TO:<${recipient}>`],
    [250, 'DATA'],
    [354, `${message}\r\n.`],
    [250, 'QUIT'],
  ];
  return new Promise((resolve, reject) => {
    const socket = net.connect(server.port, server.host);
    let buffer = '';
    let step = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err); else resolve();
    };
    socket.setTimeout(TIMEOUT_MS, () => finish(new Error('the mail server did not answer in time')));
    socket.on('error', (err) => finish(new Error(`the mail server could not be reached: ${err.code ?? err.message}`)));
    socket.on('close', () => finish(step >= script.length ? undefined : new Error('the mail server closed the connection')));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      // One answer ends with a line "NNN text" (a "NNN-text" line has more to come).
      for (;;) {
        const end = buffer.search(/^\d{3} [^\n]*\n/m);
        if (end === -1) return;
        const line = /^\d{3} [^\n]*\n/m.exec(buffer.slice(end))[0];
        buffer = buffer.slice(end + line.length);
        if (step >= script.length) return finish();
        const [want, next] = script[step];
        if (Number(line.slice(0, 3)) !== want) return finish(new Error(`the mail server answered ${oneLine(line).trim().slice(0, 120)}`));
        step++;
        socket.write(`${next}\r\n`);
      }
    });
  });
}
