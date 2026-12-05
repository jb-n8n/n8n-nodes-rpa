// The Enrollment tokens page: the tokens, newest first, 100 to a page (id, pool, uses left, expiry, who made it;
// never a token), search by the start of the pool's name, filter active or ended; an admin makes a token (the same
// limits as the command line: tokens.mjs) or ends one. Both actions are admin.mjs makeToken and revokeToken, as the
// admin API's.
//
// A new token is shown once, in the body of the POST's answer only (Cache-Control: no-store, as every console
// answer): never in a redirect, a URL, a cookie, a log line, an audit event or the session row. The form carries a
// form id that the POST spends in the transaction that makes the token (session.mjs spendFormId), so sending the same
// form again (a reload of the answer, the back button, a second click) makes no second token and shows nothing.
//
//   GET  /console/tokens               the list, and the form to make one (viewer; the form for an admin)
//   POST /console/tokens               makes a token (admin)
//   POST /console/tokens/<id>/revoke   ends a token at once (admin)
import { consoleActor, makeToken, revokeToken } from '../../admin.mjs';
import { CONTROL_LIMITS } from '../../../protocol/limits.mjs';
import { foldSql, prefixPattern } from '../../names.mjs';
import { TOKEN_DEFAULTS, TOKEN_ENDED_SQL, TokenRequestError } from '../../tokens.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole, newFormId, spendFormId } from '../session.mjs';
import { PAGE_SIZE, counted, empty, filters, listQuery, notice, pager, postButton, problem, time } from './ui.mjs';
import { ROLES } from '../../role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;

const BASE = '/console/tokens';
export const TOKEN_STATES = Object.freeze([
  ['active', 'Active'],
  ['ended', 'Ended (used up, ended or expired)'],
]);
const REVOKE_PATH = /^\/console\/tokens\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/;

/** One page of the tokens, newest first, and how many match: { total, tokens }. */
export async function pageTokens(db, { prefix = '', state, limit, offset }) {
  const where = [];
  const values = [];
  if (prefix !== '') {
    values.push(prefixPattern(prefix));
    where.push(`${foldSql('pool')} LIKE $${values.length} ESCAPE '\\'`);
  }
  if (state === 'active') where.push(`NOT ${TOKEN_ENDED_SQL}`);
  if (state === 'ended') where.push(TOKEN_ENDED_SQL);
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const count = await db.query(`SELECT count(*)::int AS n FROM tokens ${filter}`, values);
  const { rows } = await db.query(
    `SELECT id, pool, uses_left, created_at, expires_at, created_by, ${TOKEN_ENDED_SQL} AS ended FROM tokens ${filter}
      ORDER BY created_at DESC, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  return {
    total: count.rows[0].n,
    tokens: rows.map((r) => ({ id: r.id, pool: r.pool, usesLeft: r.uses_left, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(), createdBy: r.created_by, ended: r.ended })),
  };
}

/** A token's state in words. */
export function tokenState(t, nowMs = Date.now()) {
  if (!t.ended) return { word: 'Active', tone: 'good' };
  if (t.usesLeft === 0) return { word: 'Ended (no use left)', tone: 'bad' };
  if (Date.parse(t.expiresAt) <= nowMs) return { word: 'Expired', tone: 'bad' };
  return { word: 'Ended', tone: 'bad' };
}

/** The form that makes a token: values as sent (after a refusal), a new form id each time it is shown. */
export function tokenForm({ csrf, values = {} }) {
  const maxUses = CONTROL_LIMITS.enrollmentTokenMaxUses;
  const maxHours = CONTROL_LIMITS.enrollmentTokenMaxHours;
  return html`<h2 id="make">Make an enrollment token</h2>
<p>A machine of the pool enrolls with it once per use. It is shown once, right after it is made.</p>
<form class="make" method="post" action="${BASE}" aria-labelledby="make">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="once" value="${newFormId()}">
<div><label for="pool">Pool</label><input id="pool" name="pool" required maxlength="63" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" value="${values.pool ?? ''}" aria-describedby="pool-help"><span id="pool-help" class="muted">A to Z, digits, . _ - (for example finance)</span></div>
<div><label for="uses">Uses</label><input id="uses" name="uses" type="number" min="1" max="${maxUses}" required value="${values.uses ?? TOKEN_DEFAULTS.uses}" aria-describedby="uses-help"><span id="uses-help" class="muted">1 to ${maxUses} machines</span></div>
<div><label for="hours">Valid for (hours)</label><input id="hours" name="hours" type="number" min="1" max="${maxHours}" required value="${values.hours ?? TOKEN_DEFAULTS.hours}" aria-describedby="hours-help"><span id="hours-help" class="muted">1 to ${maxHours} hours</span></div>
<div><button type="submit">Make token</button></div>
</form>`;
}

/** The list page's body. */
export function tokensBody({ tokens, total, query, session, nowMs = Date.now() }) {
  const canChange = hasRole(session.role, CONSOLE_RIGHTS['tokens.create']);
  const rows = tokens.map((t) => {
    const s = tokenState(t, nowMs);
    return html`<tr>
<th scope="row"><code>${t.id}</code></th><td>${t.pool}</td><td>${t.usesLeft}</td><td>${time(t.expiresAt)}</td><td>${time(t.createdAt)}<br><span class="muted">by ${t.createdBy}</span></td>
<td><span class="state ${s.tone}">${s.word}</span></td>
${canChange ? html`<td class="actions">${t.ended ? html`<span class="muted">none</span>` : postButton({ action: `${BASE}/${t.id}/revoke`, label: html`End<span class="visually-hidden"> the token for pool ${t.pool}</span>`, csrf: session.csrf })}</td>` : ''}
</tr>`;
  });
  const filtered = query.prefix !== '' || query.state !== undefined;
  const table = tokens.length === 0
    ? empty(filtered, 'There are no enrollment tokens yet.', 'No token matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Enrollment tokens, newest first${filtered ? ', matching the search' : ''}. A token itself is never shown here.</caption>
<thead><tr><th scope="col">ID</th><th scope="col">Pool</th><th scope="col">Uses left</th><th scope="col">Expires</th><th scope="col">Made</th><th scope="col">State</th>${canChange ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const make = canChange ? tokenForm({ csrf: session.csrf }) : html`<p class="muted">You can look; making and ending tokens needs the admin role.</p>`;
  return html`${make}<h2>Tokens</h2>${filters({ action: BASE, prefix: query.prefix, state: query.state, states: TOKEN_STATES, label: 'Pool starts with' })}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix, state: query.state } })}`;
}

/** A form's whole number as the request takes it: the number when it is digits, else the text (refused by the check). */
const whole = (text) => (text === null || text === '' ? undefined : /^[0-9]{1,6}$/.test(text) ? Number(text) : text);

/** The page that shows a new token, this once. */
export function tokenShown(made) {
  return html`${notice(html`<p>The enrollment token for pool <strong>${made.pool}</strong> is made: ${made.uses} ${made.uses === 1 ? 'use' : 'uses'}, until ${time(made.expiresAt)}.</p>`)}
