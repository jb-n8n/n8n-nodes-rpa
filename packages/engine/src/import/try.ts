// The agent entry's try: a step document run once, up to the first step a try may not run (steps/tryable.ts, the rule
// `steps check` shares), with every write blocked, AI repair off, and nothing delivered. Allow Private Network is the
// caller's, but a private address is admitted only for the hosts the person named (policy.privateHosts: the Site Login's
// sites, or the node's Also Allow These Sites), never for a start host from the agent's request or the document. What
// comes back is what an agent needs to write the next version: each step's result, the steps not tried and why, the
// writes the steps would send, the files they downloaded (names and sizes), on a mismatch the controls the page offers
// (roles and names, masked), and the Site Login changes the run found it needs. Nothing goes to approval.
import { flattenSteps, validateScript } from '../policy/validate.js';
import { noWritePolicy } from '../policy/derive.js';
import { parseScript } from '../steps/parse.js';
import { shownMessage } from '../steps/urls.js';
import { tryableUpTo, type NotTried } from '../steps/tryable.js';
import type { FoundRequest, PortalPolicy, Script, Step, Violation } from '../types.js';
import type { Masker } from '../secrets/mask.js';
import { laneMasker } from '../lane/script-lane.js';
import { tryRun, type TriedFile } from '../lane/draft.js';
import { scrubTrace } from '../trace/trace.js';
import type { AdoptInput } from './adopt.js';

export interface TryInput extends Omit<AdoptInput, 'repair'> {
  /** Whether the policy is a Site Login's: only then are the Site Login changes the run needs worked out. */
  siteLogin?: boolean;
  /**
   * The policy's sign-in pages are the Site Login's default: its Pages Where the Password May Be Typed is empty, so its
   * Login Page URL's page alone is allowed. A list the person types replaces that page, so the pages a try says it needs
   * name it too: listing exactly those lines keeps every page the try passed.
   */
  defaultLoginPage?: boolean;
}

export interface TriedStep {
  /** The step, from 1 (top-level; a step inside paginate carries its paginate's number). */
  step: number;
  intent: string;
  status: 'ok' | 'skipped' | 'failed';
  /** Why a step was skipped, or how it failed (its error code first). Masked. */
  note?: string;
}

/** A control the page offered where a step's control was not: its role and name, and for a field its label. Masked. */
export interface Candidate { role: string; name: string; label?: string }

/** What the Site Login would need for the steps, in its own fields' formats; each list only when not empty. */
export interface SiteLoginNeeds {
  /** Pages Where the Password May Be Typed: host/path. */
  pages?: string[];
  /** Sites the Browser May Open: host. */
  sites?: string[];
  /** Forms It May Submit: METHOD host/path. */
  forms?: string[];
  /**
   * Where each entry of pages, sites and forms comes from: `seen` when the run's traffic asked for it (a page it typed
   * the password on, a site it was stopped from opening, a write it sent), `declared` when only the document names it (a
   * goto, a submit or a download's via the try did not reach or the policy refused before any browser). A declared entry
   * was never seen: check it before adding it to the Site Login.
   */
  labels?: Record<string, 'seen' | 'declared'>;
}

export interface TryResult {
  /** Steps the run reached (ok, skipped or failed). */
  ran: number;
  /** The last step a try runs, from 1; 0 when it runs none. */
  upTo: number;
  /** The document's top-level steps. */
  total: number;
  trace: TriedStep[];
  /** The steps the try did not run, with why: on a try that stopped early, those it did not reach first, then those after upTo. */
  notTried: NotTried[];
  /** The writes the run blocked: what the steps would send (masked). */
  foundRequests: FoundRequest[];
  files: TriedFile[];
  mismatch?: { step: number; candidates: Candidate[] };
  siteLoginNeeds?: SiteLoginNeeds;
  /** How the run ended when it did not pass: its error code and message (masked). */
  stopped?: { code: string; message: string };
}

/**
 * A try's outcome. `traceFile`: the run's Playwright trace (a zip) when the caller's saveTrace asked for one (Debug Trace), scrubbed
 * by the lane with the run's masker and policy and again as a try's (no download body, no write's response body); beside
 * the result, never in it. `signInTried`: whether the try reached the sign-in, that is began to type the Site Login's
 * credentials (RunState.credentialsSubmitted), whether the site took them or not; false when it stopped before (a
 * policy that refused the sign-in page, a step before it that failed, no browser). A caller's sign-in budget counts only
 * a try that reached it.
 */
export type TryOutcome = { ok: true; result: TryResult; traceFile?: Buffer; signInTried: boolean } | { ok: false; code: 'policy_violation'; message: string };

