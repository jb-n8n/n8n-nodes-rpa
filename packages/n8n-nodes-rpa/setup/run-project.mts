// The setup run's second phase: the credentials and workflows n8n lists, the workflows of this run's names, the project
// this run works in (--project-id, the profile's projects, or the key owner's personal project), the shipped workflows
// brought up to this version (sync.mts), and the One-Time Code Workflow --code-workflow names.
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { SHIPPED_WORKFLOWS, stampOf } from '../nodes/Playwright/shipped-workflows.js';
import { say, Stop } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { FORM, type Inputs, SIGNING } from './options.mjs';
import { ownerEntryProject, personalProject, projectOf, setProject, shared } from './ownership.mjs';
import { NO_PROJECTS, profileProjects } from './profile.mjs';
import type { Start } from './run-start.mjs';
import { SYNCED, syncShipped } from './sync.mjs';
import { codeWorkflowRef, NODE, siteFormNames, startsAsForm, WORKFLOW_NAMES } from './template.mjs';

/** What every later phase of the run reads: the inputs, what n8n lists, the project and its sides, the code workflow. */
export async function findProject(inputs: Inputs, start: Start) {
  const { client, options } = inputs;
  const { basic, siteForm, baseName, wantPath } = start;
  const list = await client.listAll('/credentials');
  if (!list.ok) {
    const r = list.response;
    throw new Stop(r.status === 403 || r.status === 404
      ? 'This API key may not list credentials, so this command cannot tell what exists already. Make the API key as the owner or an admin of n8n.'
      : `Could not list the credentials (${client.reason(r)}).`);
  }
  const workflows = await client.listAll('/workflows');
  if (!workflows.ok) throw new Stop(`Could not list the workflows (${client.reason(workflows.response)}).`);

  // The workflows of this run's names: the template's name (or the dated name), or the name up to 0.2.0. A Site Login's
  // own form is found by its name, or by the Site Login's credential id on its node Import steps (the credential may
  // have been renamed since).
  const names = siteForm ? siteFormNames(options.siteLogin as string) : WORKFLOW_NAMES;
  const siteIds = new Set(siteForm ? list.items.filter((c) => c?.type === CREDENTIALS.siteLogin && c?.name === options.siteLogin).map((c) => String(c.id)) : []);
  const carriesSite = (w: any) => startsAsForm(String(w?.name ?? ''))
    && siteIds.has(String(w?.nodes?.find((n: any) => n?.name === NODE.importSteps)?.credentials?.[CREDENTIALS.siteLogin]?.id));
  // The first import form under another name: found by its stamp (a Site Login's own form keeps a name that says so).
  const renamedFirst = (w: any) => !siteForm && !startsAsForm(String(w?.name ?? '')) && stampOf(w)?.id === SHIPPED_WORKFLOWS.importForm.id;
  // An archived workflow is not counted: n8n's API and its command line both list it, with isArchived true.
  const named = workflows.items.filter((w) => w?.isArchived !== true && (names.test(String(w?.name ?? '')) || carriesSite(w) || renamedFirst(w)));

  // The project this run works in. Without --project-id, the key owner's personal project, learned from a workflow that
  // lives there; when none does, it is learned from the workflow this run makes, before any credential is chosen. Through
  // n8n's command line, the personal project that holds these workflows, when the person says it is theirs.
  // --profile enterprise: its two projects, made or reused by name (profile.mts); without n8n's projects, said once.
  const profile = options.profile ? await profileProjects(client, inputs.userId) : undefined;
  if (profile === 'none') say(NO_PROJECTS);
  const projects = profile && profile !== 'none' ? profile : undefined;
  if (projects) inputs.profileBots = projects.bots.id;
  const projectId = projects?.approvals.id ?? options.projectId;
  shared.reuse = options.reuseProject;
  // Through n8n's command line, its owner's personal project, named by n8n's own tables (readInputs): what its import uses
  // by default. A project found holding these names is never taken for this run's: what another project holds goes
  // through the same question as on the API key way.
  const own = inputs.cli?.ownership;
  let home = projectId ?? (own ? own.ownerProject.id : await personalProject(client, workflows.items, inputs.userId));
  if (own) setProject(projectId ? own.projects.get(projectId) : own.ownerProject, home as string, inputs.userId, !projectId);
  else if (projectId) setProject(projects ? { ...projects.approvals, type: 'team' } : await projectOf(client, workflows.items, projectId), projectId, inputs.userId);
  // The profile keeps every credential but the signing key and the form's login in "RPA bots", where the bots run: found
  // there (sideOf) and made there (createIn). Without the profile both are this run's project, as before.
  const bots = projects?.bots.id;
  const botsSide = (spec: { name: string }) => bots !== undefined && spec !== SIGNING && spec !== FORM;
  const sideOf = (spec: { name: string }) => (botsSide(spec) ? bots : home);
  const createIn = (spec: { name: string }) => (botsSide(spec) ? bots : projectId);
  // Every other shipped workflow the project has (RPA: Approve by email, One-time sign-in code, Operations, the examples):
  // brought up to this version when it is an older version's copy, asked about when somebody changed it (sync.mts). With
  // the profile, those of "RPA bots" too.
  await syncShipped({ client, workflows: workflows.items, home }, SYNCED);
  if (bots !== undefined) await syncShipped({ client, workflows: workflows.items, home: bots }, SYNCED);
  // --code-workflow: found by its name before anything is made, as a literal pick (never an expression).
  const code = options.codeWorkflow !== undefined ? codeWorkflowRef(workflows.items, options.codeWorkflow, home) : undefined;
  // The project is not known yet (no workflow tells it): the one of that name is used only when n8n says it is in the
  // API key owner's personal project, as personalProject checks a project. Otherwise nothing is made (fail closed).
  if (code && !home) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(code.ref.id)}`);
    const project = r.status === 200 ? ownerEntryProject(r.json) : undefined;
    const mine = project?.type === 'personal' && inputs.userId !== undefined && project.creatorId === inputs.userId;
    if (!mine) throw new Stop(`--code-workflow: n8n does not say that "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is in your own project, so it is not used. Give the name of a One-Time Code Workflow your project owns, or pick it on "${NODE.importSteps}" in n8n. Nothing was changed.`, 2);
  }
  if (code && !code.published) say(`Note: the One-Time Code Workflow "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is not published: publish it in n8n, or a sign-in that asks for a code stops.`);
  return {
    inputs, client, options, basic, siteForm, baseName, wantPath, list, workflows, named, projects, projectId, bots, sideOf, createIn, code,
    // Learned later when no workflow tells it (run-form.mts decideForm sets it): sideOf reads it here, as it is then.
    get home() {
      return home;
    },
    set home(value) {
      home = value;
    },
  };
}

export type RunContext = Awaited<ReturnType<typeof findProject>>;
