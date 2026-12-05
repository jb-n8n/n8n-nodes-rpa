// The Machines page: above the machines, the pools (admin.mjs listPools, the function the admin API's pool list calls):
// each pool's active machines, those online and free now, the runs waiting for one of its machines and the longest
// wait, the first 100 by name. Then every enrolled machine, 100 to a page, with its pool, state, version, when it was
// last seen and the run in progress; search by the start of the name, filter by state. Every role that sees the page
// sees both: the pools are counts, and name no client key, workflow or run. Actions (admin.mjs changeMachine, the same
// function as the admin API's and so the `control` command's): approve (operator), release (operator) and revoke
// (admin). Release and revoke first show a page of their own that says exactly what will happen. Approve is a button
// on the list; its address opened in the address bar (a GET) shows a confirm page as the other two do.
//
//   GET  /console/machines                                  the pools and the list (viewer)
//   GET  /console/machines/<name>/(approve|release|revoke)  the confirm page (the action's role)
//   POST /console/machines/<name>/(approve|release|revoke)
import { changeMachine, consoleActor, listPools, MACHINE_ACTIONS } from '../../admin.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole } from '../session.mjs';
import { PAGE_SIZE, counted, empty, filters, listQuery, notice, pager, postButton, problem, time } from './ui.mjs';
import { ROLES } from '../../role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;

const BASE = '/console/machines';
/** The filter's states: value and label. */
export const MACHINE_STATES = Object.freeze([
  ['online', 'Online'],
  ['offline', 'Offline'],
  ['pending', 'Pending approval'],
  ['released', 'Released'],
  ['revoked', 'Revoked'],
]);
const ACTION_PATH = /^\/console\/machines\/([A-Za-z0-9][A-Za-z0-9._-]{0,62})\/(approve|release|revoke)$/;

/**
 * The console's first page: one line with how many machines wait for approval, as a link to that filter; nothing
 * when none does. One count query.
 */
export async function waitingLine(pool) {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM machines WHERE status = 'pending'");
  const n = rows[0].n;
  if (n === 0) return '';
  return html`<p class="waiting"><a href="${BASE}?state=pending">${n} ${n === 1 ? 'machine waits' : 'machines wait'} for approval</a></p>`;
}

/** A machine's state in words (and a class for the stylesheet; the word alone says it). */
export function machineState(m) {
  if (m.status === 'revoked') return { word: 'Revoked', tone: 'bad' };
  if (m.status === 'released') return { word: 'Released', tone: 'wait' };
  if (m.status === 'pending') return { word: 'Pending approval', tone: 'wait' };
  if (m.online) return { word: m.busy ? 'Online, busy' : 'Online', tone: 'good' };
  // Approved and never connected: there is no last time, so it is said in words, not as "since never".
  if (m.lastSeen === null || m.lastSeen === undefined) return { word: 'Offline, never connected', tone: 'bad' };
  return { word: 'Offline', tone: 'bad', since: m.lastSeen };
}

/** The run in progress of a machine, as its worker declared it. */
function runCell(run) {
  if (run === undefined) return html`<span class="muted">none</span>`;
  const bot = run.bot === undefined ? 'a bot with no name' : html`bot <strong>${run.bot}</strong>`;
  const version = run.version === undefined ? '' : html` version ${run.version}`;
  return html`${bot}${version}, since ${time(run.since)}`;
}

