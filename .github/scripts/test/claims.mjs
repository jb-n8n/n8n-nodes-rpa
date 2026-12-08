// Which job runs each test file (not a test file itself): the table test-claims.test.mjs holds every test file to, and
// test-skips.test.mjs reads to find the step that runs a skipped test. Each row is
//   [glob, workflow, job, how]
// and `how.run` is a whole command line of the job (a `run:` value, or one line of a `run: |` block) exactly as the
// workflow writes it, backslashes as slashes. A row's command must appear in at least one step of the job; every step
// that holds it must have no `if:` but one of STEP_IFS and no `continue-on-error` (nor may the job), unless the row
// carries `nonGating: '<reason>'`. A ci.yml row whose job does not gate pull requests yet says why with
// `notRequired: '<reason>'`. Package scripts named in a row (`script`, `rootScript`) are pinned whole too.
import { jobParts, keyValue, runLines, workflow } from './wiring.mjs';

/** The `if:` a step that runs a claimed command may carry: the event and the change filter's step-level skips. */
export const STEP_IFS = ["github.event_name != 'push'", "env.DEPLOY_NEEDED == 'true'", "env.CONTROL_DB_NEEDED == 'true'"];

/**
 * The ci.yml jobs whose checks branch protection requires by name: `test`, `gitleaks`, `deploy (terraform 1.11.4)`,
 * `deploy (terraform 1.16.7)`, `browser-image`, `changes`, `control-db (postgres 16)`, `control-db (postgres 17)`. A
 * ci.yml job that runs claimed tests must be one of them, or a need of `test` that ci-result.mjs is told about.
 */
export const REQUIRED_JOBS = ['test', 'gitleaks', 'deploy', 'browser-image', 'changes', 'control-db'];

const PNPM_R = "pnpm -r --workspace-concurrency=1 --filter '!n8n-rpa-engine' --filter '!n8n-rpa' test";

