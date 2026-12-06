// The console's HTML: escaping, the page frame and the one stylesheet. Every value written into a page goes through
// html`` (or escapeHtml), which escapes it for an element or a quoted attribute and shows control and bidirectional
// formatting characters as U+FFFD, so a machine, pool, bot or user name can neither add markup nor reorder the text
// around it. Pages have no script and no style attribute: the look is the one stylesheet's alone, which every page
// carries in its head (there is no stylesheet route, so nothing of the console answers without a session but its
// sign-in). The Content-Security-Policy allows that one stylesheet by its SHA-256 (STYLE_SOURCE) and no other style and
// no script, and a state is always written as a word, never shown by a colour only.
import { createHash } from 'node:crypto';
import { IMAGE_ROLE } from '../role.mjs';

const RAW = Symbol('html');
/** Text already safe for HTML (made by html``). */
const safe = (text) => ({ [RAW]: text });
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
// C0 and C1 controls, the bidirectional marks (LRM, RLM, ALM), embeddings, overrides and isolates. Written as escapes:
// no such character is in this file itself.
// eslint-disable-next-line no-control-regex
const UNSHOWN = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{200e}\u{200f}\u{61c}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
/** U+FFFD, the replacement character, shown in place of each of them. */
const REPLACEMENT = String.fromCodePoint(0xfffd);
/** Text escaped for an HTML element or a quoted attribute. */
export const escapeHtml = (text) => String(text).replace(UNSHOWN, REPLACEMENT).replace(/[&<>"']/g, (c) => ESCAPES[c]);
function render(v) {
  if (v === undefined || v === null || v === false) return '';
  if (Array.isArray(v)) return v.map(render).join('');
  if (typeof v === 'object' && Object.hasOwn(v, RAW)) return v[RAW];
  return escapeHtml(v);
}
/** The text of what html`` made (or of any value, escaped). */
export const htmlText = render;
/** A template tag: every value is escaped, except what html`` made (so templates nest). */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1];
  });
  return safe(out);
}

/** The console's sections, in the order of the navigation. */
export const SECTIONS = Object.freeze([
  { path: '/console/machines', label: 'Machines' },
  { path: '/console/tokens', label: 'Enrollment tokens' },
  { path: '/console/client-keys', label: 'Client keys' },
  { path: '/console/queues', label: 'Queues' },
  { path: '/console/sessions', label: 'Sessions' },
]);

/** The sections of the machine side, not in the navigation of RPA Queue. */
export const MACHINE_SECTIONS = Object.freeze(['/console/machines', '/console/tokens']);
/** The Queues section, not in the navigation of an RPA Control that holds no work queue. */
export const QUEUES_SECTION = '/console/queues';

/**
 * A whole page, its title and header naming the product (role.mjs). With `session` ({ name, role, csrf }) the header has
 * the navigation (`current`: the section's path, marked aria-current) and a sign-out button. machines: false leaves the
 * machine side's sections out of it; queues: false leaves the Queues section out.
 */
