// The setup run's agent entry, "RPA: Coding agent access" (entry.mts), beside the first import form, and with
// --profile enterprise its place on the list of callers of RPA: Approved steps (approved-steps.mts letCallersIn).
import { letCallersIn } from './approved-steps.mjs';
import { ENTRY_NODE, entryFailed, setupEntry } from './entry.mjs';
import { redact, say, Stop, warn } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { record } from './ownership.mjs';
import type { BotCreds } from './run-bot-credentials.mjs';
import type { Creds } from './run-credentials.mjs';
import type { Written } from './run-form.mjs';
import type { RunContext } from './run-project.mjs';
import type { Published } from './run-publish.mjs';

/** The agent entry, made or brought up to date; a problem with it is said and never undoes the form. */
export async function agentEntry(ctx: RunContext, creds: Creds, botCreds: BotCreds, written: Written, published: Published) {
  const { client, options, siteForm, list, workflows, projects, projectId, bots, code, home } = ctx;
  const { signing, verifyRef } = creds;
  const { browserRef, siteRef } = botCreds;
  const { reader, reused } = written;
  const { workflow } = published;
  // The agent entry, beside the first import form (a Site Login's own form leaves it alone): made or brought up to date.
  // A problem with it never undoes the form, which is ready: the run says so and ends well.
  let entry: { id: string; name: string; needsVerify?: boolean } | undefined;
  if (!siteForm) {
    try {
      const e = await setupEntry({
        client, credentials: list.items, workflows: workflows.items, home: bots ?? home, projectId: bots ?? projectId,
        // In "RPA bots" the entry never gets the signing key: without a verify credential, a person picks one there.
        ...(bots ? {} : { signing: signing.ref }), verify: verifyRef, browser: browserRef, site: siteRef, form: workflow,
        allowPrivateNetwork: options.allowPrivateNetwork, ...(code ? { codeWorkflow: code.ref } : {}), approvedSteps: reader,
      });
      entry = e;
      if (e.tookSigning) say(`Took RPA Step Signing "${clean(e.tookSigning.name, e.tookSigning.id)}" (id ${clean(e.tookSigning.id)}) off "${ENTRY_NODE.check}" of the agent entry "${clean(e.name, e.id)}" (id ${clean(e.id)}): a workflow in "${projects?.bots.name ?? ''}" holds no key that can approve.`);
      if (e.renamedFrom) say(`Renamed the agent entry "${clean(e.renamedFrom)}" (id ${clean(e.id)}) to "${clean(e.name)}", its name from this version on.`);
      // What a person set on the entry and the rebuild kept, where it is looser than the template: one line each.
      for (const line of e.kept) say(line);
      // Several approval workflows fit and none was picked: which, and that the person picks one.
      if (e.note) say(e.note);
      // Said in the closing's first line. Made beside a form made now, it has a closing line of its own (Agent entry).
      if (e.changed) record.changed.push(`the agent entry "${e.name}" (${e.changes.join(', ')})`);
      else if (e.made && reused) record.made.push(`the agent entry "${e.name}"`);
    } catch (err) {
      warn(entryFailed(err instanceof Stop ? err.message : clean(redact((err as Error)?.message))));
    }
  }

  // --profile enterprise: the agent entry, in "RPA bots", reads approved steps through RPA: Approved steps, in "RPA
  // approvals": it goes on the reader's list of callers (approved-steps.mts letCallersIn). Never "any workflow".
  if (projects && entry) {
    try {
      const line = await letCallersIn(client, reader, [entry], workflows.items);
      if (line) say(line);
    } catch (err) {
      warn(err instanceof Stop ? err.message : clean(redact((err as Error)?.message)));
    }
  }
  return entry;
}

export type Entry = Awaited<ReturnType<typeof agentEntry>>;
