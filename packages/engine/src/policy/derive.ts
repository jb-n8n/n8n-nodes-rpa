import type { PortalPolicy, Script } from '../types.js';
import { allowedRequestsOf, declaredTarget, submitKey, submitLabel, type AllowedSubmit } from './submits.js';
import { flattenSteps } from './validate.js';

/**
 * The policy for agent and prove sessions: no allowed submissions, no frame-host writes, no Fill and Submit window, no
 * submits taken from steps, fatal writes, and no main-frame navigation to a destructive-sounding path or query (a GET
 * can change something too). Declared login POSTs still pass, from the page or a login frame; frame hosts still load.
 */
export function noWritePolicy(p: PortalPolicy): PortalPolicy {
  const { writeWindow: _dropped, ...rest } = p;
  return { ...rest, allowedSubmits: [], writeMode: 'fatal', frameHostWrites: false, submitsFromSteps: false, refuseDestructiveNavigation: true };
}

/** The policy without learnWrites: a repair's session and proof never learn the writes the steps send. */
export function withoutLearning(p: PortalPolicy): PortalPolicy {
  const { learnWrites: _learn, ...rest } = p;
  return rest;
}

/** 'block' only when asked for and the steps are unsigned and run without a Site Login; otherwise 'fatal'. */
export function effectiveWriteMode(p: PortalPolicy, ctx: { signed: boolean; hasSecrets: boolean }): 'fatal' | 'block' {
  if (ctx.signed || ctx.hasSecrets) return 'fatal';
  return p.writeMode === 'block' ? 'block' : 'fatal';
}

/**
 * The policy a script-lane run actually uses: the effective write mode, and as allowed submissions only the forms the
 * steps declare (submit and download.via targets). For Run Steps without a Site Login (`submitsFromSteps`) that is the
 * declared targets whose host is a navigation host; otherwise (a Site Login) the listed forms the
 * steps also declare, matched exactly. Steps never add a host or a form: an off-list target is simply not allowed. Each
 * allowed submission passes only while its own step runs (the session's step window).
 */
export function effectivePolicy(p: PortalPolicy, script: Script, ctx: { signed: boolean; hasSecrets: boolean }): PortalPolicy {
  const out: PortalPolicy = { ...p, writeMode: effectiveWriteMode(p, ctx) };
  const declared = new Map<string, AllowedSubmit>();
  const allowed = new Map<string, AllowedSubmit>();
  for (const s of flattenSteps(script.steps)) {
    const t = declaredTarget(s);
    if (t) {
      const k = submitKey(t, script.startUrl);
      declared.set(submitLabel(k), k);
    }
    for (const k of allowedRequestsOf(s, script.startUrl)) allowed.set(submitLabel(k), k);
  }
  const onNav = (t: AllowedSubmit) => p.navHosts.includes(t.host);
  let list: AllowedSubmit[];
  if (p.submitsFromSteps && !ctx.hasSecrets) {
    list = [...declared.values(), ...allowed.values()].filter(onNav);
  } else {
    // A Site Login: the forms it lists that the steps declare (a submit, a download through a form, an allowed request);
    // with Approvers May Allow Requests on (signedRequestsNeedForms unset), a signed step's allowed requests on its sites without the list.
    list = p.allowedSubmits.filter((a) => declared.has(submitLabel(a)) || allowed.has(submitLabel(a)));
    // Never in a no-write session (noWritePolicy: agent, proof, import), which admits no submission at all.
    if (ctx.signed && !p.signedRequestsNeedForms && !p.refuseDestructiveNavigation) list.push(...[...allowed.values()].filter(onNav));
  }
  const unique = new Map<string, AllowedSubmit>();
  for (const t of list) unique.set(submitLabel(t), t);
  out.allowedSubmits = [...unique.values()];
  return out;
}
