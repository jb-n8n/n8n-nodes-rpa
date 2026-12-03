// The Client keys page: the keys n8n uses to reach RPA Control, newest first, 100 to a page (name, id, pools, queues,
// when made and by whom, expiry, state; never a key), search by the start of the name, filter by state. An admin makes
// a key or revokes one; both are admin.mjs makeClientKey and revokeClientKey, as the admin API's. RPA Control does not
// record when a key was last used, so the page does not show it.
//
// A new key is shown once, in the body of the POST's answer only, as a new token is (tokens.mjs says how, and how a
// form sent twice makes nothing). Revoking asks first, on a page that says how many connections it closes.
//
// Rotation (two valid values per key) is not here yet: its button belongs in keyActions(), calling the admin.mjs
// function the admin API's rotate calls.
//
//   GET  /console/client-keys               the list, and the form to make one (viewer; the form for an admin)
//   POST /console/client-keys               makes a key (admin)
//   GET  /console/client-keys/<id>/revoke   the confirm page (admin)
//   POST /console/client-keys/<id>/revoke   revokes it (admin)
import { BadRequest, consoleActor, makeClientKey, MAX_KEY_SCOPE, revokeClientKey } from '../../admin.mjs';
import { foldSql, prefixPattern } from '../../names.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole, newFormId, spendFormId } from '../session.mjs';
import { PAGE_SIZE, counted, empty, filters, listQuery, notice, pager, postButton, problem, time } from './ui.mjs';

const BASE = '/console/client-keys';
export const KEY_STATES = Object.freeze([
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['revoked', 'Revoked'],
]);
const KEY_PATH = /^\/console\/client-keys\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/;
const STATE_SQL = {
  active: 'revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())',
  expired: 'revoked_at IS NULL AND expires_at <= now()',
  revoked: 'revoked_at IS NOT NULL',
};
const COLUMNS = 'id, name, pools, queues, created_at, expires_at, revoked_at, created_by';
const keyOf = (r) => ({
  id: r.id, name: r.name, pools: r.pools, queues: r.queues, createdAt: r.created_at.toISOString(), createdBy: r.created_by,
  expiresAt: r.expires_at?.toISOString() ?? null, revokedAt: r.revoked_at?.toISOString() ?? null,
});

/** One page of the client keys, newest first, and how many match: { total, keys }. */
export async function pageKeys(db, { prefix = '', state, limit, offset }) {
  const where = [];
  const values = [];
  if (prefix !== '') {
    values.push(prefixPattern(prefix));
    where.push(`${foldSql('name')} LIKE $${values.length} ESCAPE '\\'`);
  }
  if (state !== undefined) where.push(STATE_SQL[state]);
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const count = await db.query(`SELECT count(*)::int AS n FROM client_keys ${filter}`, values);
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM client_keys ${filter} ORDER BY created_at DESC, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  return { total: count.rows[0].n, keys: rows.map(keyOf) };
}

/** One client key by id, or undefined. */
export async function findKey(db, id) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM client_keys WHERE id = $1`, [id]);
  return rows[0] && keyOf(rows[0]);
}

/** A key's state in words. */
export function keyState(k, nowMs = Date.now()) {
  if (k.revokedAt !== null) return { word: 'Revoked', tone: 'bad', since: k.revokedAt };
  if (k.expiresAt !== null && Date.parse(k.expiresAt) <= nowMs) return { word: 'Expired', tone: 'bad', since: k.expiresAt };
  return { word: 'Active', tone: 'good' };
}

const list = (names) => (names.length === 0 ? html`<span class="muted">none</span>` : names.join(', '));

/** The actions on one key a role may take (revoke today; rotation joins here). */
function keyActions(k, session, nowMs) {
  if (!hasRole(session.role, CONSOLE_RIGHTS['client-keys.revoke']) || keyState(k, nowMs).word !== 'Active') return html`<span class="muted">none</span>`;
  return html`<a href="${BASE}/${k.id}/revoke">Revoke<span class="visually-hidden"> ${k.name}</span></a>`;
}

/** The form that makes a key: values as sent (after a refusal), a new form id each time it is shown. */
export function keyForm({ csrf, values = {} }) {
  return html`<h2 id="make">Make a client key</h2>