export const CLAIMS = [
  ['packages/engine/test/**/*.test.ts', 'ci.yml', 'engine', { run: 'pnpm --filter n8n-rpa-engine exec vitest run --shard=${{ matrix.shard }}/2', vitest: { dir: 'packages/engine', config: 'vitest.config.ts' } }],
  ['packages/n8n-nodes-rpa/test/**/*.test.ts', 'ci.yml', 'packages', { run: PNPM_R, pnpmTest: 'n8n-nodes-rpa', script: 'pnpm run build && vitest run', vitest: { dir: 'packages/n8n-nodes-rpa', script: 'test', config: 'vitest.config.mts' } }],
  ['packages/eval/test/**/*.test.ts', 'ci.yml', 'packages', { run: PNPM_R, pnpmTest: 'n8n-rpa-eval', script: 'vitest run', vitest: { dir: 'packages/eval', script: 'test', config: 'vitest.config.ts' } }],
  ['packages/eval/acceptance/**/*.test.ts', 'ci.yml', 'acceptance', { run: 'pnpm acceptance', rootScript: ['acceptance', 'pnpm --filter n8n-rpa-eval acceptance'], vitest: { dir: 'packages/eval', script: 'acceptance', config: 'vitest.acceptance.config.ts', pinned: 'vitest run --config vitest.acceptance.config.ts' } }],
  ['sandbox/portal/test/**/*.test.js', 'ci.yml', 'packages', { run: PNPM_R, pnpmTest: 'n8n-rpa-sandbox', script: 'node --test "test/**/*.test.js"', nodeTest: { dir: 'sandbox/portal', glob: 'test/**/*.test.js' } }],
  ['images/browser/gate/test/**/*.test.js', 'ci.yml', 'packages', { run: PNPM_R, pnpmTest: 'n8n-rpa-gate', script: 'node --test "test/**/*.test.js" "../test/**/*.test.js" "../host/test/**/*.test.js"', nodeTest: { dir: 'images/browser/gate', glob: 'test/**/*.test.js' } }],
  ['images/browser/host/test/**/*.test.js', 'ci.yml', 'packages', { run: PNPM_R, pnpmTest: 'n8n-rpa-gate', script: 'node --test "test/**/*.test.js" "../test/**/*.test.js" "../host/test/**/*.test.js"', nodeTest: { dir: 'images/browser/gate', glob: '../host/test/**/*.test.js' } }],
  // The docker tests (RPA_DOCKER_TESTS=1). The gate package's `../test/**` glob also runs them in packages, where they skip.
  ['images/browser/test/*.test.js', 'ci.yml', 'browser-image', { run: 'node --test "images/browser/test/*.test.js"', nodeTest: { glob: 'images/browser/test/*.test.js' } }],
  ['images/control/test/**/*.test.js', 'ci.yml', 'control-db', { run: 'pnpm --filter n8n-rpa-control test', pnpmTest: 'n8n-rpa-control', script: 'node --test "test/**/*.test.js"', nodeTest: { dir: 'images/control', glob: 'test/**/*.test.js' } }],
  ['deploy/scripts/test/*.test.mjs', 'ci.yml', 'packages', { run: 'node --test "deploy/scripts/test/*.test.mjs"', nodeTest: { glob: 'deploy/scripts/test/*.test.mjs' } }],
  ['.github/scripts/test/*.test.mjs', 'ci.yml', 'packages', { run: 'node --test ".github/scripts/test/*.test.mjs"', nodeTest: { glob: '.github/scripts/test/*.test.mjs' } }],
  ['deploy/terraform/*/*/tests/*.tftest.hcl', 'ci.yml', 'deploy', { run: 'make -C deploy $MAKE_TARGETS', make: 'terraform', recipe: 'terraform -chdir="$$root" test' }],
  ['deploy/terraform/*/*/tests/chart.sh', 'ci.yml', 'deploy', { run: 'make -C deploy $MAKE_TARGETS', make: 'terraform', recipe: '"$$root/tests/chart.sh"', executable: true }],
  ['deploy/helm/rpa-browser/tests/render.sh', 'ci.yml', 'deploy', { run: 'make -C deploy $MAKE_TARGETS', make: 'helm', recipe: 'helm/rpa-browser/tests/render.sh', executable: true }],
  ['deploy/monitoring/*.test.yaml', 'ci.yml', 'deploy', { run: 'make -C deploy $MAKE_TARGETS', make: 'monitoring', recipe: 'promtool test rules monitoring/rpa-alerts.test.yaml' }],
  ['deploy/test/rpa-secrets.test.sh', 'ci.yml', 'deploy', { run: 'make -C deploy $MAKE_TARGETS', make: 'scripts', recipe: 'sh test/rpa-secrets.test.sh' }],
  ['deploy/test/kind-e2e.sh', 'kind-e2e.yml', 'kind-e2e', { run: 'deploy/test/kind-e2e.sh', executable: true }],
  ['deploy/test/control-load.sh', 'load.yml', 'load', { run: 'bash deploy/test/control-load.sh' }],
  ['deploy/test/control-e2e.sh', 'ci.yml', 'control-e2e', { run: 'bash deploy/test/control-e2e.sh', notRequired: 'not a required check yet, and not a need of `test`: it gates pull requests once it has proved stable; until then a failure shows on the pull request without blocking it' }],
  ['docker/test/n8n-compat.sh', 'n8n-compat.yml', 'n8n', { run: 'docker/test/n8n-compat.sh "$VERSION" 2>&1 | tee "$RUNNER_TEMP/n8n-compat.log"', executable: true }],
  ['docker/test/quickstart-e2e.sh', 'n8n-compat.yml', 'quickstart', { run: 'docker/test/quickstart-e2e.sh', executable: true }],
  // The C# unit tests run on Linux here and again in desktop.yml's windows job.
  ['desktop/runner/test/Rpa.Runner.Core.Tests/*', 'desktop.yml', 'core-tests', { run: 'dotnet test desktop/runner/test/Rpa.Runner.Core.Tests -c Release --no-build --logger "console;verbosity=normal" | tee -a "$RUNNER_TEMP/dotnet-test.txt"', project: 'desktop/runner/test/Rpa.Runner.Core.Tests' }],
  ['desktop/runner/test/Rpa.Supervisor.Core.Tests/*', 'desktop.yml', 'core-tests', { run: 'dotnet test desktop/runner/test/Rpa.Supervisor.Core.Tests -c Release --no-build --filter "Category!=Windows" --logger "console;verbosity=normal" | tee -a "$RUNNER_TEMP/dotnet-test.txt"', project: 'desktop/runner/test/Rpa.Supervisor.Core.Tests' }],
  ['desktop/recorder/test/Rpa.Recorder.Core.Tests/*', 'desktop.yml', 'core-tests', { run: 'dotnet test desktop/recorder/test/Rpa.Recorder.Core.Tests -c Release --no-build --logger "console;verbosity=normal" | tee -a "$RUNNER_TEMP/dotnet-test.txt"', project: 'desktop/recorder/test/Rpa.Recorder.Core.Tests' }],
  ['desktop/runner/test/Rpa.Runner.Scenario/*.csproj', 'desktop.yml', 'windows', { run: 'dotnet desktop/runner/test/Rpa.Runner.Scenario/bin/Release/net8.0/Rpa.Runner.Scenario.dll `', project: 'desktop/runner/test/Rpa.Runner.Scenario', nonGating: 'the step that drives the WPF and WebView2 sample apps goes on after a failed scenario, so that the rest of the job (the recorder scenarios, the installer tests) still runs and reports; at the end of the job, "The sample scenarios passed" and "No step with continue-on-error failed" fail the job when that step did not succeed' }],
  ['desktop/recorder/test/Rpa.Recorder.Scenario/*.csproj', 'desktop.yml', 'windows', { run: 'dotnet desktop/recorder/test/Rpa.Recorder.Scenario/bin/Release/net8.0-windows/Rpa.Recorder.Scenario.dll `', project: 'desktop/recorder/test/Rpa.Recorder.Scenario' }],
  ['desktop/installer/test/*.Tests.ps1', 'desktop.yml', 'windows', { run: '$result = Invoke-Pester -Configuration $config' }],
  ['desktop/installer/test/browser-smoke.mjs', 'desktop.yml', 'windows', { run: `-ArgumentList ('"{0}" --fingerprint {1} --hold-ms 8000' -f (Join-Path $env:GITHUB_WORKSPACE 'desktop/installer/test/browser-smoke.mjs'), $browser[0])` }],
];

