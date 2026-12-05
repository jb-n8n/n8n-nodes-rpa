// The setup run's third phase: the form this run may reuse, from this project's workflows of this run's names
// (chooseWorkflow), and the credentials found in the project (findAll), with one answer for a shared project's set.
// What findAll finds is read live: it finds again once a workflow made here tells the project (run-form.mts decideForm).
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { say, Stop } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { BROWSER, CONTROL, FORM, type Inputs, RUNNER, SIGNING, VERIFY } from './options.mjs';
import {
  byType, leftAlone, noDesktopRunner, noSiteLogin, ownerProject, projectCredentials, type Ref, sameName, shared, useFound,
} from './ownership.mjs';
import type { RunContext } from './run-project.mjs';
import { nameAndId, nodeOf } from './run-shared.mjs';
import { machineName } from './runner.mjs';
import { judge, type Verdict } from './sync.mjs';
import {
  type Changes, credentialProblem, FORM_AUTH, formAuthentication, handChanges010, isForm010, isOwnForm, loadTemplate, NODE, structuralDifference,
  templateChanges, updatedNodes,
} from './template.mjs';

/**
 * A form to bring up to date: how it differs from this version's template, and for a form RPA 0.1.0 made (made010),
 * what a person changed in it since, as 0.1.0's own template tells it (handChanges010).
 */
export interface Update { changes: Changes; made010?: { hand?: Changes; toN8nSignIn: boolean }; since?: Verdict }

/**
 * Where a form this command made stands against what its version shipped (sync.mts judge), with what an update keeps
 * (updatedNodes) not counted as a change.
 */
const formVerdict = (workflow: any): Verdict => judge(workflow, SHIPPED_WORKFLOWS.importForm.id, (t, o) => updatedNodes(o, t), loadTemplate());

/**
 * The workflow this run uses, from this project's workflows of this run's names (ours), newest first, archived ones left
 * out: one that matches the template and signs people in as asked; else one this command made, or RPA 0.1.0 made
 * (isForm010, whatever its sign-in: 0.1.0's forms all had Basic Auth), that differs from this version's template, with
 * its changes (updating: brought up to date when the person agrees, asked later). Says why one this command made that
 * signs in another way is not used. Stops on one that differs, unless --new-workflow; differs is the first one that does.
 */
