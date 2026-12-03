// What the console's pages share: the page size, the list query (search, filter, page) and its checks, times, the
// filter form, the pager, buttons and the plain states (empty, problem, notice). Everything is written with html``,
// so every value is escaped.
import { html } from '../html.mjs';

/** Rows on one page of a list, at most. */
export const PAGE_SIZE = 100;
/** The highest page number a list takes (100 rows each: a million rows). */
export const MAX_PAGE = 10_000;
/** A name prefix to search by: what names are made of (machines, pools, client keys), at most a name's length. */
const NAME_PREFIX = /^[A-Za-z0-9._-]{0,63}$/;
/** A person's name prefix (sessions): any text but control characters, at most 64 characters. */
// eslint-disable-next-line no-control-regex
const TEXT_PREFIX = /^[^\u0000-\u001f\u007f-\u009f]{0,64}$/u;

/**
 * The list query of a page from its URL: { prefix, state, page, offset } or { problem } (a sentence for a 400 page).
 * @param {URLSearchParams} query q (the prefix), state, page
 * @param {{ states: readonly string[], text?: boolean }} options states: the filter's values; text: a person's name
 */
export function listQuery(query, { states, text = false }) {
  const one = (name) => (query.getAll(name).length > 1 ? null : query.get(name) ?? '');
  const prefix = one('q');
  const state = one('state');
  const page = one('page');
  if (prefix === null || !(text ? TEXT_PREFIX : NAME_PREFIX).test(prefix)) {
    return { problem: text ? 'The search takes at most 64 characters.' : 'The search takes the start of a name: at most 63 of A-Z a-z 0-9 . _ -.' };
  }
  if (state === null || (state !== '' && !states.includes(state))) return { problem: `The filter takes one of: ${states.join(', ')}.` };
  if (page === null || (page !== '' && !/^[1-9][0-9]{0,4}$/.test(page)) || Number(page) > MAX_PAGE) return { problem: `The page is a number from 1 to ${MAX_PAGE}.` };
  const n = page === '' ? 1 : Number(page);
  return { prefix, state: state === '' ? undefined : state, page: n, offset: (n - 1) * PAGE_SIZE };
}

/** A query string of the values that are set ('' when none). */
export function queryString(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '' && v !== 1) q.set(k, String(v));
  const text = q.toString();
  return text === '' ? '' : `?${text}`;
}

/** A time as the page shows it: UTC to the minute, in a <time> element with the exact value. */
export function time(iso) {
  if (iso === null || iso === undefined) return html`<span class="muted">never</span>`;
  const d = new Date(iso);
  const shown = `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return html`<time datetime="${d.toISOString()}">${shown}</time>`;
}

/**
 * The search and filter form of a list (a GET: it changes nothing). states: [value, label] pairs; label: what the
 * search looks at.
 */
export function filters({ action, prefix, state, states, label }) {
  return html`<form class="filters" method="get" action="${action}" role="search">
<div><label for="q">${label}</label><input id="q" name="q" value="${prefix ?? ''}" maxlength="64" autocomplete="off"></div>
<div><label for="state">Show</label><select id="state" name="state"><option value="">All</option>${states.map(([value, text]) => html`<option value="${value}"${value === state ? html` selected` : ''}>${text}</option>`)}</select></div>
<div><button type="submit">Search</button></div>
</form>`;
}

/** "Showing 101 to 200 of 1234" and the links to the pages before and after. */
export function pager({ action, page, total, params }) {
  if (total === 0) return '';
  const last = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const from = (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(total, page * PAGE_SIZE);
  if (from > total) {
    return html`<nav class="pager" aria-label="Pages"><span>Page ${page} is past the last page, ${last}.</span><a href="${action}${queryString({ ...params, page: last })}">Last page</a></nav>`;
  }
  const link = (n, text, rel) => html`<a href="${action}${queryString({ ...params, page: n })}" rel="${rel}">${text}</a>`;
  return html`<nav class="pager" aria-label="Pages"><span>Showing ${from} to ${to} of ${total}. Page ${page} of ${last}.</span>${page > 1 ? link(page - 1, 'Previous page', 'prev') : ''}${page < last ? link(page + 1, 'Next page', 'next') : ''}</nav>`;
}

/** A button that POSTs a form with the CSRF token (and hidden fields). */
export function postButton({ action, label, csrf, fields = {}, danger = false, describedBy }) {
  return html`<form class="inline" method="post" action="${action}"><input type="hidden" name="csrf" value="${csrf}">${Object.entries(fields).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}<button type="submit"${danger ? html` class="danger"` : ''}${describedBy ? html` aria-describedby="${describedBy}"` : ''}>${label}</button></form>`;
}

/** A list with nothing in it, or nothing that matches; nothing at all for a page past the last (the pager says so). */
export function empty(filtered, nothing, none, total = 0) {
  if (total > 0) return '';
  return html`<p class="empty">${filtered ? none : nothing}</p>`;
}

/** Something went wrong or was refused: what, and what to do. */
export const problem = (body) => html`<div class="problem" role="alert">${body}</div>`;
/** Something was done. */
export const notice = (body) => html`<div class="notice" role="status">${body}</div>`;

/** The count in a page's heading: "Machines (1234)". */
export const counted = (label, total) => `${label} (${total})`;
