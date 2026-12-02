// Draft mode. Reachable only through adoptDraft and the agent entry's try (import/try.ts): runTask never reads a draft
// flag, TaskInput has none, and the package exports none of this module's functions (only the TriedFile type). Nothing
// a caller passes to runTask can turn it on.
import { IMPORT_EMPTY, IMPORT_REFUSES_WRITES, importStepMessage } from '../messages.js';
import { noWritePolicy } from '../policy/derive.js';
import { flattenSteps } from '../policy/validate.js';
import { parseScript } from '../steps/parse.js';
import type { Script } from '../types.js';
import { codeSettings, laneFailure, laneMasker } from './script-lane.js';
import { runTask, type TaskFailure, type TaskInput, type TaskResult } from './task.js';
import { isEmptySteps } from './trust.js';
import { learningTasks } from './learning.js';

/** A draft-mode run: a task without trust (draft mode has its own) and without a start-status mode. */
export type DraftTaskInput = Omit<TaskInput, 'trust' | 'startStatus'>;

/** The steps an import may never run: form submissions and downloads through a form (paginate bodies included). */
export const draftWrites = (steps: Script['steps']) =>
  flattenSteps(steps).filter((s) => 'submit' in s || ('download' in s && s.download.via !== undefined));

/**
 * One run in draft mode. Before any browser: the document is copied (plain data only) and parsed, and one that is
 * empty, does not parse, or submits or downloads through a form is refused (policy_violation, configError). The copy
 * then runs as an ordinary task whose trust is a first run's (unsigned, writes allowed: the sign-in is the only one
 * left) under the no-write policy, so every session (script, agent, prove) is no-write and the Site Login rules still
 * decide where the password is typed. A control not found also has the later steps on its page checked, without acting
 * (reportEveryMissing), and its message says to change the step's control name instead of Find by (importStepMessage).
 * Rows, files and captures are removed from a success, and the files from a failure: nothing from an adoption run is
 * delivered. Never throws.
 */
export async function runDraft(input: DraftTaskInput): Promise<TaskResult> {
  return nothingDelivered(await draftRun(input, false));
}

/** A file a try's run downloaded: its name and size only, never its bytes. */
export interface TriedFile { name: string; size: number }

/**
 * The agent entry's try: one run in draft mode, as runDraft, with every write blocked and nothing delivered, without
 * repair (the caller's is dropped) and with the roles of the controls a page offers at a missing control (offerRoles).
 * What it keeps of the files a run downloaded is their names and sizes. Never throws.
 */
export async function tryRun(input: DraftTaskInput): Promise<{ result: TaskResult; files: TriedFile[] }> {
  const { repair: _repair, ...withoutRepair } = input;
  const r = await draftRun(withoutRepair, true);
  const files = (r.files ?? []).map((f) => ({ name: f.fileName, size: f.data.length }));
  return { result: nothingDelivered(r), files };
}

/** A draft-mode run's result as runDraft and tryRun give it: rows, files and captures off a success, files off a failure. */
function nothingDelivered(r: TaskResult): TaskResult {
  if (r.ok) return { ...r, rows: [], files: [], outputs: [] };
  // A control not found: the advice is for the person on the form (the step's own failure, which self-repair reads, is kept).
  const { files: _files, ...failed } = r;
  return { ...failed, message: importStepMessage(r.message) };
}

/** The draft-mode run of runDraft and tryRun, as it ran (rows and files still on it). */
async function draftRun(input: DraftTaskInput, offerRoles: boolean): Promise<TaskResult> {
  const t0 = Date.now();
  // The run masker, without a signing key: draft mode has no trust input.
  const masker = laneMasker({ secrets: input.secrets, endpoint: input.endpoint });
  const refuse = (message: string): TaskFailure => ({ ...laneFailure(t0, masker, 'policy_violation', masker.mask(message)), lane: 'script', configError: true });
  if (isEmptySteps(input.script)) return refuse(IMPORT_EMPTY);
  let raw: unknown;
  let script: Script;
  try {
    // A plain-data copy: what was checked here is exactly what the lane parses and runs.
    raw = structuredClone(input.script);
    script = parseScript(raw, { defaultStartUrl: input.policy.startUrl });
  } catch (err) {
    return refuse(err instanceof Error ? err.message : 'the steps could not be read');
  }
  if (draftWrites(script.steps).length > 0) return refuse(IMPORT_REFUSES_WRITES);
  // Built key by key: nothing else from the caller reaches the task (a stray trust or startStatus included).
  const task: TaskInput = {
    script: raw, trust: { required: false, allowUnsignedWrites: true }, policy: { ...noWritePolicy(input.policy), learnWrites: true }, endpoint: input.endpoint,
    ...(input.secrets ? { secrets: input.secrets } : {}), ...codeSettings(input), ...(input.output ? { output: input.output } : {}), ...(input.vars ? { vars: input.vars } : {}),
    ...(input.budgetMs !== undefined ? { budgetMs: input.budgetMs } : {}),
    ...(input.defaultStepTimeoutMs !== undefined ? { defaultStepTimeoutMs: input.defaultStepTimeoutMs } : {}),
    ...(input.viewport ? { viewport: input.viewport } : {}), ...(input.saveTrace ? { saveTrace: input.saveTrace } : {}),
    ...(input.signal ? { signal: input.signal } : {}), ...(input.repair ? { repair: input.repair } : {}),
    // Nothing is signed yet and writes are blocked: a missing control also names the later steps' missing controls on that page.
    reportEveryMissing: true,
    ...(offerRoles ? { offerRoles: true } : {}),
  };
  // The test run learns the writes the steps send (never sends one): the only task runTask lets keep learnWrites.
  learningTasks.add(task);
  return runTask(task);
}
