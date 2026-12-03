// Runs inside the n8n main container of the RPA Control end-to-end test (deploy/test/control-e2e.sh pipes it to
// `node -`), as n8n's user, with n8n's own command line only, as docker/test/n8n-compat-run.mjs does: imports an RPA
// Control credential and three workflows, each a Webhook that answers with the last node's first item, then an RPA node
// running desktop steps through RPA Control (Run Steps, Desktop Connection: Through RPA Control), and publishes them.
//
//   node --input-type=module - <pool> <machine> <long machine> <long steps>
//     with RPA_E2E_CONTROL_URL, RPA_E2E_CLIENT_KEY and RPA_E2E_CA set
//
// POST /webhook/rpa-e2e-pool       one run on any free machine of <pool>
// POST /webhook/rpa-e2e-slow       a run on <machine> that holds it about 25 seconds (its target resolves slowly)
// POST /webhook/rpa-e2e-machine    a run on <machine>, waiting up to 120 seconds for it to be free
// POST /webhook/rpa-e2e-long       a run on <long machine> of <long steps> steps of about a second each (targets long-01,
//                                  long-02, ...), each reading into its own value (s01, s02, ...; the last into machine)
//
// The steps read one text, which the test's fake machines answer with their own name. The RPA node continues on error,
// so a failed run answers with its error item. The credential reaches n8n only through a file of mode 0600 in a folder
// of mode 0700, removed right after the import. Prints names and ids only: never the client key.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [pool, machine, longMachine, longStepsArg] = process.argv.slice(2);
/** The steps of the long run (the script passes the same number to control-e2e-check.mjs). */
const LONG_STEPS = Number(longStepsArg);
const { RPA_E2E_CONTROL_URL: url = '', RPA_E2E_CLIENT_KEY: clientKey = '', RPA_E2E_CA: ca = '' } = process.env;
const bareKey = clientKey.split('@')[0];
const masked = (text) => [clientKey, bareKey].filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[client key]'), String(text));

/** A failure: thrown, so the folder with the credential's file is removed before the process ends. */
class Failure extends Error {}
const fail = (message) => {
  throw new Failure(message);
};
if (!pool || !machine || !longMachine || !(Number.isInteger(LONG_STEPS) && LONG_STEPS >= 2 && LONG_STEPS <= 99) || !url || !clientKey || !ca) {
  process.stderr.write('FAIL: usage: node --input-type=module - <pool> <machine> <long machine> <long steps 2-99>, with RPA_E2E_CONTROL_URL, RPA_E2E_CLIENT_KEY and RPA_E2E_CA set\n');
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'rpa-control-e2e-'));

/** One n8n command, beside the running n8n (its task broker on another port), with its output; its error output on failure. */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  delete env.RPA_E2E_CLIENT_KEY;
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 });
  } catch (e) {
    return fail(`n8n ${args[0]} failed (exit ${e.status}):\n${String(e.stderr || '').slice(-3000)}\n${String(e.stdout || '').slice(-3000)}`);
  }
}

/** Imports one credential or workflow from a file of mode 0600, removed right after. */
function importFile(command, value) {
  const file = join(work, `${command.replace(':', '-')}-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    return n8n([command, `--input=${file}`]);
  } finally {
    rmSync(file, { force: true });
  }
}

/** n8n ids are 16 letters and digits. */
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);
const target = (automationId) => ({ uia: { path: [{ controlType: 'Text', automationId }] } });
const steps = (name, automationId) => JSON.stringify({
  surface: 'desktop', name, version: 1, app: { exe: 'Notepad.exe' },
  steps: [{ intent: 'Read the name of the machine', read: { target: target(automationId), as: 'machine' } }],
});
const two = (i) => String(i).padStart(2, '0');
const longSteps = JSON.stringify({
  surface: 'desktop', name: 'rpa-e2e-long', version: 1, app: { exe: 'Notepad.exe' },
  steps: Array.from({ length: LONG_STEPS }, (_, i) => ({
    intent: `Read the name of the machine, step ${i + 1}`,
    read: { target: target(`long-${two(i + 1)}`), as: i + 1 === LONG_STEPS ? 'machine' : `s${two(i + 1)}` },
  })),
});

const credential = { id: newId(), name: 'RPA Control (end-to-end test)', type: 'rpaControlApi', data: { url, clientKey, ca } };

function workflow(path, title, connection, stepsText) {
  const rpa = 'Run desktop steps';
  return {
    id: newId(),
    name: `RPA end-to-end test: ${title}`,
    active: false,
    settings: { executionOrder: 'v1' },
    nodes: [
      {
        id: randomUUID(), name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: randomUUID(),
        parameters: { httpMethod: 'POST', path, responseMode: 'lastNode', options: {} },
      },
      {
        id: randomUUID(), name: rpa, type: 'n8n-nodes-rpa.playwright', typeVersion: 2, position: [260, 0], onError: 'continueRegularOutput',
        parameters: {
          operation: 'runSteps', runsOn: 'desktop', desktopConnection: 'control', ...connection, steps: stepsText, requireSignedSteps: false, options: {},
        },
        credentials: { rpaControlApi: { id: credential.id, name: credential.name } },
      },
    ],
    connections: { Webhook: { main: [[{ node: rpa, type: 'main', index: 0 }]] } },
  };
}

const workflows = [
  workflow('rpa-e2e-pool', 'a pool', { controlTarget: 'pool', pool, waitForMachine: 120 }, steps('rpa-e2e-whoami', 'machineName')),
  workflow('rpa-e2e-slow', 'hold one machine', { controlTarget: 'machine', machine, waitForMachine: 60 }, steps('rpa-e2e-slow', 'slow')),
  workflow('rpa-e2e-machine', 'wait for one machine', { controlTarget: 'machine', machine, waitForMachine: 120 }, steps('rpa-e2e-whoami', 'machineName')),
  workflow('rpa-e2e-long', 'a long run', { controlTarget: 'machine', machine: longMachine, waitForMachine: 120 }, longSteps),
];

try {
  const out = importFile('import:credentials', [credential]);
  if (!/Successfully imported 1 credential/.test(out)) fail(`n8n did not import the credential: ${out.slice(-2000)}`);
  console.log(`credential "${credential.name}" (id ${credential.id}): ${url}`);
  for (const w of workflows) {
    const imported = importFile('import:workflow', w);
    if (!/Successfully imported 1 workflow/.test(imported)) fail(`n8n did not import "${w.name}": ${imported.slice(-2000)}`);
    n8n(['publish:workflow', `--id=${w.id}`]);
    console.log(`workflow "${w.name}" (id ${w.id}): published, POST /webhook/${w.nodes[0].parameters.path}`);
  }
} catch (err) {
  process.stderr.write(`FAIL: ${masked(err instanceof Failure ? err.message : err?.stack ?? err)}\n`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