async function chooseWorkflow(inputs: Inputs, ours: any[], credentials: any[], home: string | undefined, siteForm: boolean, reportOthers: () => void) {
  const { client, options } = inputs;
  const basic = options.formLogin === 'basic';
  let workflow: Record<string, any> | undefined;
  let differs: { id: string; name: string; why: string; active: boolean; made010: boolean; own?: { json: any; update: Update } } | undefined;
  // One that matches the template but signs people in another way (Basic Auth or n8n's sign-in) is not used.
  let otherLogin: Record<string, any> | undefined;
  for (const w of [...ours].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status !== 200 || !Array.isArray(r.json?.nodes)) throw new Stop(`Could not read the workflow "${clean(w.name, w.id)}" (${client.reason(r)}).`);
    // Archived since it was listed: not counted (it cannot be published until someone restores it).
    if (r.json.isArchived === true) continue;
    // Read again, from the workflow itself: it is used only when it still belongs to this project.
    const notMine = ownerProject(r.json, 'workflow') !== home ? 'n8n does not say it belongs to your project' : undefined;
    const credentialWhy = notMine ?? credentialProblem(r.json, credentials, home as string, inputs.profileBots);
    const changes = credentialWhy ? undefined : templateChanges(r.json);
    if (!credentialWhy && !changes) {
      if (formAuthentication(r.json) === FORM_AUTH[options.formLogin]) {
        workflow = r.json;
        break;
      }
      otherLogin ??= r.json;
      continue;
    }
    // One this command made (its name, its project, the template's three nodes, credentials of the project) that
    // differs from this version's template: it may be brought up to date (askUpdate), when it signs in as asked.
    const own = !credentialWhy && changes && isOwnForm(r.json);
    if (own && formAuthentication(r.json) !== FORM_AUTH[options.formLogin]) {
      otherLogin ??= r.json;
      continue;
    }
    // One RPA 0.1.0 made: brought up to date like this command's own, keeping its sign-in; what a person changed in it
    // since is told apart by 0.1.0's own template (handChanges010).
    // Only one that signs people in: a 0.1.0 form whose sign-in was turned off is made fresh, as one of this command's is.
    // Basic Auth (as 0.1.0 made them all) is kept with --form-login basic, or becomes n8n's sign-in as the run asks.
    const auth010 = formAuthentication(r.json);
    const made010 = isForm010(r.json) && (auth010 === FORM_AUTH[options.formLogin] || (auth010 === FORM_AUTH.basic && !basic));
    if (isForm010(r.json) && !made010) {
      otherLogin ??= r.json;
      continue;
    }
    const update: Update | undefined = !credentialWhy && changes && (own || made010)
      ? { changes, ...(made010 ? { made010: { hand: handChanges010(r.json), toN8nSignIn: auth010 !== FORM_AUTH[options.formLogin] } } : { since: formVerdict(r.json) }) } : undefined;
    differs ??= {
      id: String(w.id), name: String(w.name), active: r.json.active === true, made010,
      why: credentialWhy ?? structuralDifference(r.json) ?? "its nodes' settings or connections differ from this version's template",
      ...(update ? { own: { json: r.json, update } } : {}),
    };
  }
  // The form to bring up to date, when the person agrees (asked below, before anything is written).
  let updating: Update | undefined;
  if (!workflow && differs?.own && (!options.newWorkflow || siteForm)) {
    workflow = differs.own.json;
    updating = differs.own.update;
  }
  if (!workflow && otherLogin) {
    const auth = formAuthentication(otherLogin);
    const has = auth === FORM_AUTH.basic ? 'Basic Auth' : auth === FORM_AUTH.n8n ? "n8n's sign-in" : 'no sign-in';
    say(`not used workflow ${nameAndId(otherLogin)}: its form uses ${has}, and this run sets up ${basic ? 'Basic Auth (--form-login basic)' : "n8n's sign-in"}. This run makes a fresh one: unpublish the old one in n8n when you no longer use it.`);
  }
  if (!workflow && differs && !options.newWorkflow) {
    reportOthers();
    const state = differs.active ? 'This run changed nothing: that form is still published at its address.' : 'It is not published, and this run changed nothing.';
    // Only a credential stands in the way of a form this command or RPA 0.1.0 made: never "undo that change" for a
    // change the person did not make.
    const fix = differs.made010 || differs.why.startsWith('a credential') || differs.why.startsWith('n8n does not say')
      ? 'To keep its address, pick credentials of your project on it in n8n, or delete that workflow, and run this again.'
      : 'To keep its address, undo that change in n8n, or delete that workflow, and run this again.';
    const what = differs.made010 ? `was made by RPA 0.1.0, and this run cannot update it: ${differs.why}` : `differs from the template: ${differs.why}`;
    throw new Stop(`The workflow ${nameAndId(differs)} in your project ${what}. ${state} ${fix} --new-workflow makes another form at a new address${options.siteLogin !== undefined ? ", with --site-login a form of that Site Login's own" : ''}.`);
  }
  return { workflow, updating, differs };
}