/** A wait in words: "12 s", "3 min 5 s", "1 h 20 min". */
export function waited(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

/**
 * The Pools table, above the machines: the first PAGE_SIZE pools by name (listPools's order), and a line that says how
 * many more there are and where all are listed. Read-only.
 * @param {{ pools: any[] }} data
 */
export function poolsBody({ pools }) {
  const heading = html`<h2>Pools</h2>`;
  if (pools.length === 0) return html`${heading}<p class="empty">No pool yet: a pool exists once a machine has enrolled in it.</p>`;
  const shown = pools.slice(0, PAGE_SIZE);
  const rows = shown.map((p) => {
    const forMachine = p.runsWaitingForMachine > 0 ? html`<br><span class="muted">${p.runsWaitingForMachine} for one machine</span>` : '';
    const wait = p.longestWaitMs === null ? html`<span class="muted">none</span>` : waited(p.longestWaitMs);
    return html`<tr><th scope="row">${p.pool}</th><td>${p.active}</td><td>${p.online}</td><td>${p.free}</td><td>${p.runsWaiting}${forMachine}</td><td>${wait}</td></tr>`;
  });
  const more = pools.length > shown.length
    ? html`<p class="muted">The first ${shown.length} of ${pools.length} pools, by name. <code>control pools</code> lists them all.</p>`
    : '';
  return html`${heading}<div class="scroll"><table>
<caption>Pools, by name: the active machines of each, those online and free now, the runs waiting for one of its machines, and how long the longest of them has waited.</caption>
<thead><tr><th scope="col">Pool</th><th scope="col">Machines (active)</th><th scope="col">Online</th><th scope="col">Free</th><th scope="col">Runs waiting</th><th scope="col">Longest wait</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>${more}`;
}

/**
 * The list page's body.
 * @param {{ machines: any[], total: number, runs: Map<string, any>, query: any, session: { role: string, csrf: string } }} data
 */
export function machinesBody({ machines, total, runs, query, session }) {
  const canChange = hasRole(session.role, CONSOLE_RIGHTS['machines.approve']);
  const canRevoke = hasRole(session.role, CONSOLE_RIGHTS['machines.revoke']);
  const params = { q: query.prefix, state: query.state };
  const rows = machines.map((m) => {
    const s = machineState(m);
    const actions = [];
    const path = `${BASE}/${encodeURIComponent(m.name)}`;
    if (canChange && m.status === 'pending') {
      actions.push(postButton({ action: `${path}/approve`, label: html`Approve<span class="visually-hidden"> ${m.name}</span>`, csrf: session.csrf }));
    }
    if (canChange && m.status !== 'released') actions.push(html` <a href="${path}/release">Release<span class="visually-hidden"> ${m.name}</span></a>`);
    if (canRevoke && m.status !== 'revoked') actions.push(html` <a href="${path}/revoke">Revoke<span class="visually-hidden"> ${m.name}</span></a>`);
    return html`<tr>
<th scope="row">${m.name}</th><td>${m.pool}</td>
<td><span class="state ${s.tone}">${s.word}</span>${s.since !== undefined ? html`<br><span class="muted">since ${time(s.since)}</span>` : ''}</td>
<td>${m.version ?? html`<span class="muted">not known</span>`}</td><td>${time(m.lastSeen)}</td><td>${runCell(runs.get(m.machineId))}</td>
${canChange || canRevoke ? html`<td class="actions">${actions.length > 0 ? actions : html`<span class="muted">none</span>`}</td>` : ''}
</tr>`;
  });
  const filtered = query.prefix !== '' || query.state !== undefined;
  const table = machines.length === 0
    ? empty(filtered, 'No machine has enrolled yet. Make an enrollment token on the Enrollment tokens page and install the RPA runner with it.', 'No machine matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Machines, by name${filtered ? ', matching the search' : ''}</caption>
<thead><tr><th scope="col">Name</th><th scope="col">Pool</th><th scope="col">State</th><th scope="col">Version</th><th scope="col">Last seen</th><th scope="col">Run in progress</th>${canChange || canRevoke ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const roleNote = canChange ? '' : html`<p class="muted">You can look; approving, releasing and revoking machines needs the operator or admin role.</p>`;
  return html`${filters({ action: BASE, prefix: query.prefix, state: query.state, states: MACHINE_STATES, label: 'Name starts with' })}${roleNote}${table}${pager({ action: BASE, page: query.page, total, params })}`;
}

/** What approving, releasing or revoking a machine does, exactly, for the confirm page. */
export function machineConsequences(action, m, { connected, run }) {
  if (action === 'approve') {
    return html`<p>Approving <strong>${m.name}</strong> (pool ${m.pool}) lets it take the pool's runs, with the values those runs send it. ${connected ? 'It is connected now and can take a run at once.' : 'It is not connected now: it takes runs once it connects.'}</p>`;
  }
  const runText = run === undefined ? '' : html` Its run in progress (${run.bot === undefined ? 'a bot with no name' : html`bot ${run.bot}`}${run.version === undefined ? '' : html` version ${run.version}`}) ends, and n8n gets an unknown outcome for it.`;
  const connection = connected
    ? html`It is connected now: its connection to ${PRODUCT} is closed.${runText}`
    : html`It is not connected now, so no connection is closed.`;
  if (action === 'revoke') {
    return html`<p>Revoking <strong>${m.name}</strong> (pool ${m.pool}) turns its key off for good: ${PRODUCT} never accepts that key again, and the name stays taken until someone releases it. ${connection}</p>
<p>To use this computer again, release the name and enroll it again with a new enrollment token.</p>`;
  }
  return html`<p>Releasing <strong>${m.name}</strong> (pool ${m.pool}) frees its name: the next machine that enrolls with this name and a token for pool ${m.pool} takes it over. ${connection}</p>`;
}

/**
 * Registers the Machines page and its actions.
 * @param {{ route: Function, pool: any, log: any, registry: any, workerLeg: any }} deps
 */
export function machinePages({ route, pool, log, registry, workerLeg }) {
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: MACHINE_STATES.map(([v]) => v) });
    if (query.problem) return ctx.page(400, 'Machines', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all machines</a></p>`), { current: BASE });
    const { total, machines } = await registry.page({ prefix: query.prefix, state: query.state, limit: PAGE_SIZE, offset: query.offset });
    const pools = await listPools({ db: pool, workerLeg });
    const body = html`${poolsBody({ pools })}<h2>Machines</h2>${machinesBody({ machines, total, runs: workerLeg.runs(), query, session: ctx.session })}`;
    return ctx.page(200, counted('Machines', total), body, { current: BASE });
  });

  /** The machine a path names, with what is live: { machine, connected, run } or undefined. */
  async function found(name) {
    const m = await registry.findMachineByName(name);
    if (m === undefined) return undefined;
    return { machine: m, connected: registry.get(m.id) !== undefined, run: workerLeg.runs().get(m.id) };
  }
  const notFound = (ctx) => ctx.page(404, 'No such machine', problem(html`<p>There is no machine of this name. It may have been renamed by a new enrollment.</p><p><a href="${BASE}">Back to machines</a></p>`), { current: BASE });
  // An address under a machine that is not one of its actions: no page, whether the machine exists or not.
  const noPage = (ctx) => ctx.page(404, 'Not found', problem(html`<p>There is no such page. A machine's actions are approve, release and revoke.</p><p><a href="${BASE}">Back to machines</a></p>`), { current: BASE });

  route('GET', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const m = ACTION_PATH.exec(ctx.path);
    if (!m) return noPage(ctx);
    const [, name, action] = m;
    if (!ctx.need(CONSOLE_RIGHTS[`machines.${action}`])) return undefined;
    const it = await found(name);
    if (it === undefined) return notFound(ctx);
    const verb = { approve: 'Approve', release: 'Release', revoke: 'Revoke' }[action];
    const title = `${verb} ${it.machine.name}?`;
    if (!MACHINE_ACTIONS[action].from(it.machine.status)) {
      const why = action === 'approve' && it.machine.status !== 'active'
        ? html`${it.machine.name} is ${it.machine.status}; only a machine pending approval can be approved.`
        : html`${it.machine.name} is ${it.machine.status} already; there is nothing to do.`;
      return ctx.page(409, title, problem(html`<p>${why}</p><p><a href="${BASE}">Back to machines</a></p>`), { current: BASE });
    }
    return ctx.page(200, title, html`${machineConsequences(action, it.machine, it)}
<div class="buttons">${postButton({ action: `${BASE}/${encodeURIComponent(it.machine.name)}/${action}`, label: `${verb} ${it.machine.name}`, csrf: ctx.session.csrf, danger: action !== 'approve' })}<a href="${BASE}">Cancel</a></div>`, { current: BASE });
  });

  route('POST', { prefix: `${BASE}/` }, { role: CONSOLE_RIGHTS['machines.approve'] }, async (req, res, ctx) => {
    const m = ACTION_PATH.exec(ctx.path);
    if (!m) return noPage(ctx);
    const [, name, action] = m;
    if (!ctx.need(CONSOLE_RIGHTS[`machines.${action}`])) return undefined;
    const result = await changeMachine({ db: pool, registry, log }, name, action, consoleActor(ctx.session));
    if (result.error === 'not_found') return notFound(ctx);
    if (result.error === 'invalid_state') {
      return ctx.page(409, 'Nothing to do', problem(html`<p>${name} is ${result.current}; ${action === 'approve' ? 'only a machine pending approval can be approved' : `it cannot be ${action}d from there`}. Nothing was changed.</p><p><a href="${BASE}">Back to machines</a></p>`), { current: BASE });
    }
    const done = { approve: 'approved: it can take runs now', release: 'released: its name can be enrolled again', revoke: 'revoked: its key is never accepted again' }[action];
    return ctx.page(200, 'Done', notice(html`<p>${result.machine.name} (pool ${result.machine.pool}) is ${done}.</p><p><a href="${BASE}">Back to machines</a></p>`), { current: BASE });
  });
}
