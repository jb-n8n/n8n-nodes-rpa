// The Client keys page: the keys n8n uses to reach RPA Control, newest first, 100 to a page (name, id, pools, queues,
// when made and by whom, its values, state; never a key), search by the start of the name, filter by state. An audit key
// shows "audit events only" for its pools; a read-only key its pools, marked read-only. A key has
// one value or two (client-keys.mjs): each is listed with its id, when it was made, its expiry and its open connections.
// RPA Control does not record when a key was last used, so the page does not show it; the open connections of a value
// say whether n8n still uses it.
//
// Actions, all admin, all client-keys.mjs as the admin API's (`control key create | rotate | revoke`):
//   - make a key;
//   - add a second value to a key with one, so n8n can move to it with no downtime (`key rotate`);
//   - end one value of a key with two (`key revoke --value`); the only value of a key cannot be ended on its own:
//     the page says to end the key instead;
//   - end the key with all its values (`key revoke`).
// A new key or value is shown once, in the body of the POST's answer only, as a new token is (tokens.mjs says how, and
// how a form sent twice makes nothing: the form id is spent in the same transaction). Ending a value or a key asks
// first, on a page that says how many connections it closes; they are closed after the commit (admin.mjs
// endClientKeyConnections, as the admin API closes them).
//
//   GET  /console/client-keys                                   the list, and the form to make one (viewer; the form for an admin)
//   POST /console/client-keys                                   makes a key (admin)
//   GET  /console/client-keys/<id>/rotate                       the form to add a second value (admin)
//   POST /console/client-keys/<id>/rotate                       adds it (admin)
//   GET  /console/client-keys/<id>/values/<value id>/revoke     the confirm page (admin)
//   POST /console/client-keys/<id>/values/<value id>/revoke     ends the value (admin)
//   GET  /console/client-keys/<id>/revoke                       the confirm page (admin)
//   POST /console/client-keys/<id>/revoke                       ends the key (admin)
//
// RPA Queue (no machine side) has no Pools field and no Read-only key box in the form, refuses a key that names pools or
// is read-only (client-keys.mjs machines_off), and shows no open connection for any value. RPA Control (no work queues)
// has no Queues field and no Queues column, and refuses a key that names queues (client-keys.mjs queues_off).
import { consoleActor, endClientKeyConnections } from '../../admin.mjs';
import {
  boundClientKey, ClientKeyError, ClientKeyRequestError, createClientKey, findClientKey, MAX_KEY_SCOPE, pageClientKeys,
  revokeClientKey, revokeClientKeyValue, rotateClientKey,
} from '../../client-keys.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole, newFormId, spendFormId } from '../session.mjs';
import { PAGE_SIZE, counted, empty, filters, listQuery, notice, pager, postButton, problem, time } from './ui.mjs';
import { IMAGE_ROLE } from '../../role.mjs';

const BASE = '/console/client-keys';

/**
 * client-keys.mjs's refusals in the console's words: the admin API and the command line revoke and rotate, the console
 * ends and adds a second value (its buttons say so).
 */
const REFUSALS = Object.freeze({
  not_found: 'There is no such client key, or no such value of it (a value ended before is gone).',
  key_revoked: 'This client key is ended: make a new one.',
  two_values: 'This key has two values already: use End this value on the one n8n no longer uses, then Add a second value again.',
  last_value: 'This is the only value of this key: to turn the key off, end the key itself.',
  key_expired: 'This key has expired: give the new value an expiry date of its own, or make a new key.',
});
const refusal = (err) => REFUSALS[err.code] ?? err.message;
export const KEY_STATES = Object.freeze([
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['revoked', 'Ended'],
]);
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_PATH = new RegExp(`^/console/client-keys/(${ID})/(?:(revoke|rotate)|values/(${ID})/revoke)$`);

/** The action a path under /console/client-keys/ names: { id, action: revoke | rotate | revoke-value, valueId? } or undefined. */
function keyPath(path) {
  const m = KEY_PATH.exec(path);
  if (!m) return undefined;
  return m[3] !== undefined ? { id: m[1], action: 'revoke-value', valueId: m[3] } : { id: m[1], action: m[2] };
}

/** A key's state in words: ended, expired (every value past its expiry) or active. */
export function keyState(k) {
  if (k.revokedAt !== null) return { word: 'Ended', tone: 'bad', since: k.revokedAt };
  if (k.values.every((v) => v.expired)) return { word: 'Expired', tone: 'bad' };
  return { word: 'Active', tone: 'good' };
}