export function renderPage(title, body, { session, current, machines = true, queues = true, product = IMAGE_ROLE.product } = {}) {
  const sections = SECTIONS.filter((s) => (machines || !MACHINE_SECTIONS.includes(s.path)) && (queues || s.path !== QUEUES_SECTION));
  const nav = session
    ? html`<nav aria-label="Console"><ul>${sections.map((s) => html`<li><a href="${s.path}"${s.path === current ? html` aria-current="page"` : ''}>${s.label}</a></li>`)}</ul></nav>
<form class="who" method="post" action="/console/logout"><span>${session.name} (${session.role})</span> <input type="hidden" name="csrf" value="${session.csrf}"><button type="submit">Sign out</button></form>`
    : '';
  return render(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - ${product}</title>
<style>${safe(STYLESHEET)}</style>
</head>
<body>
<header><a class="home" href="/console">${product}</a>${nav}</header>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`);
}

/** The one stylesheet, in the head of every page (renderPage). */
export const STYLESHEET = `body{font-family:system-ui,sans-serif;margin:0;color:#1d1d1f;background:#f6f6f7;line-height:1.4}
header{background:#1d1d1f;color:#fff;padding:.5rem 1.5rem;display:flex;flex-wrap:wrap;align-items:center;gap:1rem 2rem}
header a{color:#fff}
.home{font-weight:700;text-decoration:none}
nav ul{list-style:none;display:flex;flex-wrap:wrap;gap:1.25rem;margin:0;padding:0}
nav a[aria-current=page]{font-weight:700;text-decoration-thickness:3px}
.who{margin-left:auto;display:flex;align-items:center;gap:.5rem}
main{max-width:76rem;margin:1.5rem auto;padding:0 1.5rem}
h1{font-size:1.6rem;margin:.5rem 0 1rem}
h2{font-size:1.2rem;margin:1.5rem 0 .5rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.5rem 1rem}
dt{font-weight:600}
a{color:#0b57d0}
a:focus,button:focus,input:focus,select:focus{outline:3px solid #0b57d0;outline-offset:2px}
button{font:inherit;padding:.35rem .9rem;cursor:pointer;border:1px solid #6b6b70;border-radius:4px;background:#fff;color:#1d1d1f}
button.danger{border-color:#a50e0e;color:#a50e0e}
input,select{font:inherit;padding:.3rem .4rem;border:1px solid #6b6b70;border-radius:4px;background:#fff}
label{font-weight:600;margin-right:.25rem}
form.filters,form.make{display:flex;flex-wrap:wrap;align-items:flex-end;gap:.75rem 1.25rem;margin:0 0 1rem}
form.filters div,form.make div{display:flex;flex-direction:column;gap:.2rem}
form.make input[type=checkbox]{align-self:flex-start;width:1.1rem;height:1.1rem;margin:.3rem 0}
form.filters input,form.filters select,form.filters button{box-sizing:border-box;height:2.25rem;padding-top:0;padding-bottom:0}
form.inline{display:inline;margin:0}
.buttons{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1.25rem;margin:1rem 0}
td.actions>:is(a,form)+:is(a,form){margin-left:1rem}
.scroll{overflow-x:auto;max-width:100%;position:relative}
table{border-collapse:collapse;width:100%;background:#fff}
caption{text-align:left;padding:.5rem 0;color:#4a4a4f}
th,td{text-align:left;vertical-align:top;padding:.45rem .6rem;border-bottom:1px solid #d9d9de}
th{background:#ececf0}
td.actions{white-space:nowrap}
.state{font-weight:600}
.state.bad{color:#a50e0e}
.state.wait{color:#7a4b00}
.state.good{color:#0d652d}
.muted{color:#5f5f66}
.notice{border:1px solid #0d652d;background:#e6f4ea;padding:.75rem 1rem;margin:0 0 1rem}
.problem{border:1px solid #a50e0e;background:#fce8e6;padding:.75rem 1rem;margin:0 0 1rem}
.secret{font-family:ui-monospace,monospace;font-size:1rem;word-break:break-all;background:#fff;border:2px solid #1d1d1f;padding:.75rem;display:block;margin:.5rem 0 1rem}
.pager{display:flex;gap:1.5rem;align-items:center;margin:1rem 0}
.empty{background:#fff;border:1px dashed #9a9aa0;padding:1.25rem}
ul.values{margin:0;padding-left:1.1rem}ul.values li{margin:.15rem 0}
ul.choices{list-style:none;margin:1rem 0;padding:0}ul.choices li{display:flex;flex-wrap:wrap;align-items:baseline;gap:.5rem 1rem;margin:0 0 1rem}ul.choices form{flex:0 0 11rem}ul.choices form button{width:100%}ul.choices span{flex:1 1 20rem}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
`;

/** The stylesheet as the Content-Security-Policy's style-src names it: its SHA-256, the only style a page may have. */
export const STYLE_SOURCE = `'sha256-${createHash('sha256').update(STYLESHEET, 'utf8').digest('base64')}'`;
