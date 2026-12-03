import type { INodeProperties } from 'n8n-workflow';

const signSteps = { show: { operation: ['signSteps'] } };

export const SIGN_INPUT_NOTICE = 'Signs the incoming item, which must be a Repaired steps item from Run Steps or Import Steps. Nothing else can be signed.';

/** What n8n's workflow builders read instead of the notice for people: only a person's approval path signs (AGENTS.md). */
export const SIGN_STEPS_BUILDER_HINT =
  `${SIGN_INPUT_NOTICE} A coding agent never adds, edits or runs Sign Steps, nor binds RPA Step Signing to it, except that running RPA: Coding agent access as the setup command made it, or a copy of it, is expected: its Sign Steps node only checks (Check Only), and a copy keeps it as it is.`;

export const signStepsProperties: INodeProperties[] = [
  { displayName: SIGN_INPUT_NOTICE, name: 'signInputNotice', type: 'notice', default: '', displayOptions: signSteps },
  {
    displayName: 'Approved',
    name: 'approved',
    type: 'boolean',
    default: false,
    hint: 'Off records a rejection',
    description: 'Whether the approver accepted the repaired steps. Map it from the approval answer, for example {{ $json.data.approved }}.',
    // The notice above reaches people only: n8n's workflow builders (the MCP's get_node_types) read this instead.
    builderHint: { propertyHint: SIGN_STEPS_BUILDER_HINT },
    displayOptions: signSteps,
  },
  {
    displayName: 'Approver',
    name: 'approverFrom',
    type: 'options',
    default: 'approvedBy',
    options: [
      { name: 'Approved By', value: 'approvedBy', description: 'The address in Approved By, or the one address on the allowlist when it is empty' },
      {
        name: 'Who Signed In to n8n on the Approval Form',
        value: 'formSignIn',
        description: 'The n8n user who submitted the form page named in Approval Form Page. Its form must use n8n User Auth.',
      },
    ],
    description: 'Where the approver comes from. Either way, the approver must be on the Approver Allowlist.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Approval Form Page',
    name: 'approvalFormPage',
    type: 'string',
    default: 'Review and approve',
    noDataExpression: true,
    description:
      'With Approver set to who signed in to n8n: the name of the form page where the approver decides. The email of the n8n user who submitted that page is recorded as the approver. Must be set directly, not with an expression.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Approved By',
    name: 'approverId',
    type: 'string',
    default: '',
    placeholder: 'ops-lead@example.com',
    description:
      'Who decided: an address on the Approver Allowlist. Leave it empty when the allowlist holds one address: that address is recorded. With more than one, it is required. Not used when Approver is who signed in to n8n.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Approver Allowlist',
    name: 'approverAllowlist',
    type: 'string',
    default: '',
    required: true,
    noDataExpression: true,
    placeholder: 'ops-lead@example.com, owner@example.com',
    description: 'Comma-separated approvers who may approve or reject repaired steps. Must be set directly, not with an expression.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Write Steps',
    name: 'writeSteps',
    type: 'string',
    default: '',
    placeholder: '7, 9',
    hint: 'Desktop steps only. Leave empty when no step saves, posts or submits.',
    description:
      'Desktop steps only: the numbers of the steps that save, post or submit, as the approver declared them (the change list numbers every step; the safety flags list the candidates). Listed steps are signed as writes, so the desktop runner lets them act on the write controls and gated keys of its policy. The runner refuses a write only on those: leaving a step unlisted does not stop it from saving unless its control is in the runner policy. Map it from the approval answer. Browser steps refuse a value here.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Optional Groups',
    name: 'optionalGroups',
    type: 'string',
    default: '',
    placeholder: '9-14 exportSales',
    hint: 'Browser steps only. Leave empty when every step always runs.',
    description:
      'Browser steps only: the groups of steps the approver made optional, one per line as first-last variable. Steps 9 to 14 then run only when the run variable exportSales is true (Run Steps → Options → Variables, true or false). Signed with the steps. Map it from the approval answer.',
    displayOptions: signSteps,
  },
  {
    displayName: 'Allowed Requests',
    name: 'allowedRequests',
    type: 'string',
    default: '',
    placeholder: '7 POST erp.example.com/export',
    hint: 'Browser steps only. Leave empty to allow none.',
    description:
      "Browser steps only: the requests the approver allowed, one per line as step METHOD host/path. Each may be sent only while its step runs, exactly as written, at most 3 times a run of the step. Signed with the steps. With a Site Login, it must also be in its Forms It May Submit unless the Site Login's Approvers May Allow Requests is on. Map it from the approval answer.",
    displayOptions: signSteps,
  },
  {
    displayName: 'AI Repair',
    name: 'aiRepairAllowed',
    type: 'boolean',
    default: true,
    hint: 'Key-pair approvals only',
    description:
      "Whether the approver lets AI repair work on this bot, as chosen on the review page. Signed with the steps in a key-pair approval (RPA Step Signing with Key Type Ed25519); an HMAC approval carries no AI choice. Map it from the approval answer.",
    displayOptions: signSteps,
  },
  {
    displayName: 'Pictures',
    name: 'picturesAllowed',
    type: 'boolean',
    default: false,
    hint: 'Key-pair approvals only',
    description:
      "Whether the approver lets an AI repair of this bot send screenshots to the model, as chosen on the review page. Signed with the steps in a key-pair approval (RPA Step Signing with Key Type Ed25519); an HMAC approval carries no AI choice. Map it from the approval answer.",
    displayOptions: signSteps,
  },
  {
    // Shown with every other field: a field hidden by an expression's value would be dropped when n8n saves the node.
    displayName: 'Check Only',
    name: 'checkOnly',
    type: 'boolean',
    default: false,
    hint: 'On signs and records nothing',
    description:
      "Whether to only report what this node signs for: the name of its RPA Site Login, and whether the signature of an approved version on the input item (an active row of the steps table) verifies with this node's RPA Step Verification (without one, its RPA Step Signing key) and Site Login. RPA: Import and approve a bot does this before its review page.",
    displayOptions: signSteps,
  },
  {
    displayName: 'Re-Sign an Approval',
    name: 'resignHmac',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    hint: 'On re-signs the row with the key pair, steps unchanged',
    description:
      "Whether the input item is an active row of the steps table to re-sign with this node's key pair (RPA Step Signing with Key Type Ed25519), steps unchanged. A row approved with an HMAC key (0.2) is re-signed only if it verifies as a run checks it, with this node's RPA Step Verification (its Legacy HMAC Key) and RPA Site Login: same steps, name, version and approver, marked as migrated from pw-steps/2, with AI Repair allowed and Pictures not, whatever this node's AI Repair and Pictures say (a 0.2 approval bound neither; only a fresh approval grants Pictures). A key-pair row approved on another n8n instance is re-signed only if it was approved with this node's own key pair (never another key, even a trusted one), verifies with this node's RPA Step Verification (Revoked Versions included) for these steps, is unexpired, and its steps pass this node's RPA Site Login: it is bound to this instance and Site Login with the same approver and AI choices, an expiry no later than before, and the instance it came from. Approved is the confirmation, and the one who confirms must be on the Approver Allowlist; the output names them as resignedBy. RPA: Approve by email's Re-sign approvals page does this. Must be set directly, not with an expression.",
    displayOptions: signSteps,
  },
];
