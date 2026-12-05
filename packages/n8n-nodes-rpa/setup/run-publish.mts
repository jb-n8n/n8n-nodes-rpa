// The setup run's publish: the form published when it is not, or was written in this run (a form path another workflow
// holds leaves the address with its webhook id), whether it answers at its address, and last the Windows machine's test.
import { detail, interactive, say, Stop, warn } from './io.mjs';
import { clean, type Client } from './n8n-api.mjs';
import { SIGNING } from './options.mjs';
import type { BotCreds } from './run-bot-credentials.mjs';
import type { Creds } from './run-credentials.mjs';
import type { Written } from './run-form.mjs';
import type { RunContext } from './run-project.mjs';
import { formAddress, nodeOf, putWorkflow, waitForForm } from './run-shared.mjs';
import { correctLine, testRunner } from './runner.mjs';
import { FORM_AUTH, formAuthentication, formPathOf, NODE } from './template.mjs';

async function publish(client: Client, id: string, versionId: unknown, name: string, retry?: (r: Awaited<ReturnType<Client['api']>>) => Promise<{ versionId: unknown } | undefined>) {
  const r = await client.api('POST', `/workflows/${encodeURIComponent(id)}/activate`, typeof versionId === 'string' ? { versionId } : undefined);
  if (r.status !== 200 || r.json?.active !== true) {
    // One more try, when the caller can change what n8n refused (a form path another workflow holds).
    const again = retry ? await retry(r) : undefined;
    if (again) return publish(client, id, again.versionId, name);
    throw new Stop(`The workflow "${name}" (id ${id}) is in n8n but not published (${client.reason(r)}). Open it in n8n and click Publish, or run this again.`);
  }
}

/** The form published, its address and whether it answers there, and the Windows machine tested. */
export async function publishForm(ctx: RunContext, creds: Creds, botCreds: BotCreds, written: Written) {
  const { inputs, client, options, wantPath } = ctx;
  const { madeKey, signing } = creds;
  const { testsRunner, runnerRef, runnerLine } = botCreds;
  const { reused, updated, filled, renamed } = written;
  let { workflow } = written;
  // The public key of a key pair this run made is shown with --show-signing-key or --replace-signing-key, when the
  // workflow it ends with signs with it. Its private key never is.
  const usesKey = String(workflow.nodes?.find((n: any) => n.name === NODE.signSteps)?.credentials?.[SIGNING.type]?.id) === signing.ref.id;
  const showKey = madeKey !== undefined && usesKey && (options.showSigningKey || options.replaceSigningKey);
  let publishedNow = false;
  if (!workflow.active || updated || filled || renamed) {
    const made = workflow;
    // A form path held by a workflow this API key cannot see: n8n refuses to publish. The form then keeps the address
    // with its webhook id, and the run says why.
    const dropPath = !reused && wantPath !== undefined && formPathOf(nodeOf(made, NODE.form)) === wantPath
      ? async (r: Awaited<ReturnType<Client['api']>>) => {
        if (!/already taken|conflict with one of the webhooks/i.test(client.reason(r))) return undefined;
        const without = made.nodes.map((n: any) => (n.name === NODE.form ? { ...n, parameters: { ...n.parameters, options: Object.fromEntries(Object.entries(n.parameters?.options ?? {}).filter(([k]) => k !== 'path')) } } : n));
        const put = await putWorkflow(client, made, made.name, without, made.connections);
        if (put.status !== 200 || !put.json?.id) return undefined;
        workflow = put.json;
        say(`The form keeps an address with an id, not /form/${wantPath}: n8n says that address is taken (${client.reason(r)}).`);
        return { versionId: put.json.versionId };
      }
      : undefined;
    await publish(client, String(made.id), made.versionId, clean(made.name, made.id), dropPath);
    workflow = workflow as Record<string, any>;
    detail(`published workflow "${clean(workflow.name, workflow.id)}"`);
    publishedNow = true;
  }

  // The form's address, and the address to open (formAddress).
  const { formUrl, shownUrl } = formAddress(nodeOf(workflow, NODE.form), inputs);
  const shownName = clean(workflow.name, workflow.id);
  // n8n registers the form a moment after it publishes the workflow; through n8n's command line, the running n8n
  // takes the publish up on its own cycle, up to about 20 s later (n8n-cli.mts PUBLISH_TAKE_UP_MS).
  if (formUrl && inputs.cli && publishedNow) detail("waiting  for the form to answer: the running n8n takes up to half a minute to notice a publish through its command line");
  const answered = formUrl ? await waitForForm(formUrl, formAuthentication(workflow) === FORM_AUTH.basic, inputs.cli ? 40 : 10) : undefined;
  if (formUrl && answered?.ready && inputs.cli && publishedNow) detail(`answered the form, after ${answered.seconds} s`);
  if (formUrl && !answered?.ready) warn(`Note: the form did not answer as expected at ${formUrl} (${answered?.status ?? 'no answer'}). ${inputs.cli ? 'Check that the n8n at this address is the one that runs here (--url), and its log. ' : ''}In n8n, open "${shownName}", then the node "${NODE.form}", for its production URL.`);
  const ready = formUrl === undefined || answered?.ready === true;
  // Through n8n's command line, a form that already answered keeps answering with its old version until the running
  // n8n takes the publish up: its answer cannot show that the changes are live. The run waits for that before its
  // closing lines (waitForTakeUp), so "ready" holds for the changes too.
  const formSays = ready ? 'The import form is ready' : 'The import form is published, but it did not answer at its address yet';
  // Last, as it may wait a minute for a machine that does not answer: the form is ready by then.
  let runnerTest = runnerRef && testsRunner ? await testRunner(inputs, runnerRef, undefined, runnerLine) : undefined;
  // A failed test, at a terminal: one chance to paste a corrected line now, instead of running the whole command again.
  if (runnerRef && runnerTest?.result === 'failed' && interactive()) {
    const corrected = await correctLine(client, runnerRef, runnerTest);
    if (corrected) runnerTest = await testRunner(inputs, runnerRef, undefined, corrected);
  }
  return { workflow, showKey, formUrl, shownUrl, shownName, formSays, runnerTest };
}

export type Published = Awaited<ReturnType<typeof publishForm>>;
