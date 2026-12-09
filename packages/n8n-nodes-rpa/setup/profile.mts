// `setup --profile enterprise`: a new n8n set up so that the people who edit bots cannot approve them. With n8n's
// projects (a licence feature) it makes, or reuses by their exact names, two team projects: "RPA approvals" holds the
// import form and RPA Step Signing; "RPA bots" holds every other credential the run makes (RPA Step Verification, RPA
// Browser, RPA Control, the desktop runner, the sample site's Site Login), once, where the bots run, and the coding
// agent's workflow. A project of either name that is there already is reused only after its members are read
// (profileProjects says how). n8n's public API cannot share a credential, so the share with "RPA approvals" is a step for the
// person, as are the switches that live outside n8n (the instance policy file on every n8n process, the services' policy
// switches, Approve each new machine): every one is in one numbered list at the end, "Left for you", each with the value
// to set and where. A credential this run makes that holds a secret and has the switch gets Require Instance Policy on.
// An n8n without projects: said in one line, and the rest is done in the run's one project, as without the profile.
//
// The instance policy requires approvals (signing.required): Run Steps then runs only approved steps, and AI repair of
// desktop bots does not start. It always lists the key that approves steps in signing.trustedKeys: the key pair this run
// made, or the one it reused, read from n8n's tests of RPA Step Signing and RPA Step Verification as check layout reads
// them. Without that fingerprint no policy is written or printed, and the step says how to get it. When RPA_POLICY_FILE
// names an absolute path where this runs and nothing is there yet, the policy is written there (checked first, never
// over a file); when the file is there, the step says whether it lists trusted keys, and this run's key is added to them
// (keys trust) when it lists some, or when it requires approvals and lists none, which is not valid and is said first.
// A file that does not require approvals is never switched to it here: the step says so and gives the line. Otherwise
// the whole policy is printed, to put in the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { AI_POLICY_VALUES } from '../../engine/src/ai-setting.js';
import { KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS, MAX_TRUSTED_KEYS } from '../../engine/src/sign3.js';
import { parseInstancePolicy, POLICY_FILE_ENV, REQUIRED_WITHOUT_TRUSTED_KEYS, type PolicyEngine } from '../nodes/Playwright/policy.js';
import { detail, say, Stop } from './io.mjs';
import { keysCommand } from './keys.mjs';
import { clean, type Client } from './n8n-api.mjs';
import { record, type Ref } from './ownership.mjs';

export const PROFILE_PROJECTS = { approvals: 'RPA approvals', bots: 'RPA bots' } as const;
export const NO_PROJECTS = 'This n8n has no projects, so approvals and bots cannot be separated here: the profile sets up the rest in your project, as setup does without it.';
const ENGINE: PolicyEngine = { keyFingerprintOf, KeyInputError, MAX_TRUSTED_KEYS, MAX_APPROVAL_DAYS, AI_POLICY_VALUES };

export interface ProfileProjects {
  approvals: Ref;
  bots: Ref;
  /** What n8n's API showed, or would not show, of who was in "RPA bots" already: to look at by hand. */
  lookAt: string[];
}

/**
 * The two projects: each the one team project of its exact name, else made now. An n8n without projects: 'none'.
 *
 * A project of that name may be there already, made by anyone who may make projects, or left from a trial. Its members
 * are read before it is reused (by name and role only). "RPA approvals" is where the key that signs approvals goes: it
 * is reused only when nobody but the API key's owner is in it, and otherwise, or when n8n will not list its members,
 * this stops before anything is written. "RPA bots" is where people edit bots, so it is reused whoever is in it, and
 * its members are listed to look at.
 */
