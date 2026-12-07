// The setup run's credentials the bots run with: the Windows machine (a Connection Line or --desktop-runner, runner.mts),
// the browser (--browser-url, browser.mts), RPA Control (--control, control.mts), RPA Queue (--queue, control.mts) and the
// Site Login (--site-login, --sample-site). Only ids and names, as n8n lists them: never a value of a credential found.
import { parseConnectionLine } from '../nodes/Playwright/config.js';
import { offerBrowser } from './browser.mjs';
import { QUEUE_SETUP, setupControl } from './control.mjs';
import { detail, interactive, say } from './io.mjs';
import { browserCredentialData, clean } from './n8n-api.mjs';
import { BROWSER, CONTROL, QUEUE, RUNNER, SAMPLE_SITE } from './options.mjs';
import { byNameAndId, credential, type Ref } from './ownership.mjs';
import type { Creds } from './run-credentials.mjs';
import type { Finds } from './run-found.mjs';
import type { RunContext } from './run-project.mjs';
import { nameAndId } from './run-shared.mjs';
import { askMachine, offerLine } from './runner.mjs';
import { NODE } from './template.mjs';

/** The RPA Desktop Runner, the RPA Browser, RPA Control, RPA Queue and the Site Login this run picks, makes or keeps. */
export async function botCredentials(ctx: RunContext, finds: Finds, creds: Creds) {
  const { inputs, client, options, createIn } = ctx;
  const { SITE, DESKTOP, MACHINE, found, runners, onlyRunner, lineCandidates } = finds;
  const { of } = creds;
  // A Windows machine is tested, and reported on at the end, only when this run is given one: a Connection Line, or
  // --desktop-runner. Without either (the answer n, a browser-only setup, a retired machine) nothing is said about one.
  const testsRunner = inputs.line !== undefined || DESKTOP !== undefined || options.windows;
  let runnerRef: Ref | undefined;
  // The Connection Line the runner credential holds, when this run knows it (made or replaced now): what n8n's command
  // line way tests the machine with, as it never reads a credential's values back.
  let runnerLine: string | undefined;
  // A second Windows machine got a credential of its own in this run.
  let newMachine = false;
  const refOf = (c: any): Ref => ({ id: String(c.id), name: String(c.name) });
  if (inputs.line) {
    const line = inputs.line;
    const replaceOn = async (had: Ref, answered = false) => {
      const offered = await offerLine(inputs, had, line, createIn(RUNNER), answered);
      runnerRef = offered.ref;
      runnerLine = offered.replaced;
    };
    const forMachine = MACHINE ? of(MACHINE).mine : undefined;
    if (DESKTOP) {
      // The line is for the RPA Desktop Runner --desktop-runner names.
      const had = of(DESKTOP).mine;
      if (had) await replaceOn(refOf(had));
      else say(`not used credential "${clean(DESKTOP.name)}": this run does not use what it found in the shared project, so no RPA Desktop Runner is set and the line is not used. Pick one on "${NODE.importSteps}" in n8n.`);
    } else if (forMachine) {
      // The credential named for the line's machine: a new line for that machine.
      await replaceOn(refOf(forMachine));
    } else {
      const candidates = lineCandidates();
      if (!candidates.length) {
        runnerRef = (await credential(client, of(RUNNER), createIn(RUNNER), RUNNER, () => ({ connectionLine: line }), '')).ref;
        runnerLine = line;
      } else if (!interactive()) {
        // Never a guess: another machine, or a new line for one the project has, is the person's answer.
        say(`The line for ${new URL(parseConnectionLine('runner', line).url).host} was not used: your project has the RPA Desktop Runner${candidates.length > 1 ? 's' : ''} ${byNameAndId(candidates)}, and without a terminal this run does not ask whether the line is another Windows machine or a new line for ${candidates.length > 1 ? 'one of them' : 'it'}. Run this again at a terminal.`);
        if (candidates.length === 1) runnerRef = candidates[0];
      } else {
        const answer = await askMachine(candidates, line);
        if (answer === 'new') {
          runnerRef = (await credential(client, of(MACHINE as NonNullable<typeof MACHINE>), createIn(RUNNER), MACHINE as NonNullable<typeof MACHINE>, () => ({ connectionLine: line }), '')).ref;
          runnerLine = line;
          newMachine = true;
        } else if (answer) {
          await replaceOn(answer, true);
        } else {
          say('The line was not used: nothing was changed.');
          if (candidates.length === 1) runnerRef = candidates[0];
        }
      }
    }
  } else {
    // Picked by id and name, as n8n listed them: its values are never read.
    const pick = DESKTOP ? of(DESKTOP).mine : onlyRunner?.mine;
    if (pick) {
      runnerRef = { id: String(pick.id), name: String(pick.name) };
      detail(`picked   credential ${nameAndId(pick)}: ${DESKTOP ? 'the RPA Desktop Runner --desktop-runner names' : 'the only RPA Desktop Runner in your project. Not tested: this run tests a Windows machine only when you give its Connection Line or name it with --desktop-runner'}`);
    } else if (DESKTOP || runners.length === 1) {
      // Found in a shared project whose set this run does not use.
      say(`not used credential "${clean(DESKTOP ? DESKTOP.name : runners[0].name)}": this run does not use what it found in the shared project, so no RPA Desktop Runner is set. Pick one on "${NODE.importSteps}" in n8n.`);
    } else if (runners.length > 1) {
      detail(`not picked: your project has ${runners.length} RPA Desktop Runners, ${byNameAndId(runners)}, and this run picks one only by --desktop-runner <name>. Pick one on "${NODE.importSteps}" in n8n, so the workflow the form hands over uses it.`);
    }
  }
  let browserRef: Ref | undefined;
  if (inputs.browser) {
    const { href, token, fingerprint } = inputs.browser;
    const browser = await credential(client, of(BROWSER), createIn(BROWSER), BROWSER, () => browserCredentialData(href, token, fingerprint), 'its address and token change only when you say so at a terminal');
    browserRef = browser.ref;
    // One the project had: kept as it is, said in the normal output, and replaced only when the person says so at a
    // terminal and the new values pass the node's own test (offerBrowser).
    if (!browser.created) await offerBrowser(inputs, browser.ref, inputs.browser, createIn(BROWSER));
  } else if (of(BROWSER).mine) {
    browserRef = { id: String(of(BROWSER).mine.id), name: String(of(BROWSER).mine.name ?? BROWSER.name) };
    if (inputs.browserWithoutToken !== undefined) {
      say(`--browser-url was given without RPA_BROWSER_TOKEN: your project's RPA Browser ${nameAndId(browserRef)} is used as it is. To point it at ${inputs.browserWithoutToken}, change its Endpoint URL and Token in n8n, or set RPA_BROWSER_TOKEN and run this again.`);
    }
  }
  // --control: the RPA Control credential, made or kept, and tested.
  const control = inputs.control ? await setupControl(inputs, of(CONTROL), createIn(CONTROL)) : undefined;
  // --queue: the RPA Queue credential, the same way. The form never passes it on: only the work queue nodes read it.
  const queue = inputs.queue ? await setupControl(inputs, of(QUEUE), createIn(QUEUE), QUEUE_SETUP) : undefined;
  // The sample site's Site Login, with the sample values, when the project has none of its name (never rewritten). The
  // profile turns on Require Instance Policy in it, as on every secret it makes.
  if (SITE && options.sampleSite && !of(SITE).mine) {
    const made = await credential(client, of(SITE), createIn(SITE), SITE, () => ({ ...SAMPLE_SITE.data, ...(options.profile ? { requireInstancePolicy: true } : {}) }), '');
    found.set(SITE.name, { ...of(SITE), mine: { id: made.ref.id, name: SITE.name } });
  }
  // The Site Login is only picked: by id and name, never its values. In a shared project whose set was not used, it is not.
  const siteMine = SITE ? of(SITE).mine : undefined;
  const siteRef: Ref | undefined = SITE && siteMine ? { id: String(siteMine.id), name: SITE.name } : undefined;
  if (SITE && !siteRef) say(`not used credential "${clean(SITE.name)}": this run does not use what it found in the shared project, so no Site Login is set. Pick one on "${NODE.importSteps}" and "${NODE.signSteps}" in n8n.`);
  return { testsRunner, runnerRef, runnerLine, newMachine, browserRef, control, queue, siteRef };
}

export type BotCreds = Awaited<ReturnType<typeof botCredentials>>;
