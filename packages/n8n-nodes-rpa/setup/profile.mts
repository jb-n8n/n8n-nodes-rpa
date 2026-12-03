// `setup --profile enterprise`: a new n8n set up so that the people who edit bots cannot approve them. With n8n's
// projects (a licence feature) it makes, or reuses by their exact names, two team projects: "RPA approvals" holds the
// import form and RPA Step Signing; "RPA bots" holds every other credential the run makes (RPA Step Verification, RPA
// Browser, RPA Control, the desktop runner, the sample site's Site Login), once, where the bots run, and the coding
// agent's workflow. n8n's public API cannot share a credential, so the share with "RPA approvals" is a step for the
// person, as are the switches that live outside n8n (the instance policy file on every n8n process, the services' policy
// switches, Approve each new machine): every one is in one numbered list at the end, "Left for you", each with the value
// to set and where. A credential this run makes that holds a secret and has the switch gets Require Instance Policy on.
// An n8n without projects: said in one line, and the rest is done in the run's one project, as without the profile.
//
// The instance policy: when RPA_POLICY_FILE names an absolute path where this runs and nothing is there yet, the policy
// is written there (checked first, never over a file); when the file is there, only this run's key is added to its
// trusted keys (keys trust, which changes nothing when the policy lists none), and the rest is printed. Otherwise the
// whole policy is printed, to put in the file.
import { writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ACCEPT_HMAC_UNTIL } from '../../engine/src/lane/trust.js';
import { KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS, MAX_TRUSTED_KEYS } from '../../engine/src/sign3.js';
import { parseInstancePolicy, POLICY_FILE_ENV, type PolicyEngine } from '../nodes/Playwright/policy.js';
import { detail, say, Stop } from './io.mjs';
import { keysCommand } from './keys.mjs';
import { clean, type Client } from './n8n-api.mjs';
import { record, type Ref } from './ownership.mjs';

export const PROFILE_PROJECTS = { approvals: 'RPA approvals', bots: 'RPA bots' } as const;
export const NO_PROJECTS = 'This n8n has no projects, so approvals and bots cannot be separated here: the profile sets up the rest in your project, as setup does without it.';
const ENGINE: PolicyEngine = { keyFingerprintOf, KeyInputError, MAX_TRUSTED_KEYS, ACCEPT_HMAC_UNTIL, MAX_APPROVAL_DAYS };

export interface ProfileProjects { approvals: Ref; bots: Ref }

/** The two projects: each the one team project of its exact name, else made now. An n8n without projects: 'none'. */
export async function profileProjects(client: Client): Promise<ProfileProjects | 'none'> {
  const listed = await client.listAll('/projects');
  if (!listed.ok) {
    if (listed.response.status === 403 && /licen[cs]e/i.test(client.reason(listed.response))) return 'none';
    throw new Stop(`Could not list n8n's projects (${client.reason(listed.response)}). --profile enterprise needs an API key with the scopes project:list and project:create. Nothing was changed.`);
  }
  const one = async (name: string): Promise<Ref> => {
    const same = listed.items.filter((p) => p?.type === 'team' && p?.name === name);
    if (same.length > 1) throw new Stop(`n8n has ${same.length} projects named "${name}" (ids ${same.map((p) => clean(p.id)).join(', ')}), and this command cannot tell which one is meant. Rename all but one in n8n, then run this again. Nothing was changed.`, 2);
    if (same.length === 1) {
      detail(`reused   project "${name}" (id ${clean(same[0].id)})`);
      return { id: String(same[0].id), name };
    }
    const r = await client.api('POST', '/projects', { name });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the project "${name}" (${client.reason(r)}). --profile enterprise needs an API key with the scope project:create, as the owner or an admin.`);
    detail(`created  project "${name}" (id ${clean(r.json.id)})`);
    record.made.push(`the project "${name}"`);
    return { id: String(r.json.id), name };
  };
  return { approvals: await one(PROFILE_PROJECTS.approvals), bots: await one(PROFILE_PROJECTS.bots) };
}

/** The instance policy the profile asks for, from what this run knows: its key pair, the browser, RPA Control. */
export function profilePolicy(o: { fingerprint?: string; browserUrl?: string; controlUrl?: string }): Record<string, unknown> {
  // The policy lists a service by its scheme, host and port only, without the path the credential may have.
  const origin = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.host}`; };
  const browserUrl = o.browserUrl ? origin(o.browserUrl) : undefined;
  const controlUrl = o.controlUrl ? origin(o.controlUrl) : undefined;
  return {
    version: 1,
    ...(o.fingerprint ? { signing: { trustedKeys: [o.fingerprint] } } : {}),
    ...(browserUrl || controlUrl ? {
      services: { ...(browserUrl ? { browser: [{ url: browserUrl }] } : {}), ...(controlUrl ? { control: [{ url: controlUrl }] } : {}) },
    } : {}),
    desktop: { direct: false },
  };
}