export async function profileProjects(client: Client, userId: string | undefined): Promise<ProfileProjects | 'none'> {
  const listed = await client.listAll('/projects');
  if (!listed.ok) {
    if (listed.response.status === 403 && /licen[cs]e/i.test(client.reason(listed.response))) return 'none';
    throw new Stop(`Could not list n8n's projects (${client.reason(listed.response)}). --profile enterprise needs an API key with the scopes project:list and project:create. Nothing was changed.`);
  }
  const lookAt: string[] = [];
  const renameIt = 'rename that project in n8n (its Settings), so that this run makes a new one';
  // The project of that name, when there is one, with who is in it besides the API key's owner.
  const existing = async (name: string): Promise<{ ref: Ref; others: string[] | { refused: string } } | undefined> => {
    const same = listed.items.filter((p) => p?.type === 'team' && p?.name === name);
    if (same.length > 1) throw new Stop(`n8n has ${same.length} projects named "${name}" (ids ${same.map((p) => clean(p.id)).join(', ')}), and this command cannot tell which one is meant. Rename all but one in n8n, then run this again. Nothing was changed.`, 2);
    if (!same.length) return undefined;
    const ref = { id: String(same[0].id), name };
    const members = await client.listAll(`/projects/${encodeURIComponent(ref.id)}/users`);
    if (!members.ok) return { ref, others: { refused: client.reason(members.response) } };
    const others = members.items
      .filter((m) => userId === undefined || String(m?.id) !== userId)
      .map((m) => `${clean([m?.firstName, m?.lastName].filter((x) => typeof x === 'string' && x.trim()).join(' ') || m?.email || 'a member without a name')} (${clean(m?.role ?? 'no role')})`);
    return { ref, others };
  };
  const approvals = await existing(PROFILE_PROJECTS.approvals);
  if (approvals) {
    const { ref, others } = approvals;
    if (!Array.isArray(others)) {
      throw new Stop(`The name "${ref.name}" is taken by a project that is there already (id ${clean(ref.id)}), and n8n would not list its members (${others.refused}; the API key needs the scope user:list), so this run cannot tell who could use the key that signs approvals there. Nothing was changed. Give the API key the scope user:list, or ${renameIt}, then run this again.`, 2);
    }
    if (others.length) {
      throw new Stop(`The project "${ref.name}" (id ${clean(ref.id)}) is there already, with members besides you: ${others.join(', ')}. The key that signs approvals would go there, where they could use it. Nothing was changed. Either take those people out of "${ref.name}" in n8n (the project's Settings → Members), or ${renameIt}, then run this again.`, 2);
    }
  }
  const bots = await existing(PROFILE_PROJECTS.bots);
  if (bots) {
    const { ref, others } = bots;
    if (!Array.isArray(others)) {
      lookAt.push(`n8n would not list the members of "${ref.name}" (id ${clean(ref.id)}) (${others.refused}; the API key needs the scope user:list): look at them in n8n (the project's Settings → Members), and make sure none of them is in "${PROFILE_PROJECTS.approvals}".`);
    } else if (others.length) {
      lookAt.push(`The project "${ref.name}" (id ${clean(ref.id)}) was there already, with these members: ${others.join(', ')}. Each can edit and run the bots there: make sure none of them is in "${PROFILE_PROJECTS.approvals}" (the project's Settings → Members).`);
    }
  }
  const made = async (name: string): Promise<Ref> => {
    const r = await client.api('POST', '/projects', { name });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the project "${name}" (${client.reason(r)}). --profile enterprise needs an API key with the scope project:create, as the owner or an admin.`);
    detail(`created  project "${name}" (id ${clean(r.json.id)})`);
    record.made.push(`the project "${name}"`);
    return { id: String(r.json.id), name };
  };
  const reused = (ref: Ref) => { detail(`reused   project "${ref.name}" (id ${clean(ref.id)})`); return ref; };
  return {
    approvals: approvals ? reused(approvals.ref) : await made(PROFILE_PROJECTS.approvals),
    bots: bots ? reused(bots.ref) : await made(PROFILE_PROJECTS.bots),
    lookAt,
  };
}

/**
 * The instance policy the profile asks for, from what this run knows: its key pair, the browser, RPA Control, RPA Queue.
 * RPA Queue is listed in services.queue whenever this run makes its credential: without it, services.control set would
 * refuse every RPA Queue address it does not list.
 */
export function profilePolicy(o: { fingerprint: string; browserUrl?: string; controlUrl?: string; queueUrl?: string }): Record<string, unknown> {
  // The policy lists a service by its scheme, host and port only, without the path the credential may have.
  const origin = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.host}`; };
  const browserUrl = o.browserUrl ? origin(o.browserUrl) : undefined;
  const controlUrl = o.controlUrl ? origin(o.controlUrl) : undefined;
  const queueUrl = o.queueUrl ? origin(o.queueUrl) : undefined;
  return {
    version: 1,
    // Approvals required: Run Steps runs only approved steps, whatever a node's Require Signed Steps says, and only
    // those approved with the key this run made or found.
    signing: { trustedKeys: [o.fingerprint], required: true },
    ...(browserUrl || controlUrl || queueUrl ? {
      services: {
        ...(browserUrl ? { browser: [{ url: browserUrl }] } : {}), ...(controlUrl ? { control: [{ url: controlUrl }] } : {}), ...(queueUrl ? { queue: [{ url: queueUrl }] } : {}),
      },
    } : {}),
    desktop: { direct: false },
  };
}

/**
 * Puts the policy where n8n reads it, when that is here and safe: a new file at RPA_POLICY_FILE, or this run's key added
 * to the file there. Returns the step for "Left for you".
 */
