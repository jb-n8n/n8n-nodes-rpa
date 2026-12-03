// Failure evidence of desktop runs, on the node's side: whether a failed item may carry it (the instance policy's
// desktop.evidence), whether n8n keeps the failed item at all (On Error), and the share of one node run.
import type { EvidenceMode } from 'n8n-rpa-engine';
import type { NodeContext } from './context.js';
import { desktopEvidenceOn, type PolicyState } from './policy.js';

/** At most this many failed items of one node run carry evidence; later ones say `evidence: "limit"`. */
export const MAX_EVIDENCE_ITEMS = 10;

const carried = new WeakMap<object, number>();

/**
 * What the run asks the engine for. Nothing when the policy turns evidence off. When the node stops the workflow on an
 * error (On Error is not a Continue), n8n keeps no failed item, so nothing is taken and the error says none was kept
 * (`not_kept`), as for a browser run's failure picture. Otherwise the evidence, until the node run's share is used.
 */
export function evidenceInput(ctx: NodeContext, policy: PolicyState): { evidence?: EvidenceMode } {
  if (!desktopEvidenceOn(policy)) return {};
  if (!ctx.continueOnFail()) return { evidence: 'not_kept' };
  return { evidence: (carried.get(ctx) ?? 0) >= MAX_EVIDENCE_ITEMS ? 'limit' : 'take' };
}

/** Counts a failed item that carries evidence towards the node run's share. */
export function noteEvidence(ctx: NodeContext, r: { evidence?: string }): void {
  if (r.evidence === 'picture' || r.evidence === 'text') carried.set(ctx, (carried.get(ctx) ?? 0) + 1);
}
