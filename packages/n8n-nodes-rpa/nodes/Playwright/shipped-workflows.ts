/**
 * The workflows that ship with the package (templates/<file>), by their names, with the numbered names they had up to
 * 0.2.0 (`was`). A workflow in n8n keeps the name it was imported or made with: the setup command finds the import form
 * and the coding agent access workflow by either name and gives an old-named one its new name when it writes it, and
 * every lookup by name accepts both. This is the one list of the old names; nothing else names them. A workflow first
 * shipped after 0.2.0 has none (`was` null).
 */
export const SHIPPED_WORKFLOWS = {
  importForm: { name: 'RPA: Import and approve a bot', was: 'RPA: 5 Import a bot', file: 'import-and-approve-a-bot.json' },
  approveByEmail: { name: 'RPA: Approve by email', was: 'RPA: 3 Approve steps', file: 'approve-by-email.json' },
  codingAgentAccess: { name: 'RPA: Coding agent access', was: 'RPA: 7 Agent entry', file: 'coding-agent-access.json' },
  oneTimeCode: { name: 'RPA: One-time sign-in code', was: 'RPA: 6 One-time code', file: 'one-time-sign-in-code.json' },
  scheduledBot: { name: 'RPA example: Scheduled bot with self-repair', was: 'RPA: 2 Data feed', file: 'example-scheduled-bot.json' },
  connectionCheck: { name: 'RPA example: Connection check', was: 'RPA: 0 Connection check', file: 'example-connection-check.json' },
  helloWorld: { name: 'RPA example: Hello world', was: 'RPA: Hello world', file: 'example-hello-world.json' },
  operations: { name: 'RPA: Operations', was: null, file: 'operations.json' },
  approvedSteps: { name: 'RPA: Approved steps', was: null, file: 'approved-steps.json' },
} as const;

export type ShippedWorkflow = keyof typeof SHIPPED_WORKFLOWS;
/** The shipped workflows that had another name up to 0.2.0. */
export type RenamedWorkflow = { [K in ShippedWorkflow]: (typeof SHIPPED_WORKFLOWS)[K]['was'] extends string ? K : never }[ShippedWorkflow];

/** A shipped workflow's name as a text names it for a reader whose n8n may still hold it under its old name. */
export const nameAndWas = (w: RenamedWorkflow): string => `${SHIPPED_WORKFLOWS[w].name} (named ${SHIPPED_WORKFLOWS[w].was} if it was imported from 0.2.0 or earlier)`;