/** The steps of a workflow job that hold a row's command as one whole line, with the problems of each. */
export function claimedSteps(wfName, job, how) {
  const wf = workflow(wfName);
  const lines = wf?.jobs[job];
  if (!lines) return null;
  const { own, steps } = jobParts(lines);
  const problems = [];
  const jobCoe = keyValue(own, 'continue-on-error', 4);
  if (jobCoe !== undefined && jobCoe !== 'false' && !how.nonGating) problems.push(`the job has continue-on-error: ${jobCoe}, so its tests cannot fail it (or give the row nonGating: '<reason>')`);
  const holding = steps.filter((s) => runLines(s).includes(how.run));
  for (const step of holding) {
    const name = keyValue(step, 'name', 8) ?? how.run;
    const cond = keyValue(step, 'if', 8);
    const bare = cond?.replace(/^\$\{\{\s*(.*?)\s*\}\}$/, '$1');
    if (cond !== undefined && !STEP_IFS.includes(bare)) problems.push(`the step "${name}" runs only if: ${cond} (allowed: ${STEP_IFS.join(' | ')})`);
    const coe = keyValue(step, 'continue-on-error', 8);
    if (coe !== undefined && coe !== 'false' && !how.nonGating) problems.push(`the step "${name}" has continue-on-error: ${coe}, so its tests cannot fail the job (or give the row nonGating: '<reason>')`);
  }
  return { wf, lines, own, steps: holding, problems };
}
