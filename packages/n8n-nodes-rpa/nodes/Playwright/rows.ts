import type { SignedDesktopRow, SignedStepsRow } from 'n8n-rpa-engine';
import { SHIPPED_WORKFLOWS } from './shipped-workflows.js';

export const STEPS_TABLE = 'playwright_steps';
export const RUN_TABLE = 'playwright_runs';

/**
 * What a caller of RPA: Approved steps (templates/approved-steps.json) asks for, with the least it needs: `active` the
 * newest approved row with its signed steps (what Run Steps takes); `pending` the rows that wait for a decision or failed
 * to sign, without steps; `versions` and `list` version numbers and states, of one bot or of every bot; `status` the
 * same as versions, with the newest approved row's signed steps for a check.
 */
export const APPROVED_STEPS_WANTS = ['active', 'pending', 'versions', 'status', 'list'] as const;
export type ApprovedStepsWant = (typeof APPROVED_STEPS_WANTS)[number];
/**
 * RPA: Approved steps in a workflow picker (an Execute Workflow node's Workflow, Run Steps' Approved Steps Workflow): by
 * ID when known, else named and unpicked, for the person to pick from the list.
 */
export function approvedStepsPicker(workflowId: string | undefined): Record<string, unknown> {
  return workflowId ? { __rl: true, mode: 'id', value: workflowId } : { __rl: true, mode: 'list', value: '', cachedResultName: APPROVED_STEPS_WORKFLOW };
}
/**
 * Its parameters: the workflow by ID when known, else named and unpicked (the person picks it; until then n8n stops at
 * the node with its own message), and its two inputs, `name` (a literal or an n8n expression) and `want`. It runs once
 * and waits for the answer.
 */
export function approvedStepsCall(workflowId: string | undefined, name: string, want: ApprovedStepsWant): Record<string, unknown> {
  const input = (id: string) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, canBeUsedToMatch: true, type: 'string', removed: false });
  return {
    source: 'database',
    workflowId: approvedStepsPicker(workflowId),
    workflowInputs: {
      mappingMode: 'defineBelow', value: { name, want }, matchingColumns: [], schema: [input('name'), input('want')],
      attemptToConvertTypes: false, convertFieldsToString: true,
    },
    mode: 'once',
    options: { waitForSubWorkflow: true },
  };
}
export const APPROVED_STEPS_WORKFLOW = SHIPPED_WORKFLOWS.approvedSteps.name;

export type ColumnType = 'string' | 'number' | 'boolean';
export const STEPS_TABLE_COLUMNS: readonly { name: string; type: ColumnType }[] = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'number' },
  { name: 'steps', type: 'string' },
  { name: 'hash', type: 'string' },
  { name: 'signature', type: 'string' },
  { name: 'approvedBy', type: 'string' },
  { name: 'approvedAt', type: 'string' },
  { name: 'status', type: 'string' },
  { name: 'expiresAt', type: 'string' },
];
/**
 * The run log's columns, in the order a new table gets them: first what a person reads (name, code, message, guidance,
 * file, account), then the rest. Rows are written by column name, so a table made in another order (by an earlier
 * version) gets its rows all the same.
 */
export const RUN_TABLE_COLUMNS: readonly { name: string; type: ColumnType }[] = [
  { name: 'name', type: 'string' },
  { name: 'code', type: 'string' },
  // Added after the first version. A table made earlier has none of these four: the generated workflow writes the
  // columns the table has (see import/workflow.ts), and the templates write only the first version's ten.
  { name: 'message', type: 'string' },
  { name: 'guidance', type: 'string' },
  { name: 'file', type: 'string' },
  { name: 'account', type: 'string' },
  { name: 'lane', type: 'string' },
  { name: 'version', type: 'number' },
  { name: 'hash', type: 'string' },
  { name: 'confirmed', type: 'boolean' },
  { name: 'rowCount', type: 'number' },
  { name: 'durationMs', type: 'number' },
  { name: 'llmTokens', type: 'number' },
  { name: 'executionId', type: 'string' },
];
/**
 * The run log's columns of the first version, in its order: every playwright_runs table has them, also one made by an
 * earlier version.
 */
export const RUN_TABLE_FIRST_COLUMNS: readonly { name: string; type: ColumnType }[] = ['name', 'lane', 'version', 'hash', 'confirmed', 'rowCount', 'durationMs', 'llmTokens', 'code', 'executionId']
  .map((name) => RUN_TABLE_COLUMNS.find((c) => c.name === name)!);

/** The record Sign Steps outputs, shaped as a row of the steps table (the approval template writes it by hash). */
export interface StepsRecord {
  name: string; version: number; steps: string; hash: string; signature: string; approvedBy: string; approvedAt: string; status: 'active' | 'rejected';
  /** Desktop steps signed by Sign Steps: the steps signed as writes (1-based) with their intents. Not a table column. */
  writeSteps?: { step: number; intent: string }[];
  /** Desktop steps: one line naming them, `Signed as writes: step 16 (Click Save)`, for the approval's confirmation. Not a table column. */
  writeLine?: string;
  /** Browser steps signed with optional groups: `Optional groups: steps 9 to 14 run only when exportSales is true`. Not a table column. */
  groupLine?: string;
  /** Browser steps signed with allowed requests: `Allowed requests: step 7 POST host/path`. Not a table column. */
  allowLine?: string;
}

export function signedRecord(row: SignedStepsRow | SignedDesktopRow): StepsRecord {
  return {
    name: row.name, version: row.version, steps: JSON.stringify(row.steps), hash: row.hash, signature: row.signature,
    approvedBy: row.approvedBy, approvedAt: row.approvedAt, status: 'active',
  };
}

export function rejectedRecord(p: { name: string; version: number; hash: string }, approvedBy: string, at: Date): StepsRecord {
  return { name: p.name, version: p.version, steps: '', hash: p.hash, signature: '', approvedBy, approvedAt: at.toISOString(), status: 'rejected' };
}
