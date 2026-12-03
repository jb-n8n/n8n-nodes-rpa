// One step of a job of a workflow file, read as text: its `run:` block and its `working-directory:`. The guard tests
// compare steps that must stay the same text, and the desktop workflow's msi job runs the release workflow's checks of
// the MSI on the MSI it built (.github/workflows/desktop.yml), so that a release is not the first run of them.
// It reads the layout this repository's workflows are written in: a job at two spaces, its steps at six (`- name:`),
// a step's keys at eight, and a `run: |` block at ten.
//   node .github/scripts/workflow-step.mjs <workflow file> <job> <step name>   prints the step's run block
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The step named `name` of job `job` in the workflow text: { run, workingDirectory, text }. Throws when there is not exactly one. */
export function workflowStep(workflow, job, name) {
  const lines = workflow.replace(/\r\n/g, '\n').split('\n');
  const start = lines.indexOf(`  ${job}:`);
  if (start < 0) throw new Error(`no job ${job}`);
  let end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  if (end < 0) end = lines.length;
  const heads = [];
  for (let i = start + 1; i < end; i++) if (lines[i] === `      - name: ${name}`) heads.push(i);
  if (heads.length !== 1) throw new Error(`job ${job} has ${heads.length} steps named ${name}, not one`);
  let stop = lines.findIndex((l, i) => i > heads[0] && i < end && /^ {6}- /.test(l));
  if (stop < 0) stop = end;
  const step = lines.slice(heads[0], stop);
  const at = step.indexOf('        run: |');
  if (at < 0) throw new Error(`step ${name} of job ${job} has no run: | block`);
  const run = [];
  for (const line of step.slice(at + 1)) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    run.push(line.slice(10));
  }
  while (run.length && run[run.length - 1] === '') run.pop();
  const wd = step.map((l) => /^ {8}working-directory: (.+)$/.exec(l)).find(Boolean);
  return { run: `${run.join('\n')}\n`, workingDirectory: wd ? wd[1] : null, text: step.join('\n') };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, job, name] = process.argv.slice(2);
  try {
    process.stdout.write(workflowStep(readFileSync(file, 'utf8'), job, name).run);
  } catch (error) {
    process.stdout.write(`::error::${String(error.message).replace(/[\r\n]+/g, ' ')}\n`);
    process.exitCode = 1;
  }
}