export async function placePolicy(policy: Record<string, unknown>, fingerprint: string, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const text = `${JSON.stringify(policy, null, 2)}\n`;
  const parsed = await parseInstancePolicy(Buffer.from(text, 'utf8'), ENGINE);
  if (!parsed.ok) return `Write the instance policy by hand (docs/reference/instance-policy.md) and set ${POLICY_FILE_ENV} to its path on every n8n process that runs workflows: the one this run made is not valid (${parsed.problem}).`;
  const printed = `Put this instance policy in a file ${READ_ONLY}, and set ${POLICY_FILE_ENV} to its absolute path ${EVERYWHERE}: ${JSON.stringify(policy)}. ${REQUIRED}`;
  const path = env[POLICY_FILE_ENV]?.trim();
  if (!path || !isAbsolute(path)) return printed;
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o644 });
    say(`Wrote the instance policy to ${path}: ${Object.keys(policy).filter((k) => k !== 'version').join(', ')}.`);
    return `The instance policy is in ${path}. Make that file ${READ_ONLY}, and set ${POLICY_FILE_ENV}=${path} ${EVERYWHERE}. ${REQUIRED}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return `${printed} (${path} could not be written here.)`;
  }
  return `${await policyThere(path, fingerprint, env)} Make it hold at least: ${JSON.stringify(policy)}, and keep ${POLICY_FILE_ENV}=${path} ${EVERYWHERE}.`;
}

const EVERYWHERE = 'on every n8n process that runs workflows (the main instance, every worker and webhook processor)';
const READ_ONLY = "mounted read-only, so that n8n's user cannot change it";
const REQUIRED = 'Run Steps then runs only approved steps, and AI repair of desktop bots does not start (signing.required).';

/**
 * A policy file there already, which this run never replaces: what it says about trusted keys and approvals, and this
 * run's key added to its trusted keys (keys trust) when it lists some, or when it requires approvals and lists none
 * (then it is not valid, and that is said first). Whether it requires approvals is the operator's: never switched here.
 */
async function policyThere(path: string, fingerprint: string | undefined, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const trustCommand = `npx n8n-nodes-rpa keys trust ${fingerprint ?? '<fingerprint>'} --policy-file ${path}`;
  const trust = async (): Promise<string> => {
    const r = (await keysCommand(['trust', fingerprint as string, '--policy-file', path], env)).env as { ok: boolean; data?: { changed?: string }; error?: { message?: string } };
    return r.ok ? ` keys trust: ${r.data?.changed ?? ''}` : ` keys trust did not add this run's key: ${r.error?.message ?? ''}`;
  };
  let parsed: Awaited<ReturnType<typeof parseInstancePolicy>>;
  try {
    parsed = await parseInstancePolicy(readFileSync(path), ENGINE);
  } catch {
    parsed = { ok: false, problem: 'it could not be read here' };
  }
  const notReplaced = `${path} holds an instance policy already, which this run did not replace.`;
  if (!parsed.ok && parsed.problem === REQUIRED_WITHOUT_TRUSTED_KEYS) {
    const head = `${path} requires approvals (signing.required) and lists no trusted key (signing.trustedKeys), so it is not valid and no RPA node runs under it until it lists the key that approves steps: ${trustCommand}.`;
    return `${head} This run did not replace it.${fingerprint ? await trust() : ''}`;
  }
  if (!parsed.ok) return `${notReplaced} It is not a valid instance policy (${parsed.problem}), so no RPA node runs under it until it is fixed.`;
  const count = parsed.policy.trustedKeys.length;
  const lists = count
    ? ` It lists ${count} trusted ${count === 1 ? 'key' : 'keys'} (signing.trustedKeys).`
    : ` It lists no trusted keys (signing.trustedKeys), so every This Instance key of RPA Step Verification approves steps: to name the keys that do, ${trustCommand}.`;
  // Only to a list that is there: a first key would leave out every other key this policy trusts now.
  const added = fingerprint && count ? await trust() : '';
  const notRequired = parsed.policy.signingRequired ? ''
    : ` It does not require approvals, so a bot editor can still turn Require Signed Steps off: add "required": true to its "signing" object${count ? '' : ', once it lists a trusted key'}. ${REQUIRED}`;
  return `${notReplaced}${lists}${added}${notRequired}`;
}

/**
 * The step when this run has no fingerprint of the key that approves steps (it reused a signing key and could not read
 * it): no policy is written or printed, as one that requires approvals must list that key. What to do, and what a
 * policy file there already holds.
 */