<p>n8n's RPA Control credential holds it. It reaches only the pools and queues you name, and is shown once, right after it is made.</p>
<form class="make" method="post" action="${BASE}" aria-labelledby="make">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="once" value="${newFormId()}">
<div><label for="name">Name</label><input id="name" name="name" required maxlength="63" value="${values.name ?? 'n8n'}" aria-describedby="name-help"><span id="name-help" class="muted">For you: which n8n it is for</span></div>
<div><label for="pools">Pools</label><input id="pools" name="pools" maxlength="4096" value="${values.pools ?? ''}" aria-describedby="pools-help"><span id="pools-help" class="muted">Comma-separated, for example finance, hr</span></div>
<div><label for="queues">Queues</label><input id="queues" name="queues" maxlength="4096" value="${values.queues ?? ''}" aria-describedby="queues-help"><span id="queues-help" class="muted">Comma-separated; may be empty</span></div>
<div><label for="expires">Expires on</label><input id="expires" name="expires" type="date" value="${values.expires ?? ''}" aria-describedby="expires-help"><span id="expires-help" class="muted">Optional; at 00:00 UTC that day</span></div>
<div><button type="submit">Make key</button></div>
</form>`;
}

/** The list page's body. */
export function keysBody({ keys, total, query, session, nowMs = Date.now() }) {
  const canChange = hasRole(session.role, CONSOLE_RIGHTS['client-keys.create']);
  const rows = keys.map((k) => {
    const s = keyState(k, nowMs);
    return html`<tr>
<th scope="row">${k.name}</th><td><code>${k.id}</code></td><td>${list(k.pools)}</td><td>${list(k.queues)}</td>
<td>${time(k.createdAt)}<br><span class="muted">by ${k.createdBy}</span></td><td>${k.expiresAt === null ? html`<span class="muted">no expiry</span>` : time(k.expiresAt)}</td>
<td><span class="state ${s.tone}">${s.word}</span>${s.since && s.word === 'Revoked' ? html`<br><span class="muted">${time(s.since)}</span>` : ''}</td>
${canChange ? html`<td class="actions">${keyActions(k, session, nowMs)}</td>` : ''}
</tr>`;
  });
  const filtered = query.prefix !== '' || query.state !== undefined;
  const table = keys.length === 0
    ? empty(filtered, 'There are no client keys yet. n8n needs one to run desktop bots through RPA Control.', 'No client key matches this search.', total)
    : html`<table>
<caption>Client keys, newest first${filtered ? ', matching the search' : ''}. A key itself is never shown here.</caption>
<thead><tr><th scope="col">Name</th><th scope="col">ID</th><th scope="col">Pools</th><th scope="col">Queues</th><th scope="col">Made</th><th scope="col">Expires</th><th scope="col">State</th>${canChange ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table>`;
  const make = canChange ? keyForm({ csrf: session.csrf }) : html`<p class="muted">You can look; making and revoking client keys needs the admin role.</p>`;
  return html`${make}<h2>Keys</h2>${filters({ action: BASE, prefix: query.prefix, state: query.state, states: KEY_STATES, label: 'Name starts with' })}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix, state: query.state } })}`;
}

/** A comma-separated list of names from a form field: [] when empty. Checked by makeClientKey. */
const namesOf = (text) => (text === null || text.trim() === '' ? [] : text.split(',').map((s) => s.trim()).slice(0, MAX_KEY_SCOPE + 1));

/** The page that shows a new key, this once. */
export function keyShown(made) {
  return html`${notice(html`<p>The client key <strong>${made.name}</strong> is made, for pools ${list(made.pools)} and queues ${list(made.queues)}${made.expiresAt ? html`, until ${time(made.expiresAt)}` : ''}.</p>`)}
<p><strong>Copy it now: it is shown this once.</strong> RPA Control keeps only its hash, so nobody can show it again. If you lose it, revoke it and make a new one.</p>
<p><label for="key">Client key</label><output id="key" class="secret">${made.clientKey}</output></p>
<p>Paste it into n8n's RPA Control credential (the key and the one address it belongs to). Do not put it in a ticket or a chat.</p>
<p><a href="${BASE}">Back to client keys</a></p>`;
}

/** What revoking a key does, exactly. */
export function keyConsequences(k, connections) {
  const now = connections === 0
    ? html`It has no connection to RPA Control now, so none is closed.`
    : html`It has ${connections} ${connections === 1 ? 'connection' : 'connections'} to RPA Control now (runs waiting for a machine and runs in progress): ${connections === 1 ? 'it is' : 'they are'} closed, and n8n gets an unknown outcome for a run in progress.`;
  return html`<p>Revoking <strong>${k.name}</strong> (<code>${k.id}</code>) turns it off at once and for good: every n8n credential that holds it stops reaching RPA Control. ${now}</p>
