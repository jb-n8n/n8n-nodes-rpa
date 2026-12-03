import type { SignedDesktopRow, SignedStepsRow } from 'n8n-rpa-engine';

export const STEPS_TABLE = 'playwright_steps';
export const RUN_TABLE = 'playwright_runs';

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
 * Who re-signed a 0.2 approval with a key pair (RPA: Approve by email, Re-sign 0.2 approvals): the one column the steps
 * table gets by hand, not when it is made. Only a table made by 0.2 holds 0.2 approvals, and n8n adds no column to a
 * table that exists, so the operator adds it before re-signing; without it the re-signing is not saved.
 */
export const RESIGNED_BY_COLUMN: Readonly<{ name: 'resignedBy'; type: ColumnType }> = Object.freeze({ name: 'resignedBy', type: 'string' });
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