const list = (names) => (names.length === 0 ? html`<span class="muted">none</span>` : names.join(', '));
/** "the old value" / "the new value" for a key with two, as `control key list` calls them; "its value" for one. */
const valueName = (k, i) => (k.values.length === 1 ? 'its value' : i === 0 ? 'the old value' : 'the new value');
const connectionsText = (n) => (n === 0 ? 'no open connection' : `${n} open ${n === 1 ? 'connection' : 'connections'}`);

/** The values of a key, for the list: each with its id, when it was made, its expiry and its open connections. */
function valuesCell(k, connections, session, nowMs) {
  const canEnd = hasRole(session.role, CONSOLE_RIGHTS['client-keys.revoke-value']) && keyState(k, nowMs).word !== 'Ended' && k.values.length === 2;
  const items = k.values.map((v, i) => html`<li>${k.values.length === 2 ? html`<strong>${i === 0 ? 'Old' : 'New'}</strong> ` : ''}<code>${v.id}</code>, made ${time(v.createdAt)}, ${v.expiresAt === null ? 'no expiry' : html`${v.expired ? 'expired' : 'expires'} ${time(v.expiresAt)}`}; ${connectionsText(connections(v.id))}${canEnd ? html` <a href="${BASE}/${k.id}/values/${v.id}/revoke">End this value<span class="visually-hidden"> (${valueName(k, i)} of ${k.name})</span></a>` : ''}</li>`);
  return html`<ul class="values">${items}</ul>`;
}

/** The actions on one key a role may take. */
function keyActions(k, session, nowMs) {
  if (!hasRole(session.role, CONSOLE_RIGHTS['client-keys.revoke']) || keyState(k, nowMs).word === 'Ended') return html`<span class="muted">none</span>`;
  const rotate = k.values.length === 1 && hasRole(session.role, CONSOLE_RIGHTS['client-keys.rotate'])
    ? html`<a href="${BASE}/${k.id}/rotate">Add a second value<span class="visually-hidden"> to ${k.name}</span></a><br>`
    : '';
  return html`${rotate}<a href="${BASE}/${k.id}/revoke">End this key<span class="visually-hidden"> (${k.name})</span></a>`;
}

/** A date field of a form as the module takes it: 00:00 UTC that day, the text itself when it is not a date, or none. */
const expiryOf = (text) => (text === null || text === '' ? undefined : /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text) ? `${text}T00:00:00.000Z` : text);
const expiryField = (value, help = 'Optional; at 00:00 UTC that day') => html`<div><label for="expires">Expires on</label><input id="expires" name="expires" type="date" value="${value ?? ''}" aria-describedby="expires-help"><span id="expires-help" class="muted">${help}</span></div>`;

/**
 * The form that makes a key: values as sent (after a refusal), a new form id each time it is shown. machines: false
 * (RPA Queue) leaves out the Pools field and the Read-only key box; queues: false (RPA Control) leaves out the Queues
 * field.
 */
export function keyForm({ csrf, values = {}, machines = true, queues = true, product = IMAGE_ROLE.product }) {
  const reach = machines && queues ? 'pools and queues' : machines ? 'pools' : 'queues';
  return html`<h2 id="make">Make a client key</h2>
<p>n8n's ${product} credential holds it. It reaches only the ${reach} you name, and is shown once, right after it is made.</p>
<form class="make" method="post" action="${BASE}" aria-labelledby="make">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="once" value="${newFormId()}">
<div><label for="name">Name</label><input id="name" name="name" required maxlength="63" value="${values.name ?? 'n8n'}" aria-describedby="name-help"><span id="name-help" class="muted">For you: which n8n it is for</span></div>
${machines ? html`<div><label for="pools">Pools</label><input id="pools" name="pools" maxlength="4096" value="${values.pools ?? ''}" aria-describedby="pools-help"><span id="pools-help" class="muted">Comma-separated, for example finance, hr</span></div>
` : ''}${queues ? html`<div><label for="queues">Queues</label><input id="queues" name="queues" maxlength="4096" value="${values.queues ?? ''}" aria-describedby="queues-help"><span id="queues-help" class="muted">${machines ? 'Comma-separated; may be empty' : 'Comma-separated, for example invoices, orders'}</span></div>
` : ''}
<div><label for="audit">Audit key</label><input id="audit" name="audit" type="checkbox" value="on"${values.audit === 'on' ? html` checked` : ''} aria-describedby="audit-help"><span id="audit-help" class="muted">Posts the RPA node's audit events only (audit.clientKeyFile): no pools or queues</span></div>
${machines ? html`<div><label for="read-only">Read-only key</label><input id="read-only" name="readOnly" type="checkbox" value="on"${values.readOnly === 'on' ? html` checked` : ''} aria-describedby="read-only-help"><span id="read-only-help" class="muted">Reads the machines and capacity of its pools only (GET /v1/machines, GET /v1/pools): pools, no queues</span></div>
` : ''}
${expiryField(values.expires)}
<div><button type="submit">Make key</button></div>
</form>`;
}

