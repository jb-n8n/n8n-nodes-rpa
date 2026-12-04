// What a run may send to a chat model, decided in one place. Three parties choose, and the strictest wins:
// - the node: AI Repair, and for desktop steps Show the Model Screenshots;
// - the approval: a key-pair approval (pw-steps/3) signs the approver's AI Repair and Pictures (the statement's `ai`);
//   an HMAC approval (pw-steps/2) allows AI repair and never pictures (approvalAi); unsigned steps limit nothing here;
// - the instance policy: `ai` is "off" (no AI repair at all), "text" (repair from the text view, never a picture) or
//   "on" (no limit beyond the other two); left out, it is "on".
// No picture leaves when any of them says no, and AI repair does not run when any says no. Every caller that would
// reach a model asks effectiveAi: the browser run (runTask, which Import Steps' adoption goes through too) and the
// desktop run (runDesktopTask).

/** The instance policy's `ai` values, from the most to the least strict. */
export const AI_POLICY_VALUES = ['off', 'text', 'on'] as const;
export type AiPolicy = (typeof AI_POLICY_VALUES)[number];

/** One party's choice: whether AI repair may run, and whether it may send pictures to the model. */
export interface AiChoice { repair: boolean; pictures: boolean }

/** Who said no: the instance policy, the signed approval, or the node's own setting. */
export type AiOffBy = 'policy' | 'approval' | 'node';

export interface EffectiveAi {
  repair: boolean;
  pictures: boolean;
  /** Who turned AI repair off, the instance policy first; empty when it may run. */
  repairOffBy: AiOffBy[];
  /** Who turned pictures off, the instance policy first; empty when they may go. With repair off, the same as repairOffBy. */
  picturesOffBy: AiOffBy[];
  /** Why AI repair does not run, as a clause naming who can change it; absent when it may run. Holds no bot data. */
  repairOff?: string;
  /** Why the model had the text view only, as a clause naming who can change it; absent when pictures may go. */
  picturesOff?: string;
}

const POLICY_KEEPER = 'whoever keeps this n8n instance\'s policy file can change it';

const REPAIR_OFF: Record<AiOffBy, string> = {
  policy: `the instance policy turns AI off (ai: "off"), and only ${POLICY_KEEPER}`,
  approval: 'the approval of this version does not allow AI repair; an approver can allow it (AI Repair) when signing a new version',
  node: 'AI Repair is off on this node; the workflow\'s editor can turn it on',
};

const PICTURES_OFF: Record<AiOffBy, string> = {
  policy: `the instance policy allows AI repair from the text view only (ai: "text"), and only ${POLICY_KEEPER}`,
  approval: 'the approval of this version does not allow pictures; an approver can allow them (Pictures) when signing a new version with a key pair',
  node: 'Show the Model Screenshots is off in this node\'s Options; the workflow\'s editor can turn it on',
};

const ORDER: readonly AiOffBy[] = ['policy', 'approval', 'node'];

/**
 * A first run (empty steps) is AI repair and nothing else, so with AI off by the instance policy nothing can run. It is
 * a refusal by the policy, and says so the way the node's policy refusals do ("instance policy: ").
 */
export const AI_OFF_FIRST_RUN =
  `instance policy: ai is "off", so AI repair cannot make the first version of these steps. Give the node steps to run, or ask whoever keeps this n8n instance's policy file to allow AI.`;

/**
 * The effective AI setting of one run: the strictest of the node, the approval and the instance policy. `approval` is
 * approvalAi's answer (absent: unsigned steps, so no limit from it). A `policy` that is not one of
 * AI_POLICY_VALUES counts as "off": a value this code does not know never allows more.
 */
export function effectiveAi(given: { node: AiChoice; approval?: AiChoice; policy?: AiPolicy }): EffectiveAi {
  const policy: AiPolicy = given.policy === undefined ? 'on' : (AI_POLICY_VALUES as readonly string[]).includes(given.policy) ? given.policy : 'off';
  const says: Record<AiOffBy, AiChoice> = {
    policy: { repair: policy !== 'off', pictures: policy === 'on' },
    approval: given.approval ? { repair: given.approval.repair === true, pictures: given.approval.pictures === true } : { repair: true, pictures: true },
    node: { repair: given.node.repair === true, pictures: given.node.pictures === true },
  };
  const repairOffBy = ORDER.filter((by) => !says[by].repair);
  const repair = repairOffBy.length === 0;
  const picturesOffBy = repair ? ORDER.filter((by) => !says[by].pictures) : repairOffBy;
  const pictures = repair && picturesOffBy.length === 0;
  return {
    repair, pictures, repairOffBy, picturesOffBy,
    ...(repair ? {} : { repairOff: `AI repair is off: ${repairOffBy.map((by) => REPAIR_OFF[by]).join('; and ')}` }),
    ...(pictures || !repair ? {} : { picturesOff: `pictures were off, so the model had the text view only: ${picturesOffBy.map((by) => PICTURES_OFF[by]).join('; and ')}` }),
  };
}