/**
 * Puts the policy where n8n reads it, when that is here and safe: a new file at RPA_POLICY_FILE, or this run's key added
 * to the file there. Returns the step for "Left for you".
 */
export async function placePolicy(policy: Record<string, unknown>, fingerprint: string | undefined, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const text = `${JSON.stringify(policy, null, 2)}\n`;
  const parsed = await parseInstancePolicy(Buffer.from(text, 'utf8'), ENGINE);
  if (!parsed.ok) return `Write the instance policy by hand (docs/reference/instance-policy.md) and set ${POLICY_FILE_ENV} to its path on every n8n process that runs workflows: the one this run made is not valid (${parsed.problem}).`;
  const everywhere = 'on every n8n process that runs workflows (the main instance, every worker and webhook processor)';
  const readOnly = "mounted read-only, so that n8n's user cannot change it";
  const printed = `Put this instance policy in a file ${readOnly}, and set ${POLICY_FILE_ENV} to its absolute path ${everywhere}: ${JSON.stringify(policy)}`;
  const path = env[POLICY_FILE_ENV]?.trim();
  if (!path || !isAbsolute(path)) return printed;
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o644 });
    say(`Wrote the instance policy to ${path}: ${Object.keys(policy).filter((k) => k !== 'version').join(', ')}.`);
    return `The instance policy is in ${path}. Make that file ${readOnly}, and set ${POLICY_FILE_ENV}=${path} ${everywhere}.`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return `${printed} (${path} could not be written here.)`;
  }
  // A policy there already: only this run's key is added (keys trust), and only when the policy lists trusted keys.
  let added = '';
  if (fingerprint) {
    const trust = await keysCommand(['trust', fingerprint, '--policy-file', path], env);
    const env2 = trust.env as { ok: boolean; data?: { changed?: string }; error?: { message?: string } };
    added = env2.ok ? ` keys trust: ${env2.data?.changed ?? ''}` : ` keys trust did not add this run's key: ${env2.error?.message ?? ''}`;
  }
  return `${path} holds an instance policy already, which this run did not replace.${added} Make it hold at least: ${JSON.stringify(policy)}, and keep ${POLICY_FILE_ENV}=${path} ${everywhere}.`;
}

/** The steps outside n8n's API: one numbered list, each with the value to set and where. */
export function leftForYou(o: {
  projects?: ProfileProjects;
  /** The credentials in "RPA bots" that the approval workflows use (by name and id). */
  share: Ref[];
  /** The agent's workflow, when this run made or kept it in "RPA bots". */
  entry?: Ref;
  policyStep: string;
}): string[] {
  const steps: string[] = [];
  if (o.projects) {
    steps.push(`Invite the coding agent's n8n user as a Member (Settings → Users → Invite, role Member), add it to the project "${o.projects.bots.name}" as Editor (the project's Settings → Members), and connect the n8n MCP with that user, never with the owner or an admin.`);
    if (o.share.length) {
      steps.push(`Share ${o.share.map((c) => `"${clean(c.name, c.id)}" (id ${clean(c.id)})`).join(', ')} with the project "${o.projects.approvals.name}" (each credential's Sharing tab in n8n): the import form uses them, and they stay in "${o.projects.bots.name}", where the bots run.`);
    }
    if (o.entry) {
      steps.push(`Import "RPA: Approve by email" into "${o.projects.approvals.name}" if it is not there, and set its Settings → This workflow can be called by to allow "${clean(o.entry.name)}" (id ${clean(o.entry.id)}), which is in "${o.projects.bots.name}": the agent's approve sends steps there.`);
    }
  }
  steps.push(o.policyStep);
  steps.push('Make the services refuse an n8n process without the policy: BROWSER_GATE_REQUIRE_POLICY=1 on the browser service (Helm requirePolicy: true; Terraform require_policy = true), and RPA_CONTROL_REQUIRE_POLICY=1 on RPA Control (Helm control.requirePolicy: true; Terraform require_policy = true in the RPA Control module, control.require_policy in k8s-browser).');
  steps.push('Turn on Approve each new machine in RPA Control: RPA_CONTROL_APPROVE_NEW_MACHINES=1 (Helm control.approveNewMachines: true; Terraform approve_new_machines = true in the RPA Control module, control.approve_new_machines in k8s-browser). Then let each machine in with npx n8n-nodes-rpa control approve <name>.');
  return ['', 'Left for you:', ...steps.map((s, i) => `  ${i + 1}. ${s}`), 'npx n8n-nodes-rpa check layout shows what is still open.'];
}