/** The form that adds a second value to a key. Left empty, the expiry is the key's own. */
export function rotateForm({ csrf, k, values = {} }) {
  return html`<form class="make" method="post" action="${BASE}/${k.id}/rotate" aria-label="Add a second value to ${k.name}">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="once" value="${newFormId()}">
${expiryField(values.expires, 'Optional; at 00:00 UTC that day. Left empty, the new value ends when the key does')}
<div><button type="submit">Add a second value</button></div>
</form>`;
}

/**
 * The list page's body. machines: false in RPA Queue, queues: false in RPA Control (keyForm).
 * @param {{ keys: any[], total: number, query: any, session: { role: string, csrf: string }, connections: (valueId: string) => number, nowMs?: number, machines?: boolean, queues?: boolean }} data
 */
export function keysBody({ keys, total, query, session, connections, nowMs = Date.now(), machines = true, queues = true, product = IMAGE_ROLE.product }) {
  const canChange = hasRole(session.role, CONSOLE_RIGHTS['client-keys.create']);
  const rows = keys.map((k) => {
    const s = keyState(k, nowMs);
    return html`<tr>
<th scope="row">${k.name}</th><td><code>${k.id}</code></td><td>${k.audit ? 'audit events only' : k.readOnly ? html`${list(k.pools)}<br><span class="muted">read-only</span>` : list(k.pools)}</td>${queues ? html`<td>${list(k.queues)}</td>` : ''}
<td>${time(k.createdAt)}<br><span class="muted">by ${k.createdBy}</span></td><td>${valuesCell(k, connections, session, nowMs)}</td>
<td><span class="state ${s.tone}">${s.word}</span>${s.since ? html`<br><span class="muted">${time(s.since)}</span>` : ''}</td>
${canChange ? html`<td class="actions">${keyActions(k, session, nowMs)}</td>` : ''}
</tr>`;
  });
  const filtered = query.prefix !== '' || query.state !== undefined;
  const table = keys.length === 0
    ? empty(filtered, `There are no client keys yet. n8n needs one to run desktop bots through ${product}.`, 'No client key matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Client keys, newest first${filtered ? ', matching the search' : ''}. A key itself is never shown here: only the ids of its values.</caption>
<thead><tr><th scope="col">Name</th><th scope="col">ID</th><th scope="col">Pools</th>${queues ? html`<th scope="col">Queues</th>` : ''}<th scope="col">Made</th><th scope="col">Values</th><th scope="col">State</th>${canChange ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const make = canChange ? keyForm({ csrf: session.csrf, machines, queues, product }) : html`<p class="muted">You can look; making client keys, adding and ending their values and ending them needs the admin role.</p>`;
  return html`${make}<h2>Keys</h2>${filters({ action: BASE, prefix: query.prefix, state: query.state, states: KEY_STATES, label: 'Name starts with' })}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix, state: query.state } })}`;
}

/** A comma-separated list of names from a form field: [] when empty. Checked by createClientKey. */
const namesOf = (text) => (text === null || text.trim() === '' ? [] : text.split(',').map((s) => s.trim()).slice(0, MAX_KEY_SCOPE + 1));

/** The page that shows a new key or value, this once. */
export function keyShown(made, bound, { rotated = false, product = IMAGE_ROLE.product, queues = true } = {}) {
  const what = rotated
    ? html`The client key <strong>${made.name}</strong> has a second value now (<code>${made.value.id}</code>, ${made.value.expiresAt ? html`until ${time(made.value.expiresAt)}` : 'with no expiry'}). Both values work until one of them ends.`
    : made.audit ? html`The audit key <strong>${made.name}</strong> is made: it posts the RPA node's audit events and nothing else. Put it in the file the instance policy's audit.clientKeyFile names.`
    : made.readOnly ? html`The read-only key <strong>${made.name}</strong> is made, for pools ${list(made.pools)}${made.expiresAt ? html`, until ${time(made.expiresAt)}` : ''}: it reads their machines and capacity and nothing else.`
    : html`The client key <strong>${made.name}</strong> is made, for pools ${list(made.pools)}${queues ? html` and queues ${list(made.queues)}` : ''}${made.expiresAt ? html`, until ${time(made.expiresAt)}` : ''}.`;
  const next = rotated
    ? html`<p>Put it into n8n's ${product} credential in place of the old one. When the list shows no open connection for the old value (<code>${made.oldValue.id}</code>), end it there.</p>`
    : made.readOnly ? html`<p>Give it to the tool that reads these pools: it sends the part before the @ as a bearer token to the address after it (GET /v1/pools, GET /v1/machines).</p>`
    : html`<p>Paste it into n8n's ${product} credential (the key and the one address it belongs to).</p>`;
  return html`${notice(html`<p>${what}</p>`)}
<p><strong>Copy it now: it is shown this once.</strong> ${product} keeps only its hash, so nobody can show it again. If you lose it, end it and make a new one.</p>
<p><label for="key">${rotated ? 'The new value' : 'Client key'}</label><output id="key" class="secret">${bound}</output></p>
${next}<p>Do not put it in a ticket or a chat.</p>
<p><a href="${BASE}">Back to client keys</a></p>`;
}

/** What ending a key does, exactly. connections: its open connections (all values). */
export function keyConsequences(k, connections, product = IMAGE_ROLE.product) {
  const now = connections === 0
    ? html`It has no connection to ${product} now, so none is closed.`
    : html`It has ${connections} ${connections === 1 ? 'connection' : 'connections'} to ${product} now (runs waiting for a machine and runs in progress): ${connections === 1 ? 'it is' : 'they are'} closed, and n8n gets an unknown outcome for a run in progress.`;
  return html`<p>Ending <strong>${k.name}</strong> (<code>${k.id}</code>) turns it off at once and for good, with ${k.values.length === 2 ? 'both its values' : 'its value'}: every n8n credential that holds it stops reaching ${product}. ${now}</p>
<p>To go on, make a new key and put it in n8n's ${product} credential.</p>`;
}

/** What ending one value of a key does, exactly. */
export function valueConsequences(k, valueId, connections, product = IMAGE_ROLE.product) {
  const i = k.values.findIndex((v) => v.id === valueId);
  const other = k.values[1 - i];
  const now = connections === 0
    ? html`It has no open connection now, so none is closed.`
    : html`It has ${connections} open ${connections === 1 ? 'connection' : 'connections'} now (runs waiting for a machine and runs in progress): ${connections === 1 ? 'it is' : 'they are'} closed, and n8n gets an unknown outcome for a run in progress.`;
  return html`<p>Ending ${valueName(k, i)} (<code>${valueId}</code>) of <strong>${k.name}</strong> turns that value off at once and for good: an n8n credential that still holds it stops reaching ${product}. ${now}</p>
<p>The other value (<code>${other.id}</code>) keeps working, and the key keeps its pools and queues.</p>`;
}

/**
 * Registers the Client keys page and its actions.
 * @param {{ route: Function, pool: any, config: any, log: any, workerLeg: any, queues?: any, now: () => number }} deps
 *   workerLeg: RPA Control's, whose connections an ended key or value closes; queues: RPA Queue's work queues, whose
 *   waiting claims an ended key or value ends (queues.mjs endKey)
 */
export function keyPages({ route, pool, config, log, workerLeg, queues: workQueues, now }) {
  const role = config.role ?? IMAGE_ROLE;
  const machines = role.machines;
  const product = role.product;
  const queues = role.workQueues;
  // In RPA Queue there is no worker leg, and so no open connection.
  const connections = (valueId) => (workerLeg === undefined ? 0 : workerLeg.valueConnections(valueId));
  const keyConnections = (k) => k.values.reduce((n, v) => n + connections(v.id), 0);
  // What an ended key or value ended: RPA Control's connections, or RPA Queue's waiting claims.
  const endedText = (n) => (n === 0
    ? ''
    : workerLeg === undefined
      ? html`; ${n} waiting ${n === 1 ? 'claim was' : 'claims were'} ended`
      : html`; ${n} ${n === 1 ? 'connection was' : 'connections were'} closed`);
  const back = html`<p><a href="${BASE}">Back to client keys</a></p>`;
  const refused = (ctx, title, err) => ctx.page(err.status, title, problem(html`<p>${refusal(err)} Nothing was changed.</p>${back}`), { current: BASE });
  const sentAlready = (ctx, what) => ctx.page(409, 'This form was sent already', problem(html`<p>This form made its ${what} already (the page was reloaded, or the button pressed twice), so nothing else was made. It was shown once, then; ${product} cannot show it again.</p><p>If you did not copy it, end it on the list and make a new one.</p>${back}`), { current: BASE });
  const notFound = (ctx) => ctx.page(404, 'No such client key', problem(html`<p>${REFUSALS.not_found}</p>${back}`), { current: BASE });

  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: KEY_STATES.map(([v]) => v) });
    if (query.problem) return ctx.page(400, 'Client keys', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all client keys</a></p>`), { current: BASE });
    const { total, keys } = await pageClientKeys(pool, { prefix: query.prefix, state: query.state, limit: PAGE_SIZE, offset: query.offset });
    return ctx.page(200, counted('Client keys', total), keysBody({ keys, total, query, session: ctx.session, connections, nowMs: now(), machines, queues, product }), { current: BASE });
  });

  route('POST', BASE, { role: CONSOLE_RIGHTS['client-keys.create'] }, async (req, res, ctx) => {
    const f = ctx.form;
    const expires = f.get('expires') ?? '';
    let made;
    try {
      made = await createClientKey(pool, {
        name: f.get('name') ?? '', pools: namesOf(f.get('pools')), queues: namesOf(f.get('queues')), audit: f.get('audit') === 'on', readOnly: f.get('readOnly') === 'on',
        expiresAt: expiryOf(expires),
        by: consoleActor(ctx.session), guard: (client) => spendFormId(client, ctx.secret, f.get('once')), now: now(), machines, workQueues: queues,
      });
    } catch (err) {
      if (err instanceof ClientKeyError && err.code === 'form_used') return sentAlready(ctx, 'key');
      // The role's refusals (machines_off, queues_off) are shown with the form, as a wrong field is.
      const roleRefused = err instanceof ClientKeyError && (err.code === 'machines_off' || err.code === 'queues_off');
      if (!(err instanceof ClientKeyRequestError) && !roleRefused) throw err;
      const message = err.field === 'expiresAt' ? 'The expiry must be a day after today.' : err.message;
      return ctx.page(roleRefused ? err.status : 400, 'The key was not made', html`${problem(html`<p>${message} Nothing was made.</p>`)}${keyForm({ csrf: ctx.session.csrf, values: { name: f.get('name'), pools: f.get('pools'), queues: f.get('queues'), audit: f.get('audit'), readOnly: f.get('readOnly'), expires }, machines, queues, product })}${back}`, { current: BASE });
    }
    log.info('client key made', { clientKeyId: made.id, pools: made.pools.length, queues: made.queues.length });
    return ctx.page(201, 'Client key made', keyShown(made, boundClientKey(made.secret, config.publicHosts[0]), { product, queues }), { current: BASE });
  });

  route('GET', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['client-keys.revoke'] }, async (req, res, ctx) => {
    const p = keyPath(ctx.path);
    if (p === undefined || !ctx.need(CONSOLE_RIGHTS[`client-keys.${p.action}`])) return p === undefined ? notFound(ctx) : undefined;
    const k = await findClientKey(pool, p.id);
    if (k === undefined) return notFound(ctx);
    if (k.revokedAt !== null) return refused(ctx, `${k.name} is ended`, new ClientKeyError('key_revoked'));
    if (p.action === 'revoke') {
      return ctx.page(200, `End ${k.name}?`, html`${keyConsequences(k, keyConnections(k), product)}
<div class="buttons">${postButton({ action: `${BASE}/${k.id}/revoke`, label: `End ${k.name}`, csrf: ctx.session.csrf, danger: true })}<a href="${BASE}">Cancel</a></div>`, { current: BASE });
    }
    if (p.action === 'rotate') {
      if (k.values.length === 2) return refused(ctx, `Add a second value to ${k.name}?`, new ClientKeyError('two_values'));
      return ctx.page(200, `Add a second value to ${k.name}?`, html`<p>A second value of <strong>${k.name}</strong> works next to its value (<code>${k.values[0].id}</code>, ${connectionsText(connections(k.values[0].id))}), with the same pools and queues, so you can move n8n to it with no downtime. It is shown once, on the next page.</p>
${rotateForm({ csrf: ctx.session.csrf, k })}<p><a href="${BASE}">Cancel</a></p>`, { current: BASE });
    }
    if (!k.values.some((v) => v.id === p.valueId)) return notFound(ctx);
    if (k.values.length === 1) return lastValue(ctx, k);
    return ctx.page(200, `End this value of ${k.name}?`, html`${valueConsequences(k, p.valueId, connections(p.valueId), product)}
<div class="buttons">${postButton({ action: `${BASE}/${k.id}/values/${p.valueId}/revoke`, label: 'End this value', csrf: ctx.session.csrf, danger: true })}<a href="${BASE}">Cancel</a></div>`, { current: BASE });
  });

  /** The only value of a key cannot end on its own: the refusal, and the way to end the key. */
  const lastValue = (ctx, k) => ctx.page(409, `End this value of ${k.name}?`, problem(html`<p>${REFUSALS.last_value} Nothing was changed.</p><p><a href="${BASE}/${k.id}/revoke">End ${k.name}</a> or <a href="${BASE}">go back to client keys</a>.</p>`), { current: BASE });

  route('POST', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['client-keys.revoke'] }, async (req, res, ctx) => {
    const p = keyPath(ctx.path);
    if (p === undefined || !ctx.need(CONSOLE_RIGHTS[`client-keys.${p.action}`])) return p === undefined ? notFound(ctx) : undefined;
    const by = consoleActor(ctx.session);
    try {
      if (p.action === 'rotate') {
        const expires = ctx.form.get('expires') ?? '';
        let rotated;
        try {
          rotated = await rotateClientKey(pool, p.id, { expiresAt: expiryOf(expires), by, guard: (client) => spendFormId(client, ctx.secret, ctx.form.get('once')), now: now() });
        } catch (err) {
          if (!(err instanceof ClientKeyRequestError)) throw err;
          const k = await findClientKey(pool, p.id);
          if (k === undefined) return notFound(ctx);
          return ctx.page(400, 'No value was added', html`${problem(html`<p>The expiry must be a day after today. Nothing was made.</p>`)}${rotateForm({ csrf: ctx.session.csrf, k, values: { expires } })}${back}`, { current: BASE });
        }
        log.info('client key rotated', { clientKeyId: rotated.id, valueId: rotated.value.id });
        return ctx.page(201, 'Second value made', keyShown(rotated, boundClientKey(rotated.secret, config.publicHosts[0]), { rotated: true, product }), { current: BASE });
      }
      if (p.action === 'revoke-value') {
        const done = await revokeClientKeyValue(pool, p.id, p.valueId, { by });
        const ended = endClientKeyConnections({ workerLeg, queues: workQueues, log }, done.id, done.value.id);
        log.info('client key value revoked', { clientKeyId: done.id, valueId: done.value.id, ended });
        return ctx.page(200, 'Value ended', notice(html`<p>The value <code>${done.value.id}</code> of ${done.name} is ended since ${time(done.value.revokedAt)}${endedText(ended)}. The other value keeps working.</p>${back}`), { current: BASE });
      }
      const key = await revokeClientKey(pool, p.id, { by });
      const ended = endClientKeyConnections({ workerLeg, queues: workQueues, log }, key.id);
      log.info('client key revoked', { clientKeyId: key.id, ended });
      return ctx.page(200, 'Client key ended', notice(html`<p>${key.name} is ended since ${time(key.revokedAt)}${endedText(ended)}.</p>${back}`), { current: BASE });
    } catch (err) {
      if (!(err instanceof ClientKeyError)) throw err;
      if (err.code === 'form_used') return sentAlready(ctx, 'value');
      if (err.code === 'not_found') return notFound(ctx);
      if (err.code === 'last_value') {
        const k = await findClientKey(pool, p.id);
        if (k !== undefined) return lastValue(ctx, k);
      }
      return refused(ctx, 'Not changed', err);
    }
  });
}
