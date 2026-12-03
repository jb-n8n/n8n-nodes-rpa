// What a desktop repair says about where and why it stopped, from the repair's own stop and the proof's: the closed
// stopReason, the step, and one plain sentence for the person. Shown only (the Repaired Steps item and the approval
// mail): nothing here is signed, and the proof's own evidence is not changed.
import type { DesktopProofEvidence } from './prove.js';
import { repairStopSentence, type RepairStop, type RepairStopReason } from './session.js';

export interface RepairStopReport {
  /** The repair's stop reason when it stopped, else the proof's; null when nothing stopped. */
  stopReason: RepairStopReason | null;
  /** The step (1-based) of that stop, or null. */
  stoppedAtStep: number | null;
  /** One plain sentence (two when the proof stopped earlier or for another reason); empty when nothing stopped. */
  stopLine: string;
}

const OF_PROOF: Record<NonNullable<DesktopProofEvidence['stoppedBecause']>, RepairStopReason> = {
  'declared write': 'declared_write', 'looks like a write': 'looks_like_write', 'held for approval': 'held_for_approval',
};
const PROOF_WHY: Record<RepairStopReason, string> = {
  declared_write: 'it is a declared write step, which was found and not run',
  looks_like_write: 'it looks like a write (the review page flags it), so it was found and not run',
  held_for_approval: 'it waits for your approval, so it was found and not run',
  no_write_control: 'it waits for your approval, so it was found and not run',
};
/** The proof knows only whether a step was held, not why: both held reasons are "held for approval" there. */
const PROOF_OF = (r: RepairStopReason): RepairStopReason => (r === 'no_write_control' ? 'held_for_approval' : r);

export function repairStopReport(stop: RepairStop | null, proof: Pick<DesktopProofEvidence, 'stoppedAt' | 'stoppedBecause'>): RepairStopReport {
  const proofReason = proof.stoppedAt !== null && proof.stoppedBecause !== null ? OF_PROOF[proof.stoppedBecause] : null;
  const proofSentence = proofReason === null ? '' : `The proof, a fresh replay of the repaired steps, stopped at step ${proof.stoppedAt} because ${PROOF_WHY[proofReason]}.`;
  if (!stop) {
    return proofReason === null ? { stopReason: null, stoppedAtStep: null, stopLine: '' } : { stopReason: proofReason, stoppedAtStep: proof.stoppedAt, stopLine: proofSentence };
  }
  const repair = repairStopSentence(stop);
  const step = stop.index + 1;
  let line = repair;
  if (proofReason !== null && proof.stoppedAt !== null) {
    if (proof.stoppedAt < step) line = `${proofSentence} ${repair}`;
    else if (proof.stoppedAt === step && proofReason !== PROOF_OF(stop.reason)) line = `${repair} The proof stopped at the same step because ${PROOF_WHY[proofReason]}.`;
  }
  return { stopReason: stop.reason, stoppedAtStep: step, stopLine: line };
}