<p><strong>Copy it now: it is shown this once.</strong> ${PRODUCT} keeps only its hash, so nobody can show it again. If you lose it, end it on the list and make a new one.</p>
<p><label for="token">Enrollment token</label><output id="token" class="secret">${made.token}</output></p>
<p>Give it to the RPA runner's installer on the machines of pool ${made.pool} (its enrollment token). Do not put it in a ticket or a chat.</p>
<p><a href="${BASE}">Back to enrollment tokens</a></p>`;
}

/**
 * Registers the Enrollment tokens page and its actions.
 * @param {{ route: Function, pool: any, log: any, now: () => number }} deps
 */
export function tokenPages({ route, pool, log, now }) {
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: TOKEN_STATES.map(([v]) => v) });
    if (query.problem) return ctx.page(400, 'Enrollment tokens', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all tokens</a></p>`), { current: BASE });
    const { total, tokens } = await pageTokens(pool, { prefix: query.prefix, state: query.state, limit: PAGE_SIZE, offset: query.offset });
    return ctx.page(200, counted('Enrollment tokens', total), tokensBody({ tokens, total, query, session: ctx.session, nowMs: now() }), { current: BASE });
  });

  route('POST', BASE, { role: CONSOLE_RIGHTS['tokens.create'] }, async (req, res, ctx) => {
    const f = ctx.form;
    const request = { pool: f.get('pool') ?? '', uses: whole(f.get('uses')), hours: whole(f.get('hours')) };
    let made;
    try {
      made = await makeToken({ db: pool, log }, request, consoleActor(ctx.session), { guard: (client) => spendFormId(client, ctx.secret, f.get('once')) });
    } catch (err) {
      if (!(err instanceof TokenRequestError)) throw err;
      return ctx.page(400, 'The token was not made', html`${problem(html`<p>${err.message} Nothing was made.</p>`)}${tokenForm({ csrf: ctx.session.csrf, values: { pool: f.get('pool'), uses: f.get('uses'), hours: f.get('hours') } })}<p><a href="${BASE}">Back to enrollment tokens</a></p>`, { current: BASE });
    }
    if (made.error) {
      return ctx.page(409, 'This form was sent already', problem(html`<p>This form made its token already (the page was reloaded, or the button pressed twice), so no other token was made. The token was shown once, then; ${PRODUCT} cannot show it again.</p><p>If you did not copy it, end it on the list and make a new one.</p><p><a href="${BASE}">Back to enrollment tokens</a></p>`), { current: BASE });
    }
    return ctx.page(201, 'Enrollment token made', tokenShown(made), { current: BASE });
  });

  route('POST', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['tokens.revoke'] }, async (req, res, ctx) => {
    const m = REVOKE_PATH.exec(ctx.path);
    const result = m ? await revokeToken({ db: pool }, m[1], consoleActor(ctx.session)) : { error: 'not_found' };
    if (result.error) return ctx.page(404, 'No such token', problem(html`<p>There is no enrollment token with this id.</p><p><a href="${BASE}">Back to enrollment tokens</a></p>`), { current: BASE });
    const text = result.changed ? html`The token for pool ${result.pool} is ended: no machine can enroll with it any more.` : html`The token for pool ${result.pool} had ended already; nothing was changed.`;
    return ctx.page(200, 'Token ended', notice(html`<p>${text}</p><p><a href="${BASE}">Back to enrollment tokens</a></p>`), { current: BASE });
  });
}
