import {
  NodeOperationError, type ICredentialsDecrypted, type ICredentialTestFunctions, type IExecuteFunctions, type INodeCredentialTestResult,
  type INodeExecutionData, type INodeType, type INodeTypeDescription,
} from 'n8n-workflow';
import type { NodeContext } from './context.js';
import {
  browserTestResult, desktopRunnerTestResult, redisTestResult, rpaControlTestResult, rpaQueueTestResult, scriptSigningResult, secretVariablesTestResult, siteLoginTestResult,
  stepVerifyResult,
} from './credential-tests.js';
import { loadControlProtocol } from './control.js';
import { properties, SUBTITLE } from './description/index.js';
import { INPUTS_EXPRESSION, OUTPUTS_EXPRESSION } from './description/io.js';
import { auditPolicyRefusals } from './audit/event.js';
import { loadEngine, type Engine } from './engine.js';
import { executeQuickOp } from './operations/quick.js';
import { executeImportSteps } from './operations/importSteps.js';
import { executeListMachines } from './operations/listMachines.js';
import { executeListReviewItems } from './operations/listReviewItems.js';
import { executeQueueOperation } from './operations/queues.js';
import { executeRunSteps } from './operations/runSteps.js';
import { executeSignSteps } from './operations/signSteps.js';
import { underInstancePolicy } from './policy-gate.js';

type Operation = (ctx: NodeContext, engine: Engine) => Promise<INodeExecutionData[][]>;

/** Operation value → its implementation. */
export const DISPATCH: Record<string, Operation> = {
  runSteps: (ctx, engine) => executeRunSteps(ctx, engine),
  signSteps: (ctx, engine) => executeSignSteps(ctx, engine),
  importSteps: (ctx, engine) => executeImportSteps(ctx, engine),
  listMachines: (ctx) => executeListMachines(ctx),
  addQueueItems: (ctx) => executeQueueOperation(ctx, 'addQueueItems'),
  getNextQueueItem: (ctx) => executeQueueOperation(ctx, 'getNextQueueItem'),
  completeQueueItem: (ctx) => executeQueueOperation(ctx, 'completeQueueItem'),
  extendQueueItem: (ctx) => executeQueueOperation(ctx, 'extendQueueItem'),
  deferQueueItem: (ctx) => executeQueueOperation(ctx, 'deferQueueItem'),
  listReviewItems: (ctx) => executeListReviewItems(ctx),
  screenshot: (ctx, engine) => executeQuickOp(ctx, engine, 'screenshot'),
  getPage: (ctx, engine) => executeQuickOp(ctx, engine, 'getPage'),
  pdf: (ctx, engine) => executeQuickOp(ctx, engine, 'pdf'),
  extract: (ctx, engine) => executeQuickOp(ctx, engine, 'extract'),
  fillForm: (ctx, engine) => executeQuickOp(ctx, engine, 'fillForm'),
  download: (ctx, engine) => executeQuickOp(ctx, engine, 'download'),
};

