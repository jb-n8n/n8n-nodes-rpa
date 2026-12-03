// The Sessions page: who is signed in to the console, the most recently active first, 100 to a page (name, the
// identity provider's subject, role, signed in, last used), search by the start of the name, filter by role. An admin
// ends every session of a person: for someone whose access was taken away at the identity provider, whose session
// would otherwise hold until it ends by itself (8 hours at most). It asks first, on a page that says how many sessions
// end; the person's next request goes to sign-in, where the identity provider decides again. Audit event
// console.sessions-end.
//
//   GET  /console/sessions              the list (viewer)
//   GET  /console/sessions/end?subject= the confirm page (admin)
//   POST /console/sessions/end          ends them (admin; the form's subject)
import { recordEvent } from '../../audit.mjs';
import { inTransaction } from '../../admin.mjs';
import { CONSOLE_ROLES } from '../../config.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, endUserSessions, hasRole, pageSessions, userSessions } from '../session.mjs';
import { PAGE_SIZE, counted, empty, filters, listQuery, notice, pager, postButton, problem, time } from './ui.mjs';

const BASE = '/console/sessions';
export const SESSION_ROLES = Object.freeze(CONSOLE_ROLES.map((r) => [r, `Role ${r}`]));
/** A subject as the sessions table holds it. */
const SUBJECT = /^[^\u0000-\u001f\u007f]{1,512}$/u; // eslint-disable-line no-control-regex

/** The list page's body. */
export function sessionsBody({ sessions, total, query, session }) {
  const canEnd = hasRole(session.role, CONSOLE_RIGHTS['sessions.end']);
  const rows = sessions.map((s) => html`<tr>
<th scope="row">${s.name}${s.current ? html` <span class="muted">(you, this session)</span>` : ''}</th><td><code>${s.subject}</code></td><td>${s.role}</td><td>${time(s.since)}</td><td>${time(s.lastUsed)}</td>
${canEnd ? html`<td class="actions"><a href="${BASE}/end?subject=${encodeURIComponent(s.subject)}">End this person's sessions<span class="visually-hidden"> (${s.name})</span></a></td>` : ''}
</tr>`);
  const filtered = query.prefix !== '' || query.state !== undefined;
  const table = sessions.length === 0
    ? empty(filtered, 'Nobody is signed in.', 'No session matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Console sessions that have not ended, the most recently used first${filtered ? ', matching the search' : ''}. A session ends after 30 minutes without a request, or 8 hours after sign-in.</caption>
<thead><tr><th scope="col">Name</th><th scope="col">Subject</th><th scope="col">Role</th><th scope="col">Signed in</th><th scope="col">Last used</th>${canEnd ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const note = canEnd ? '' : html`<p class="muted">You can look; ending a person's sessions needs the admin role.</p>`;
  return html`${filters({ action: BASE, prefix: query.prefix, state: query.state, states: SESSION_ROLES, label: 'Name starts with' })}${note}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix, state: query.state } })}`;
}

/** What ending a person's sessions does, exactly. */
export function sessionsConsequences({ name, subject, count, self }) {
  const what = count === 0
    ? html`<strong>${name}</strong> (subject <code>${subject}</code>) has no session now; ending them changes nothing.`
    : html`Ending the sessions of <strong>${name}</strong> (subject <code>${subject}</code>) signs them out of ${count} ${count === 1 ? 'session' : 'sessions'} at once: their next request goes to sign-in, where the identity provider decides again whether they may come in.`;
  return html`<p>${what}</p>${self ? html`<p><strong>This includes your own session: you are signed out too.</strong></p>` : ''}
<p>Do this when a person's access was taken away at the identity provider; until then their session would hold until it ends by itself (8 hours at most).</p>`;
}

/**
 * Registers the Sessions page and its action.
 * @param {{ route: Function, pool: any, log: any }} deps
 */
export function sessionPages({ route, pool, log }) {
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: CONSOLE_ROLES, text: true });
    if (query.problem) return ctx.page(400, 'Sessions', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all sessions</a></p>`), { current: BASE });
    const { total, sessions } = await pageSessions(pool, { prefix: query.prefix, role: query.state, limit: PAGE_SIZE, offset: query.offset, secret: ctx.secret });
    return ctx.page(200, counted('Sessions', total), sessionsBody({ sessions, total, query, session: ctx.session }), { current: BASE });
  });

  const badSubject = (ctx) => ctx.page(400, 'No such person', problem(html`<p>Name a person by their subject, from the list.</p><p><a href="${BASE}">Back to sessions</a></p>`), { current: BASE });

  route('GET', `${BASE}/end`, { role: CONSOLE_RIGHTS['sessions.end'] }, async (req, res, ctx) => {
    const subjects = ctx.query.getAll('subject');
    if (subjects.length !== 1 || !SUBJECT.test(subjects[0])) return badSubject(ctx);
    const subject = subjects[0];
    const { count, name } = await userSessions(pool, subject);
    return ctx.page(200, `End the sessions of ${name}?`, html`${sessionsConsequences({ name, subject, count, self: subject === ctx.session.subject })}
<div class="buttons">${postButton({ action: `${BASE}/end`, label: `End ${count === 1 ? 'the session' : 'the sessions'} of ${name}`, csrf: ctx.session.csrf, fields: { subject }, danger: true })}<a href="${BASE}">Cancel</a></div>`, { current: BASE });
  });

  route('POST', `${BASE}/end`, { role: CONSOLE_RIGHTS['sessions.end'] }, async (req, res, ctx) => {
    const subjects = ctx.form.getAll('subject');
    if (subjects.length !== 1 || !SUBJECT.test(subjects[0])) return badSubject(ctx);
    const subject = subjects[0];
    const me = ctx.session;
    const { ended, name } = await inTransaction(pool, async (client) => {
      const { name: theirs } = await userSessions(client, subject);
      const n = await endUserSessions(client, subject);
      await recordEvent(client, 'console.sessions-end', {
        actor: `user:${me.subject}`, user: { subject: me.subject, name: me.name, role: me.role }, via: 'console', target: { subject, name: theirs }, count: n, address: ctx.address,
      });
      return { ended: n, name: theirs };
    });
    log.info('console sessions ended', { count: ended });
    const self = subject === me.subject;
    return ctx.page(200, 'Sessions ended', notice(html`<p>${ended === 0 ? html`${name} had no session; nothing was ended.` : html`${ended} ${ended === 1 ? 'session' : 'sessions'} of ${name} ended: their next request goes to sign-in.`}</p>${self ? html`<p>Yours too: <a href="/console/login">sign in again</a>.</p>` : html`<p><a href="${BASE}">Back to sessions</a></p>`}`), { current: BASE });
  });
}