const unique = (list: string[]) => [...new Set(list)];
const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : '');
const pageOf = (url: string) => (URL.canParse(url) ? `${new URL(url).host}${new URL(url).pathname}` : '');

/**
 * notTried for a try that stopped before upTo: the steps up to upTo it did not reach (after the last step its trace
 * holds), each with why, then those after upTo (tryableUpTo's).
 */
function withNotReached(notTried: NotTried[], upTo: number, trace: TriedStep[]): NotTried[] {
  const last = Math.max(0, ...trace.map((t) => t.step));
  const why = last ? `not reached: the try stopped at step ${last}` : 'not reached: the try stopped before its first step';
  return [...Array.from({ length: Math.max(0, upTo - last) }, (_, k) => ({ step: last + k + 1, why })), ...notTried];
}

/** The run's trace, scrubbed again as a try's (scrubTrace asTry); none when it cannot be read. */
function tryTrace(raw: Buffer | undefined, opts: { masker: Masker; policy: PortalPolicy }): Buffer | undefined {
  if (!raw) return undefined;
  try {
    return scrubTrace(raw, { ...opts, asTry: true });
  } catch {
    return undefined;
  }
}

/** Every string in a plain value through `mask` (defence in depth behind the lane's own masking). */
function maskDeep<T>(value: T, mask: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * The Site Login changes the run found: a sign-in's write and a password typed on a page off the list (pages), a site
 * the run was stopped from opening or a goto names (sites), and the writes the other steps send, found by the run or
 * declared by a submit or a download through a form that the try did not run (forms). Each is labelled `seen` (the
 * run's traffic) or `declared` (only the document). Only what the policy does not have already,
 * except that pages name the default sign-in page first when the list is the default (`defaultLoginPage`): the
 * Site Login has nothing listed, and a list replaces the default.
 */
function needs(script: Script, policy: PortalPolicy, found: FoundRequest[], violations: Violation[], defaultLoginPage = false): SiteLoginNeeds | undefined {
  const listedPage = (page: string) => policy.login.some((l) => `${l.host}${l.path}` === page);
  const signInStep = (n: number) => { const s = script.steps[n - 1]; return s !== undefined && 'signIn' in s; };
  const pages = unique([
    ...found.filter((f) => signInStep(f.step)).map((f) => `${f.host}${f.path}`),
    ...violations.filter((v) => v.kind === 'signin').map((v) => pageOf(v.url)),
  ].filter((p) => p && !listedPage(p)));
  if (defaultLoginPage && pages.length) pages.unshift(...unique(policy.login.map((l) => `${l.host}${l.path}`)));
  // A goto to a site off the list (the policy check refuses it before any browser), and a site the run was stopped from opening.
  const gotos = flattenSteps(script.steps).flatMap((s: Step) => ('goto' in s && !s.goto.includes('{{') ? [hostOf(s.goto)] : []));
  const stopped = violations.filter((v) => v.kind === 'host' && v.fatal).map((v) => v.host ?? hostOf(v.url));
  const sites = unique([...gotos, ...stopped]).filter((h) => h && !policy.navHosts.includes(h));
  const start = URL.canParse(script.startUrl ?? '') ? hostOf(script.startUrl as string) : hostOf(policy.startUrl);
  const declared = flattenSteps(script.steps).flatMap((s: Step) => {
    const target = 'submit' in s ? s.submit : 'download' in s ? s.download.via : undefined;
    return target ? [{ method: (target.method ?? 'POST').toUpperCase(), host: target.host ?? start, path: target.path }] : [];
  });
  const allowed = (f: { method: string; host: string; path: string }) => policy.allowedSubmits.some((a) => a.method.toUpperCase() === f.method && a.host === f.host && a.path === f.path);
  const form = (f: { method: string; host: string; path: string }) => `${f.method} ${f.host}${f.path}`;
  const sent = found.filter((f) => !signInStep(f.step));
  const forms = unique([...sent, ...declared].filter((f) => f.host && !allowed(f)).map(form));
  const out: SiteLoginNeeds = { ...(pages.length ? { pages } : {}), ...(sites.length ? { sites } : {}), ...(forms.length ? { forms } : {}) };
  if (!Object.keys(out).length) return undefined;
  const seenForms = new Set(sent.map(form));
  const labels: Record<string, 'seen' | 'declared'> = {};
  for (const p of pages) labels[p] = 'seen';
  for (const h of sites) labels[h] = stopped.includes(h) ? 'seen' : 'declared';
  for (const f of forms) labels[f] = seenForms.has(f) ? 'seen' : 'declared';
  return { ...out, labels };
}

/**
 * Tries a step document: parsed, checked against the policy (validateScript, as an import checks it), then the steps up
 * to tryableUpTo run once in draft mode (lane/draft.ts tryRun: the no-write policy, the writes learned and never sent,
 * nothing delivered), with no repair whatever the caller passed, and the trace the caller's saveTrace asks for. Allow Private Network is the policy's, as the caller passed
 * it, and admits private addresses only for policy.privateHosts (none when the caller passed no list). No second run in a
 * fresh browser. A document whose first step a try may not run opens no browser. Every string is masked. Never throws.
 */
export async function tryDraft(input: TryInput): Promise<TryOutcome> {
  const { draft: raw, siteLogin, defaultLoginPage, ...rest } = input;
  const masker = laneMasker({ secrets: input.secrets, endpoint: input.endpoint });
  const refuse = (message: string): TryOutcome => ({ ok: false, code: 'policy_violation', message: shownMessage(masker.mask(message), masker) });
  const masked = (result: TryResult): TryResult => maskDeep(result, (t) => masker.mask(t));
  const withNeeds = (result: TryResult, siteLoginNeeds: SiteLoginNeeds | undefined): TryResult => (siteLoginNeeds ? { ...result, siteLoginNeeds } : result);
  // A private address only for the hosts the person named: none unless the caller says which.
  const policy: PortalPolicy = { ...input.policy, privateHosts: [...(input.policy.privateHosts ?? [])] };
  let script: Script;
  try {
    script = parseScript(structuredClone(raw), { defaultStartUrl: policy.startUrl });
  } catch (err) {
    return refuse(err instanceof Error ? err.message : 'the steps could not be read');
  }
  const { upTo, notTried } = tryableUpTo(script);
  const total = script.steps.length;
  const empty: TryResult = { ran: 0, upTo, total, trace: [], notTried, foundRequests: [], files: [] };
  const declaredNeeds = siteLogin ? needs(script, policy, [], [], defaultLoginPage) : undefined;
  if (upTo === 0) return { ok: true, result: withNeeds(empty, declaredNeeds), signInTried: false };
  const tried: Script = { ...script, steps: script.steps.slice(0, upTo) };
  // The same check an import makes before its run (the run checks it again): a step the policy refuses opens no browser,
  // and the result says why, with what the Site Login would need.
  const checked = validateScript(tried, { policy: { ...noWritePolicy(policy), learnWrites: true }, secrets: input.secrets, mode: 'load' });
  if (!checked.ok) {
    const stopped = { code: 'policy_violation', message: shownMessage(checked.violations.join('; '), masker) };
    return { ok: true, result: masked(withNeeds({ ...empty, notTried: withNotReached(notTried, upTo, []), stopped }, declaredNeeds)), signInTried: false };
  }
  const { result: r, files } = await tryRun({ ...rest, policy, script: tried });
  // A try delivers nothing, its trace included: no download body, no response of a write (the sign-in's included).
  const traceFile = tryTrace((r as { trace?: Buffer }).trace, { masker, policy });
  const trace: TriedStep[] = r.log.map((e) => ({
    step: e.index + 1, intent: e.intent, status: e.status,
    ...(e.status === 'failed' && !r.ok ? { note: `${r.code}: ${r.message}` } : e.note ? { note: e.note } : {}),
  }));
  // Every write the run blocked, on a run that passed too (a background post the steps make goes on without it).
  const found = (r as { found?: FoundRequest[] }).found ?? [];
  const missing = !r.ok && r.code === 'drift_detected' ? r.missingControls?.[0] : undefined;
  const mismatch = missing
    ? {
        step: missing.step,
        candidates: (missing.candidates ?? missing.offered.map((name) => ({ role: '', name }))).map((c) => (missing.kind === 'fields' ? { ...c, label: c.name } : c)),
      }
    : undefined;
  const siteLoginNeeds = siteLogin ? needs(script, policy, found, r.violations, defaultLoginPage) : undefined;
  const result: TryResult = {
    ...empty,
    ran: new Set(trace.map((t) => t.step)).size,
    trace, foundRequests: found, files,
    ...(r.ok ? {} : { notTried: withNotReached(notTried, upTo, trace) }),
    ...(mismatch ? { mismatch } : {}),
    ...(siteLoginNeeds ? { siteLoginNeeds } : {}),
    ...(r.ok ? {} : { stopped: { code: r.code, message: r.message } }),
  };
  // A run that passed signed in when its signIn step ran (no `when` skipped it); a failure says so itself.
  const signInTried = r.ok
    ? r.log.some((e) => e.status === 'ok' && 'signIn' in (tried.steps[e.index] ?? {}))
    : r.credentialsSubmitted === true;
  return { ok: true, result: masked(result), ...(traceFile ? { traceFile } : {}), signInTried };
}