/** The form this run may reuse and the credentials found in the project, read live by the phases after this one. */
export async function findOurs(ctx: RunContext) {
  const { inputs, options, basic, siteForm, list, named, sideOf } = ctx;
  // The workflow: one of this project's that matches the template.
  const ours = ctx.home ? named.filter((w) => ownerProject(w, 'workflow') === ctx.home) : [];
  // Reported once the project is known (it may be learned from the workflow this run makes).
  const reportOthers = () => { for (const w of named.filter((x) => !ours.includes(x))) leftAlone('workflow', w, '', ctx.home); };
  const chosen = await chooseWorkflow(inputs, ours, list.items, ctx.home, siteForm, reportOthers);
  let { workflow, updating } = chosen;
  const { differs } = chosen;

  // The credentials found in the project: the signing key and the browser by type (the browser's too without
  // --browser-url: a reused workflow may use it), the others by name.
  // The Site Login (--site-login) is found the same way, and only picked: it must be there.
  const SITE = options.siteLogin !== undefined ? { name: options.siteLogin, type: CREDENTIALS.siteLogin } : undefined;
  // The RPA Desktop Runner: the one --desktop-runner names; else made from the Connection Line; else, when the project
  // has exactly one, that one, whatever its name (n8n names one made by hand "RPA Desktop Runner account"). A Connection
  // Line for one the project has may replace its line (offerLine).
  const DESKTOP = options.desktopRunner !== undefined ? { name: options.desktopRunner, type: RUNNER.type } : undefined;
  // A line for a machine of its own: the credential a second Windows machine gets, named for it (askMachine).
  const MACHINE = inputs.line && !DESKTOP ? { name: machineName(inputs.line), type: RUNNER.type } : undefined;
  const specs = [...(basic ? [FORM] : []), SIGNING, VERIFY, ...(DESKTOP ? [DESKTOP] : inputs.line ? [RUNNER] : []), ...(MACHINE ? [MACHINE] : []), BROWSER, ...(SITE ? [SITE] : []), ...(inputs.control ? [CONTROL] : [])];
  let runners: any[] = [];
  // The project's own RPA Control credentials, for the closing lines only (controlLines): never another project's.
  let controls: any[] = [];
  let found = new Map<string, { mine?: any; others: any[] }>();
  // The project's only RPA Desktop Runner, when it has exactly one and no other is named: found beside `found`.
  let onlyRunner: { mine?: any; others: any[] } | undefined;
  // The RPA Step Signing and the RPA Browser are found by their type, whatever their name (byType); the rest by name.
  const browserOnForm = () => {
    const id = workflow ? nodeOf(workflow, NODE.importSteps)?.credentials?.[BROWSER.type]?.id : undefined;
    return id === undefined || id === null ? undefined : String(id);
  };
  // The project's RPA Step Verification credentials, when it has several and none was picked.
  let verifyNotPicked: string | undefined;
  const findAll = async () => {
    found = new Map();
    verifyNotPicked = undefined;
    for (const spec of specs) {
      if (spec === SIGNING) {
        found.set(spec.name, await byType(list.items, SIGNING, ctx.home, {
          named: options.signingKey,
          why: 'Bots signed with one key do not run with another: pick the one your bots were approved with.',
          noPick: (all) => `Your project has several RPA Step Signing credentials, ${all}, and this command does not pick one by guess: bots signed with one key do not run with another. Name the one your bots were approved with: --signing-key "<its name>". Nothing was changed.`,
        }));
      } else if (spec === VERIFY) {
        // RPA Step Verification, by its type: the project's only one; of several none is guessed, and none is made beside them.
        found.set(spec.name, await byType(list.items, VERIFY, sideOf(VERIFY), {
          noPick: (all) => {
            verifyNotPicked = all;
            return undefined;
          },
        }));
      } else if (spec === BROWSER) {
        found.set(spec.name, await byType(list.items, BROWSER, sideOf(BROWSER), {
          preferId: browserOnForm(),
          noPick: (all) => {
            if (inputs.browser || inputs.browserWithoutToken) return `Your project has several RPA Browser credentials, ${all}, and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.`;
            say(`not picked: your project has several RPA Browser credentials, ${all}, and without a terminal this run picks none. Pick one on "${NODE.importSteps}" in n8n.`);
            return undefined;
          },
        }));
      } else if (spec === CONTROL) {
        // RPA Control, by its type as the browser: the project's only one is kept, of several none is guessed.
        found.set(spec.name, await byType(list.items, CONTROL, sideOf(CONTROL), {
          noPick: (all) => `Your project has several RPA Control credentials, ${all}, and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.`,
        }));
      } else if (spec === FORM) {
        // The form's Basic Auth login: this command's "RPA import form", else the one on the form found when the project
        // owns it (a form 0.1.0 made has its own, whatever its name).
        const byName = sameName(list.items, FORM, ctx.home);
        const onForm = workflow ? nodeOf(workflow, NODE.form)?.credentials?.httpBasicAuth?.id : undefined;
        const login = byName.mine || onForm === undefined || onForm === null ? undefined : projectCredentials(list.items, FORM.type, ctx.home).find((c) => String(c.id) === String(onForm));
        found.set(spec.name, login ? { mine: login, others: byName.others } : byName);
      } else {
        found.set(spec.name, sameName(list.items, spec, sideOf(spec)));
      }
    }
    onlyRunner = undefined;
    controls = projectCredentials(list.items, CONTROL.type, sideOf(CONTROL));
    // The sample site's Site Login is made when the project has none of its name; any other is only picked.
    if (SITE && !options.sampleSite && !found.get(SITE.name)?.mine) throw new Stop(noSiteLogin(SITE.name, list.items, sideOf(SITE)), 2);
    if (DESKTOP && !found.get(DESKTOP.name)?.mine) throw new Stop(noDesktopRunner(DESKTOP.name, list.items, sideOf(DESKTOP)), 2);
    // --browser-url without a token makes no RPA Browser: it needs the project's own, or the token to make one.
    if (inputs.browserWithoutToken !== undefined && !found.get(BROWSER.name)?.mine) {
      throw new Stop(`--browser-url needs the browser service token in RPA_BROWSER_TOKEN (read -rs RPA_BROWSER_TOKEN && export RPA_BROWSER_TOKEN): your project has no RPA Browser credential to use instead, and this run makes one only with the token. Nothing was changed.`, 2);
    }
    if (!inputs.line && !DESKTOP) {
      runners = projectCredentials(list.items, RUNNER.type, sideOf(RUNNER));
      if (runners.length === 1) onlyRunner = { mine: runners[0], others: [] };
    }
  };
  // Everything found, in the order it was found: by name, then the only RPA Desktop Runner.
  const allFound = () => [...found.values(), ...(onlyRunner ? [onlyRunner] : [])];
  // What was found that this run would use, as useFound lists it: the credentials, then the workflow when there is one.
  const foundSet = (w?: Record<string, any>) => [...allFound().filter((f) => f.mine).map((f) => ({ kind: 'credential', name: String(f.mine.name), id: String(f.mine.id) })),
    ...(w ? [{ kind: 'workflow', name: String(w.name), id: String(w.id) }] : [])];
  // A set this run does not use: each credential found is left alone, as one of another project would be.
  const useNoneFound = () => { for (const f of allFound()) { if (f.mine) f.others.push(f.mine); f.mine = undefined; } };
  // The RPA Desktop Runners a new line may be for: the project's own, whatever their names; in a shared project only the
  // one of this command's name, when the person said to use what was found there.
  const lineCandidates = (): Ref[] => (shared.is ? [found.get(RUNNER.name)?.mine].filter(Boolean) : projectCredentials(list.items, RUNNER.type, sideOf(RUNNER)))
    .map((c: any) => ({ id: String(c.id), name: String(c.name) }));
  if (ctx.home) await findAll();

  // In a shared project, one answer for what was found there, as a set: all of it is used, or none of it.
  if (ctx.home) {
    const set = foundSet(workflow);
    if (!(await useFound(set))) {
      say(`left alone in the shared project: ${set.map((f) => `${f.kind} id ${clean(f.id)}`).join(', ')}. This run makes its own set.`);
      useNoneFound();
      workflow = undefined;
    }
  }
  return {
    differs, reportOthers, SITE, DESKTOP, MACHINE, findAll, foundSet, useNoneFound, lineCandidates,
    // What findAll found, as it is when read.
    get found() {
      return found;
    },
    get runners() {
      return runners;
    },
    get controls() {
      return controls;
    },
    get onlyRunner() {
      return onlyRunner;
    },
    get verifyNotPicked() {
      return verifyNotPicked;
    },
    // The form found, which findAll reads: run-form.mts decideForm may leave it, and a fresh one is made.
    get workflow() {
      return workflow;
    },
    set workflow(value) {
      workflow = value;
    },
    get updating() {
      return updating;
    },
    set updating(value) {
      updating = value;
    },
  };
}

export type Finds = Awaited<ReturnType<typeof findOurs>>;