export async function noKeyStep(why: string, signing: Ref, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const signingName = `"${clean(signing.name, signing.id)}" (id ${clean(signing.id)})`;
  const step = `No instance policy was written or printed: it would require approvals, which needs the key that makes them in signing.trustedKeys, and this run could not tell that key (${why}). In n8n, open RPA Step Signing ${signingName} and press Test: it names the key's fingerprint. Then run this again, or put that fingerprint in signing.trustedKeys of the instance policy with "required": true (npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file> adds it to a policy file), and set ${POLICY_FILE_ENV} to its path ${EVERYWHERE}.`;
  const path = env[POLICY_FILE_ENV]?.trim();
  if (!path || !isAbsolute(path)) return step;
  let there: string;
  try {
    readFileSync(path);
    there = await policyThere(path, undefined, env);
  } catch {
    return step;
  }
  // A policy there that is not valid for want of a trusted key comes first.
  return there.startsWith(`${path} requires approvals`) ? `${there} ${step}` : `${step} ${there}`;
}

/** The steps outside n8n's API: one numbered list, each with the value to set and where. */
export function leftForYou(o: {
  projects?: ProfileProjects;
  /** The credentials in "RPA bots" that the approval workflows use (by name and id). */
  share: Ref[];
  /** The agent's workflow, when this run made or kept it in "RPA bots". */
  entry?: Ref;
  /** The entry's Check Only has no RPA Step Verification: this run had none to pick (none, or several and no terminal). */
  entryNeedsVerify?: boolean;
  policyStep: string;
}): string[] {
  const steps: string[] = [];
  if (o.projects) {
    steps.push(`Invite the coding agent's n8n user as a Member (Settings → Users → Invite, role Member), add it to the project "${o.projects.bots.name}" as Editor (the project's Settings → Members), and connect the n8n MCP with that user, never with the owner or an admin.`);
    if (o.share.length) {
      steps.push(`Share ${o.share.map((c) => `"${clean(c.name, c.id)}" (id ${clean(c.id)})`).join(', ')} with the project "${o.projects.approvals.name}" (each credential's Sharing tab in n8n): the import form uses them, and they stay in "${o.projects.bots.name}", where the bots run.`);
    }
    if (o.entry && o.entryNeedsVerify) {
      steps.push(`Pick an RPA Step Verification on "Check the active version", "Try steps" and "Import for approval" of "${clean(o.entry.name)}" (id ${clean(o.entry.id)}) in n8n, then publish it: the agent entry holds no key that can approve, and checks approved steps with that credential.`);
    }
    if (o.entry) {
      steps.push(`Import "RPA: Approve by email" into "${o.projects.approvals.name}" if it is not there, and set its Settings → This workflow can be called by to allow "${clean(o.entry.name)}" (id ${clean(o.entry.id)}), which is in "${o.projects.bots.name}": the agent's approve sends steps there. Pick it on the import form's Approve steps, then run this again: the agent entry finds it there.`);
    }
    // Each project has its own playwright_runs: RPA: Operations cleans only its own project's, and is the Error Workflow
    // only of the workflows n8n lets call it (its own project's, as shipped). One in each project; every run keeps both.
    // In "RPA bots" no RPA: Approve by email lends Send alert its mail account: the first --alerts there makes the
    // workflow and stops with exit 2 (alerts.mts), and the second, once a person picked one, publishes it.
    steps.push(`Set up RPA: Operations in each project, with the address its alerts go to. For "${o.projects.bots.name}" (the bots' run log, their failures and the machines): run npx n8n-nodes-rpa setup --alerts <address> --project-id ${clean(o.projects.bots.id)}, which makes it there and stops with exit 2, as no mail account is picked on its Send alert yet; pick an SMTP account there in n8n, then run the same command again to publish it, and set it as the Error Workflow of each bot there. For "${o.projects.approvals.name}" (old step rows and the approved versions): the same command with --project-id ${clean(o.projects.approvals.id)}, once RPA: Approve by email there has its mail account. Each run of setup --profile enterprise keeps both up to date.`);
  }
  steps.push(o.policyStep);
  steps.push('Make the services refuse an n8n process without the policy: BROWSER_GATE_REQUIRE_POLICY=1 on the browser service (Helm requirePolicy: true; Terraform require_policy = true), and RPA_CONTROL_REQUIRE_POLICY=1 on RPA Control (Helm control.requirePolicy: true; Terraform require_policy = true in the RPA Control module, control.require_policy in k8s-browser).');
  steps.push('Turn on Approve each new machine in RPA Control: RPA_CONTROL_APPROVE_NEW_MACHINES=1 (Helm control.approveNewMachines: true; Terraform approve_new_machines = true in the RPA Control module, control.approve_new_machines in k8s-browser). Then let each machine in with npx n8n-nodes-rpa control approve <name>.');
  const lookAt = o.projects?.lookAt ?? [];
  return [
    '', 'Left for you:', ...steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...(lookAt.length ? ['Could not check:', ...lookAt.map((l) => `  - ${l}`)] : []),
    'npx n8n-nodes-rpa check layout shows what is still open.',
  ];
}