<p>To go on, make a new key and put it in n8n's RPA Control credential.</p>`;
}

/**
 * Registers the Client keys page and its actions.
 * @param {{ route: Function, pool: any, config: any, log: any, workerLeg: any, now: () => number }} deps
 */
export function keyPages({ route, pool, config, log, workerLeg, now }) {
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: KEY_STATES.map(([v]) => v) });
    if (query.problem) return ctx.page(400, 'Client keys', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all client keys</a></p>`), { current: BASE });
    const { total, keys } = await pageKeys(pool, { prefix: query.prefix, state: query.state, limit: PAGE_SIZE, offset: query.offset });
    return ctx.page(200, counted('Client keys', total), keysBody({ keys, total, query, session: ctx.session, nowMs: now() }), { current: BASE });
  });

  route('POST', BASE, { role: CONSOLE_RIGHTS['client-keys.create'] }, async (req, res, ctx) => {
    const f = ctx.form;
    const expires = f.get('expires') ?? '';
    const request = {
      name: f.get('name') ?? '',
      pools: namesOf(f.get('pools')),
      queues: namesOf(f.get('queues')),
      ...(expires === '' ? {} : { expiresAt: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(expires) ? `${expires}T00:00:00.000Z` : expires }),
    };
    let made;
    try {
      made = await makeClientKey({ db: pool, config, log, now }, request, consoleActor(ctx.session), { guard: (client) => spendFormId(client, ctx.secret, f.get('once')) });
    } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      const message = err.field === 'expiresAt' ? 'The expiry must be a day after today.' : err.message;
      return ctx.page(400, 'The key was not made', html`${problem(html`<p>${message} Nothing was made.</p>`)}${keyForm({ csrf: ctx.session.csrf, values: { name: f.get('name'), pools: f.get('pools'), queues: f.get('queues'), expires } })}<p><a href="${BASE}">Back to client keys</a></p>`, { current: BASE });
    }
    if (made.error) {
      return ctx.page(409, 'This form was sent already', problem(html`<p>This form made its key already (the page was reloaded, or the button pressed twice), so no other key was made. The key was shown once, then; RPA Control cannot show it again.</p><p>If you did not copy it, revoke it on the list and make a new one.</p><p><a href="${BASE}">Back to client keys</a></p>`), { current: BASE });
    }
    return ctx.page(201, 'Client key made', keyShown(made), { current: BASE });
  });

  const notFound = (ctx) => ctx.page(404, 'No such client key', problem(html`<p>There is no client key with this id.</p><p><a href="${BASE}">Back to client keys</a></p>`), { current: BASE });

  route('GET', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['client-keys.revoke'] }, async (req, res, ctx) => {
    const m = KEY_PATH.exec(ctx.path);
    const k = m ? await findKey(pool, m[1]) : undefined;
    if (k === undefined) return notFound(ctx);
    if (k.revokedAt !== null) return ctx.page(409, `Revoke ${k.name}?`, problem(html`<p>${k.name} is revoked already; there is nothing to do.</p><p><a href="${BASE}">Back to client keys</a></p>`), { current: BASE });
    return ctx.page(200, `Revoke ${k.name}?`, html`${keyConsequences(k, workerLeg.connectionsOfKey(k.id))}
<p>${postButton({ action: `${BASE}/${k.id}/revoke`, label: `Revoke ${k.name}`, csrf: ctx.session.csrf, danger: true })} <a href="${BASE}">Cancel</a></p>`, { current: BASE });
  });

  route('POST', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['client-keys.revoke'] }, async (req, res, ctx) => {
    const m = KEY_PATH.exec(ctx.path);
    const result = m ? await revokeClientKey({ db: pool, workerLeg, log }, m[1], consoleActor(ctx.session)) : { error: 'not_found' };
    if (result.error) return notFound(ctx);
    return ctx.page(200, 'Client key revoked', notice(html`<p>${result.key.name} is revoked since ${time(result.key.revokedAt)}${result.ended > 0 ? html`; ${result.ended} ${result.ended === 1 ? 'connection was' : 'connections were'} closed` : ''}.</p><p><a href="${BASE}">Back to client keys</a></p>`), { current: BASE });
  });
}
