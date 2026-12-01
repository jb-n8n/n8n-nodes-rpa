// Template: 7-agent-entry.json
// Node: Approval facts
// Parameter: jsonOutput
//
// From n8n's own rows, never the agent's words: the next version (one more than the highest active one), the versions
// that wait for the approver, the approver, and why the steps are not sent ('' when they are): no name, no step
// document, an approval of this bot still waits, or approval by email is not set up.

={{
  (
    (r, rows, f, wf) => (
      (active, waiting) => ({
        name: r.name,
        version: Math.max(0, ...active.map((x) => Number(x.version)).filter((v) => Number.isInteger(v))) + 1,
        waiting,
        approver: String(f.approver ?? ''),
        reason: r.name === ''
          ? 'NO_NAME'
          : r.document === undefined || r.document === null
          ? 'NO_DOCUMENT'
          : waiting.length
          ? 'APPROVAL_OPEN'
          : f.emailApproval !== true || wf === ''
          ? 'NEEDS_FORM'
          : ''
      })
    )(
      rows.filter((x) => x.status === 'active'),
      rows.filter(WAITING_ROW).map((x) => Number(x.version))
    )
  )(
    $('Request').first().json,
    $('Rows of the bot').all().map((i) => i.json).filter((x) => x.name === $('Request').first().json.name),
    $('Set by setup').first().json,
    String($('Send for approval').params.workflowId?.value ?? '')
  )
}}
