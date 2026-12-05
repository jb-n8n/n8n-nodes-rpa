// `npx n8n-nodes-rpa setup --queue <url>` with no option of the form (options.mts WITH_QUEUE_ONLY): only the RPA Queue
// credential, which the work queue nodes of version 2.1 and the RPA Queue Trigger 1.1 read. It makes it in this run's
// project from --queue and the client key (RPA_QUEUE_KEY or --queue-key-file), or keeps the one the project has as it is,
// and tests it as the node tests it (control.mts setupControl). It makes no form, no key pair and no workflow, and asks
// for no approver. The project is the one --project-id names, else n8n's owner's personal project on n8n's command line
// way, else the API key owner's personal project as a workflow there tells it; when nothing tells it, the run stops
// rather than make a credential it could not find again. A credential found in a shared project is used only as the
// rest of the setup command uses what it finds there (ownership.mts useFound). Exit 0 once the credential is made or
// kept, whatever its test says (the closing lines say it), as with --control.
import { closingControl, QUEUE_SETUP, setupControl } from './control.mjs';
import { say, Stop } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { type Inputs, QUEUE } from './options.mjs';
import { byType, keyAdvice, personalProject, projectOf, setProject, shared, useFound } from './ownership.mjs';
import { nameAndId } from './run-shared.mjs';

/** Why a run with --queue alone stops when n8n does not tell which project is the API key owner's. */
export const QUEUE_NO_PROJECT = "This run cannot tell which project is yours: n8n's API names your personal project only through a workflow in it, and it has none. Give --project-id <the id of your project>, or run the setup command once without --queue first, which makes the import form there. Nothing was changed.";

/** The RPA Queue credential, made or kept, and tested; the closing lines. Returns the exit code. */
export async function setupQueue(inputs: Inputs, check: () => Promise<void>): Promise<number> {
  const { client, options } = inputs;
  await check();
  const credentials = await client.listAll('/credentials');
  if (!credentials.ok) {
    const r = credentials.response;
    throw new Stop(r.status === 403 || r.status === 404
      ? 'This API key may not list credentials, so this command cannot tell what exists already. Make the API key as the owner or an admin of n8n.'
      : `Could not list the credentials (${client.reason(r)}).`);
  }
  const workflows = await client.listAll('/workflows');
  if (!workflows.ok) throw new Stop(`Could not list the workflows (${client.reason(workflows.response)}).`);
  const own = inputs.cli?.ownership;
  const home = options.projectId ?? (own ? own.ownerProject.id : await personalProject(client, workflows.items, inputs.userId));
  if (home === undefined) throw new Stop(QUEUE_NO_PROJECT, 2);
  // Whether the project is shared, said in this run's own words: there is no form or signing key here.
  shared.announced = true;
  shared.reuse = options.reuseProject;
  if (own) setProject(options.projectId !== undefined ? own.projects.get(options.projectId) : own.ownerProject, home, inputs.userId, options.projectId === undefined);
  else if (options.projectId !== undefined) setProject(await projectOf(client, workflows.items, options.projectId), options.projectId, inputs.userId);
  if (shared.is) say(`The project ${shared.label} is shared: everyone in it who may use its credentials can use the RPA Queue credential this command sets up there, and so every queue its client key names.`);

  // The project's RPA Queue, by its type whatever its name; of several none is guessed.
  const found = await byType(credentials.items, QUEUE, home, {
    noPick: (all) => `Your project has several RPA Queue credentials, ${all}, and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.`,
  });
  if (found.mine && !(await useFound([{ kind: 'credential', name: String(found.mine.name), id: String(found.mine.id) }]))) {
    say(`left alone in the shared project: credential id ${clean(found.mine.id)}. This run makes its own.`);
    found.others.push(found.mine);
    found.mine = undefined;
  }
  const made = await setupControl(inputs, found, options.projectId, QUEUE_SETUP);
  if (!found.mine) say(`Made "${QUEUE.name}".`);
  for (const line of closingControl(made.test, made.ref, QUEUE_SETUP)) say(line);
  if (!inputs.cli) say(keyAdvice(inputs.keyExpires));
  say(`Next: pick ${nameAndId(made.ref)} on the RPA Queue Trigger and the work queue nodes of your new workflows. Workflows saved on 0.3.0 keep RPA Control on theirs.`);
  return 0;
}
