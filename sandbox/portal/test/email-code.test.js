// Sign-in MFA "Code by email": the code mail goes over SMTP to PORTAL_SMTP (Mailpit in the compose stack), to each
// account's own address; only the newest code works. A small SMTP server here takes the mails.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { startMailbox, startPortal, SANDBOX } from '../testing.js';
import { mailServer, sendMail } from '../mail.js';
import { ACCOUNTS, CODE_MAIL_FROM, CODE_MAIL_SUBJECT } from '../server.js';

let portal;
let smtp;
before(async () => {
  smtp = await startMailbox();
  process.env.PORTAL_SMTP = smtp.address;
  portal = await startPortal();
});
after(async () => {
  await portal.close();
  await smtp.close();
  delete process.env.PORTAL_SMTP;
});
beforeEach(() => { portal.reset(); smtp.mails.length = 0; });

const form = (body) => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
async function signIn(username, password) {
  const res = await fetch(`${portal.url}/acme/login`, form({ username, password }));
  assert.equal(res.status, 302);
  return { cookie: res.headers.get('set-cookie').split(';')[0], location: res.headers.get('location') };
}
const page = async (cookie, path = SANDBOX.codeMail.page) => (await fetch(`${portal.url}${path}`, { headers: { cookie }, redirect: 'manual' })).text();
const post = (cookie, body) => fetch(`${portal.url}${SANDBOX.codeMail.page}`, { ...form(body), headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' } });
const codeIn = (mail) => /sign-in code is (\d{6})\./.exec(mail.data)?.[1];
const waitFor = async (check, ms = 3000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

test('the testing facts are the server\'s: sender, subject, an address per account', () => {
  assert.equal(SANDBOX.codeMail.from, CODE_MAIL_FROM);
  assert.equal(SANDBOX.codeMail.subject, CODE_MAIL_SUBJECT);
  assert.deepEqual(SANDBOX.codeMail.to, Object.fromEntries(Object.entries(ACCOUNTS).map(([u, a]) => [u, a.email])));
  assert.equal(new Set(Object.values(SANDBOX.codeMail.to)).size, 3);
});

test('PORTAL_SMTP is host:port, or nothing is sent', async () => {
  assert.deepEqual(mailServer('mailpit:1025'), { host: 'mailpit', port: 1025 });
  for (const bad of ['', 'mailpit', 'mailpit:0', 'mailpit:99999', 'http://mailpit:1025', 'a b:25']) assert.equal(mailServer(bad), undefined, bad);
  const set = process.env.PORTAL_SMTP;
  delete process.env.PORTAL_SMTP;
  try {
    await assert.rejects(sendMail({ from: 'a@b.example', to: 'c@d.example', subject: 's', text: 't' }), /no mail server is set \(PORTAL_SMTP\)/);
  } finally { process.env.PORTAL_SMTP = set; }
  // A header value cannot add a header, and an address must be one address.
  await assert.rejects(sendMail({ from: 'a@b.example', to: 'c@d.example>\r\nRCPT TO:<e@f.example', subject: 's', text: 't' }), /not a mail address/);
  await sendMail({ from: 'a@b.example', fromName: 'X', to: 'c@d.example', subject: 'one\r\nBcc: e@f.example', text: '.line\nend' });
  assert.equal(smtp.mails.length, 1);
  assert.match(smtp.mails[0].data, /^Subject: one Bcc: e@f\.example$/m);
  assert.doesNotMatch(smtp.mails[0].data, /^Bcc:/m);
  assert.match(smtp.mails[0].data, /^\.\.line$/m);
});

test('Code by email: every account goes to the code page, "Send me the code" mails it to the account\'s own address, and it signs in', async () => {
  portal.setState({ mfa: 'email' });
  for (const [username, password] of [[SANDBOX.username, SANDBOX.password], [SANDBOX.accounts.lakeside.username, SANDBOX.accounts.lakeside.password], [SANDBOX.accounts.harbor.username, SANDBOX.accounts.harbor.password]]) {
    smtp.mails.length = 0;
    const { cookie, location } = await signIn(username, password);
    assert.equal(location, '/acme/verify-email');
    const first = await page(cookie);
    assert.match(first, /Send me the code/);
    assert.doesNotMatch(first, /Code from the email/);
    assert.equal(smtp.mails.length, 0, 'nothing is sent before the click');
    const sent = await post(cookie, { action: 'send' });
    assert.equal(sent.headers.get('location'), '/acme/verify-email');
    assert.equal(smtp.mails.length, 1);
    const [mail] = smtp.mails;
    assert.equal(mail.to, `<${SANDBOX.codeMail.to[username]}>`);
    assert.equal(mail.from, `<${SANDBOX.codeMail.from}>`);
    assert.match(mail.data, new RegExp(`^Subject: ${SANDBOX.codeMail.subject}$`, 'm'));
    assert.match(mail.data, new RegExp(`^Hello ${username},$`, 'm'));
    const codePage = await page(cookie);
    assert.match(codePage, /<label for="email-code">Code from the email<\/label>/);
    assert.match(codePage, /Send me the code/);
    const ok = await post(cookie, { action: 'verify', code: codeIn(mail) });
    assert.equal(ok.headers.get('location'), '/acme/home');
    assert.match(await page(cookie, '/acme/home'), new RegExp(ACCOUNTS[username].name));
  }
  assert.equal(portal.state().codeMails, 3);
  assert.equal(portal.state().emailCodeAccepts, 3);
  assert.equal(portal.state().emailCodeRejects, 0);
});

test('only the newest code works: a new "Send me the code" makes the code before it wrong, and a wrong code is counted', async () => {
  portal.setState({ mfa: 'email' });
  const { cookie } = await signIn(SANDBOX.username, SANDBOX.password);
  await post(cookie, { action: 'send' });
  await post(cookie, { action: 'send' });
  const [old, fresh] = smtp.mails.map(codeIn);
  if (old !== fresh) {
    const wrong = await post(cookie, { action: 'verify', code: old });
    assert.equal(wrong.headers.get('location'), '/acme/verify-email?error=1');
    assert.match(await page(cookie, '/acme/verify-email?error=1'), /That code is not valid/);
    assert.equal(portal.state().emailCodeRejects, 1);
  }
  assert.equal((await post(cookie, { action: 'verify', code: fresh })).headers.get('location'), '/acme/home');
});

test('without the release\'s Code by email, nothing changes: summit-ops signs in without a code, lakeside-ops on its authenticator page', async () => {
  assert.equal((await signIn(SANDBOX.username, SANDBOX.password)).location, '/acme/home');
  assert.equal((await signIn(SANDBOX.accounts.lakeside.username, SANDBOX.accounts.lakeside.password)).location, '/acme/mfa');
  const anon = await fetch(`${portal.url}/acme/verify-email`, { redirect: 'manual' });
  assert.equal(anon.headers.get('location'), '/acme/login');
});

test('a mail server that cannot be reached: the page says so, and no code is set', async () => {
  portal.setState({ mfa: 'email' });
  const { cookie } = await signIn(SANDBOX.username, SANDBOX.password);
  process.env.PORTAL_SMTP = '127.0.0.1:1';
  try {
    const res = await post(cookie, { action: 'send' });
    assert.equal(res.headers.get('location'), '/acme/verify-email?mail=failed');
    const html = await page(cookie, '/acme/verify-email?mail=failed');
    assert.match(html, /The code mail could not be sent/);
    assert.doesNotMatch(html, /Code from the email/);
  } finally {
    process.env.PORTAL_SMTP = smtp.address;
  }
});

test('test hooks: emailTwice sends two mails with a code each, only the second works', async () => {
  portal.setState({ mfa: 'email', emailTwice: true });
  const { cookie } = await signIn(SANDBOX.username, SANDBOX.password);
  await post(cookie, { action: 'send' });
  assert.equal(smtp.mails.length, 2, 'both are sent before the code page shows');
  assert.ok(smtp.mails.every((m) => m.to === `<${SANDBOX.codeMail.to['summit-ops']}>`));
  const [first, second] = smtp.mails.map(codeIn);
  assert.notEqual(first, second);
  assert.equal((await post(cookie, { action: 'verify', code: first })).headers.get('location'), '/acme/verify-email?error=1');
  assert.equal((await post(cookie, { action: 'verify', code: second })).headers.get('location'), '/acme/home');
  assert.equal(portal.state().codeMails, 2);
});

test('test hooks: lateMail sends the previous account\'s code mail again before this one\'s; emailDelayMs holds this one back', async () => {
  portal.setState({ mfa: 'email', lateMail: true });
  const summit = await signIn(SANDBOX.username, SANDBOX.password);
  await post(summit.cookie, { action: 'send' });
  assert.equal(smtp.mails.length, 1, 'no account asked before: no late mail');
  portal.setState({ mfa: 'email', lateMail: true, emailDelayMs: 300 });
  const lakeside = await signIn(SANDBOX.accounts.lakeside.username, SANDBOX.accounts.lakeside.password);
  await post(lakeside.cookie, { action: 'send' });
  assert.equal(smtp.mails.length, 2, 'the late mail is sent at once');
  assert.equal(smtp.mails[1].to, `<${SANDBOX.codeMail.to['summit-ops']}>`);
  assert.equal(codeIn(smtp.mails[1]), codeIn(smtp.mails[0]));
  assert.match(await page(lakeside.cookie), /Code from the email/, 'the code page shows before the delayed mail is sent');
  await waitFor(() => smtp.mails.length === 3);
  assert.equal(smtp.mails[2].to, `<${SANDBOX.codeMail.to['lakeside-ops']}>`);
  // The late summit-ops code does not work for lakeside-ops.
  assert.equal((await post(lakeside.cookie, { action: 'verify', code: codeIn(smtp.mails[1]) })).headers.get('location'), '/acme/verify-email?error=1');
  assert.equal((await post(lakeside.cookie, { action: 'verify', code: codeIn(smtp.mails[2]) })).headers.get('location'), '/acme/home');
  assert.deepEqual([portal.state().codeMails, portal.state().lateCodeMails], [2, 1]);
});

test('the hooks refuse values out of range', () => {
  assert.throws(() => portal.setState({ emailDelayMs: -1 }), /emailDelayMs must be a whole number from 0 to 60000/);
  assert.throws(() => portal.setState({ emailDelayMs: 60001 }), /emailDelayMs/);
  assert.throws(() => portal.setState({ mfa: 'pigeon' }), /mfa must be one of: none, totp, sms, email/);
});
