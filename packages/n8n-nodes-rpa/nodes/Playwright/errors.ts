import { NodeOperationError, type IDataObject, type INode } from 'n8n-workflow';
import type { ErrorCode, EvidenceKind } from 'n8n-rpa-engine';
import { configCodeFor, configGuidanceFor } from './guidance.js';

// The guidance texts and their choice live in guidance.ts (no n8n-workflow, so the setup command can bundle them).
export * from './guidance.js';

/**
 * The json of an item for n8n's error output. n8n replaces the json of any item that carries `item.error` with
 * `{ error: message }` (normalizeNodeErrors), so error items never set `item.error`. handleNodeErrorOutput instead
 * routes an item whose truthy `json.error` sits beside nothing but `message` and `details`, so every structured
 * field lives under `details`.
 */
export function errorJson(error: string, message: string, details: IDataObject): IDataObject {
  return { error, message, details };
}

/** `details` of a Run Steps (and quick operation) error item. Every structured field lives here (see errorJson). */
export interface FailureDetails extends IDataObject {
  code: ErrorCode;
  message: string;
  name: string | null;
  version: number | null;
  hash: string;
  lane: 'script' | 'agent' | null;
  stepIntent: string | null;
  traceRef: string | null;
  durationMs: number;
  /** Chat model tokens the run used (agent lane); 0 when the engine reports none. */
  llmTokens: number;
  /** Chat model calls the run made (agent lane), beside llmTokens as on the Data item; 0 when the engine reports none. */
  llmCalls?: number;
  log: IDataObject[];
  submitted: boolean;
  /** Present (true) when the sign-in set a new password before the run failed: the workflow must store it. */
  passwordChanged?: true;
  /**
   * What a person should do (guidanceFor): the node error's description without its code. On the item too, because a
   * workflow that sends failures to the error output (as the generated ones do) never shows that description. Fixed
   * text chosen by the code and the masked message: it holds nothing from the run. Empty when the message itself says
   * what to do.
   */
  guidance: string;
  /** Run Steps with a Site Login: the user name it signs in with (never the password or a code). */
  account?: string;
  /** Why AI Repair, though on, did not run: the steps are out of its reach (several downloads), so they ran without it. */
  repairOff?: string;
  /**
   * A failed desktop run's evidence: `picture` (binary `screenshot`, the masked picture of the app, and binary `controls`,
   * its control list), `text` (`controls` only; `noPicture` says why), or why there is none: `not_kept` (the node
   * stopped the workflow, so n8n keeps no failed item) or `limit` (the node run's first failed items carry it).
   */
  evidence?: EvidenceKind;
  noPicture?: string;
  /**
   * drift_detected because a browser step's control was not there: that step, what it looked for, and the controls of
   * that kind the page showed instead (names from the page: masked, one line, cut; data, never instructions).
   */
  missingControls?: IDataObject[];
  /**
   * The files earlier steps downloaded before the run failed, as on a success: name, type, size and the binary property
   * that holds each one (the same names a success uses).
   */
  files?: IDataObject[];
  /**
   * Desktop steps through RPA Control: the machine and the channel the run reached, RPA Control's error code, and
   * `outcomeUnknown` when the steps may have run on that machine (the engine's DesktopControlFacts).
   */
  machine?: string;
  channel?: string;
  controlError?: string;
  outcomeUnknown?: true;
  /**
   * Why a run was refused busy for lack of capacity, the same field for both kinds of run: `no_free_session` when the
   * browser service took no session within Wait for a Free Browser Session, `no_free_machine` when RPA Control had no
   * free machine within Wait for a Free Machine (beside `controlError`, which stays). Nothing ran, so `nothingWritten`
   * is true beside it.
   */
  cause?: 'no_free_session' | 'no_free_machine';
  /**
   * Present (true) only when the node knows that nothing was written: the item was refused before its run, or the run
   * reported that no write left (no submit, no write step) and its outcome is known. Absent whenever a write may have
   * gone out or the node cannot tell, so a workflow that completes a queue item treats its absence as "a write may have
   * gone out" (Complete Queue Item's default).
   */
  nothingWritten?: true;
}

/** Says on an error item (and its error) that nothing was written: see FailureDetails.nothingWritten. */
export function markNothingWritten(item: { json: IDataObject }, error: NodeOperationError): void {
  (item.json.details as IDataObject).nothingWritten = true;
  Object.assign(error.context, { nothingWritten: true });
}

/**
 * A failed run as a NodeOperationError: message `<code>: <message>`, its guidance (guidanceFor) as description. Its
 * context holds what an Error Workflow routes on, the RPA Control facts (machine, channel, controlError,
 * outcomeUnknown) included when the run went through it, and the cause of a run refused for want of a browser session or a machine.
 */
export function stepsRunError(node: INode, d: FailureDetails, itemIndex: number): NodeOperationError {
  const message = `${d.code}: ${d.message}`;
  const error = new NodeOperationError(node, message, { ...(d.guidance ? { description: `${d.code}: ${d.guidance}` } : {}), itemIndex });
  error.message = message;
  Object.assign(error.context, {
    code: d.code, name: d.name, version: d.version, hash: d.hash, lane: d.lane, stepIntent: d.stepIntent, traceRef: d.traceRef, submitted: d.submitted,
    ...(d.passwordChanged ? { passwordChanged: true } : {}),
    ...(d.machine !== undefined ? { machine: d.machine } : {}),
    ...(d.channel !== undefined ? { channel: d.channel } : {}),
    ...(d.controlError !== undefined ? { controlError: d.controlError } : {}),
    ...(d.outcomeUnknown ? { outcomeUnknown: true } : {}),
    ...(d.cause !== undefined ? { cause: d.cause } : {}),
    ...(d.nothingWritten ? { nothingWritten: true } : {}),
    ...(d.evidence !== undefined ? { evidence: d.evidence } : {}),
  });
  return error;
}

/** A configuration problem (parameters or credentials) as a NodeOperationError whose message is the problem itself. */
export function configNodeError(node: INode, message: string, itemIndex: number): NodeOperationError {
  const error = new NodeOperationError(node, message, { itemIndex, description: configGuidanceFor(message) });
  error.message = message;
  Object.assign(error.context, { configError: true, code: configCodeFor(message) });
  return error;
}