export class Playwright implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'RPA',
    name: 'playwright',
    icon: { light: 'file:rpa.svg', dark: 'file:rpa.svg' },
    group: ['transform'],
    // Version 2 shows less (config.ts NODE_VERSIONS); a stored version 1 node shows, keeps and runs what it did. Version
    // 2.1 is version 2 with the RPA Queue credential on the work queue operations and List Review Items; a stored version
    // 2 node keeps RPA Control there. A new node gets the last version.
    version: [1, 2, 2.1],
    // Built from OPERATIONS (description/index.ts), so a new operation needs no edit here.
    subtitle: SUBTITLE,
    description: 'Robotic process automation for n8n: screenshots, page text, PDFs, tables, forms and downloads, plus signed step lists that repair themselves with AI. Self-hosted only.',
    defaults: { name: 'RPA' },
    inputs: INPUTS_EXPRESSION,
    outputs: OUTPUTS_EXPRESSION,
    // Literal names: the credential-test-required and valid-credential-references lint rules read only string literals.
    // test/node.test.ts checks they equal CREDENTIALS, which the operations read.
    // Runs On (Run Steps and Import Steps) hides slots only through `hide`: a version 1 node saved without it (or with an
    // expression) shows every slot, so n8n keeps every credential it holds. config.ts HIDDEN_BY_RUNS_ON says the same.
    credentials: [
      // Not required: Run Steps with desktop steps needs the RPA Desktop Runner instead. Every operation that runs a browser
      // refuses at run time, naming RPA Browser, when it is missing (operations/common.ts browserEndpoint).
      { name: 'playwrightBrowserApi', displayName: 'RPA Browser', required: false, testedBy: 'browserTest', displayOptions: { hide: { operation: ['signSteps', 'listMachines', 'addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems'], runsOn: ['desktop'] } } },
      { name: 'playwrightSiteLoginApi', displayName: 'RPA Site Login', required: false, testedBy: 'siteLoginTest', displayOptions: { show: { operation: ['runSteps', 'signSteps', 'importSteps'] }, hide: { runsOn: ['desktop'] } } },
      // Required at run time for Sign Steps; Run Steps never reads it (runStepsParams.ts SIGNING_NOT_USED). n8n cannot vary
      // `required` by operation. Hidden on Run Steps with Steps From → An Approved Bot, which never reads it
      // (runStepsParams.ts signingNotRead): the workflow that runs a bot holds no key that approves steps. Only `hide`
      // narrows it, and only on that literal value: Steps From shows on Run Steps alone (n8n drops it elsewhere), and a
      // node saved before it, of either version, has its default (This Node's Input), so it shows and keeps the slot.
      { name: 'playwrightScriptSigningApi', displayName: 'RPA Step Signing', required: false, testedBy: 'scriptSigningTest', displayOptions: { show: { operation: ['runSteps', 'signSteps'] }, hide: { stepsFrom: ['approved'] } } },
      // Version 2 hides it while Share Login Breaker Across Workers is off. In version 1 that field is never shown and
      // always on (description/runSteps.ts), so a version 1 node shows and keeps it as before.
      { name: 'playwrightRedisApi', displayName: 'RPA Redis', required: false, testedBy: 'guardRedisTest', displayOptions: { show: { operation: ['runSteps', 'importSteps'] }, hide: { runsOn: ['desktop'], shareAcrossWorkers: [false] } } },
      // Desktop steps (surface "desktop") run on a desktop runner; Run Steps refuses them without this credential. Hidden
      // when Desktop Connection is Through RPA Control (its default, Direct, keeps it on a node saved before that field).
      { name: 'rpaDesktopRunnerApi', displayName: 'RPA Desktop Runner', required: false, testedBy: 'desktopRunnerTest', displayOptions: { show: { operation: ['runSteps'] }, hide: { runsOn: ['browser'], desktopConnection: ['control'] } } },
      // Desktop steps through RPA Control, the service the Windows machines dial out to, instead of a Desktop Runner reached
      // directly: shown when Desktop Connection is Through RPA Control, hidden by A browser. Only `hide` narrows it; the
      // operations that talk to it alone (List Machines, and the work queues before 2.1) join `show` (Desktop Connection is a Run
      // Steps field, so it hides nothing there). Literal lists: the lint rules read only string literals.
      // From version 2.1 the work queue operations and List Review Items take RPA Queue instead (the next entry): the
      // hidden field queueCredential holds rpaQueueApi exactly there (description/queues.ts QUEUE_CREDENTIAL_PROPERTIES),
      // and hides this slot. Before 2.1 that field is absent, so a node saved on 0.3.0 shows and reads RPA Control as it did.
      // Every field this slot hides on is defined twice (description/runSteps.ts definedTwice), so that n8n's rule for
      // which credentials a node uses agrees with what the node reads (test/credential-slots.test.ts).
      { name: 'rpaControlApi', displayName: 'RPA Control', required: false, testedBy: 'rpaControlTest', displayOptions: { show: { operation: ['runSteps', 'listMachines', 'addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems'] }, hide: { runsOn: ['browser'], desktopConnection: ['direct'], queueCredential: ['rpaQueueApi'] } } },
      // RPA Queue, the work queue service: version 2.1 and later, on the work queue operations and List Review Items only
      // (config.ts QUEUE_CREDENTIAL_VERSION). Never beside RPA Control: the entry above hides there. n8n's type for a
      // credential's '@version' takes exact versions only: a later version joins this list (test/queue-credential.test.ts).
      { name: 'rpaQueueApi', displayName: 'RPA Queue', required: false, testedBy: 'rpaQueueTest', displayOptions: { show: { operation: ['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems'], '@version': [2.1] } } },
      // Secret run variables, browser and desktop runs alike (operations/runSteps.ts withSecretVariables).
      { name: 'rpaSecretVariablesApi', displayName: 'RPA Secret Variables', required: false, testedBy: 'secretVariablesTest', displayOptions: { show: { operation: ['runSteps'] } } },
      // Public keys that check pw-steps/3 approvals (step-credentials.ts STEP_VERIFY_CREDENTIAL); it holds no private key.
      // On Sign Steps, Check Only checks a stored approval with it as a run does.
      { name: 'rpaStepVerifyApi', displayName: 'RPA Step Verification', required: false, testedBy: 'stepVerifyTest', displayOptions: { show: { operation: ['runSteps', 'signSteps'] } } },
      // Import Steps never reads these three: it copies their id and name into the Run steps of the workflow file it makes,
      // so that file needs nothing picked. It passes on RPA Step Verification, never RPA Step Signing: a workflow that runs
      // bots checks approvals and cannot make them. They come after the entries above on purpose: n8n reads a credential
      // through the first entry of its type, which Import Steps does not show, so a read here would fail ("Credentials not found").
      // With RPA Control passed on, the workflow file's desktop Run steps go Through RPA Control (import/workflow.ts).
      { name: 'rpaStepVerifyApi', displayName: 'RPA Step Verification (only passed on to the workflow file)', required: false, testedBy: 'stepVerifyTest', displayOptions: { show: { operation: ['importSteps'] } } },
      { name: 'rpaDesktopRunnerApi', displayName: 'RPA Desktop Runner (only passed on to the workflow file)', required: false, testedBy: 'desktopRunnerTest', displayOptions: { show: { operation: ['importSteps'] }, hide: { runsOn: ['browser'] } } },
      { name: 'rpaControlApi', displayName: 'RPA Control (only passed on to the workflow file)', required: false, testedBy: 'rpaControlTest', displayOptions: { show: { operation: ['importSteps'] }, hide: { runsOn: ['browser'] } } },
    ],
    properties,
  };

  methods = {
    credentialTest: {
      async browserTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await browserTestResult(credential.data ?? {}, await loadEngine());
      },
      async siteLoginTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return siteLoginTestResult(credential.data ?? {});
      },
      async scriptSigningTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return scriptSigningResult(credential.data ?? {}, await loadEngine());
      },
      async stepVerifyTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return stepVerifyResult(credential.data ?? {}, await loadEngine());
      },
      async guardRedisTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await redisTestResult(credential.data ?? {});
      },
      async desktopRunnerTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await desktopRunnerTestResult(credential.data ?? {}, await loadEngine());
      },
      async rpaControlTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await rpaControlTestResult(credential.data ?? {}, await loadControlProtocol());
      },
      async rpaQueueTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await rpaQueueTestResult(credential.data ?? {}, await loadControlProtocol());
      },
      async secretVariablesTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return secretVariablesTestResult(credential.data ?? {});
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const operation = this.getNodeParameter('operation', 0);
    const run = typeof operation === 'string' ? DISPATCH[operation] : undefined;
    if (!run) throw new NodeOperationError(this.getNode(), `Unknown operation "${String(operation)}"`);
    // Every operation runs under the instance policy: one that is set but not valid stops the node before any item. Each
    // item it refuses is an audit event (policy.refuse) when the policy sends events.
    return await underInstancePolicy(this, async () => await auditPolicyRefusals(this, String(operation), async () => await run(this, await loadEngine())));
  }
}
