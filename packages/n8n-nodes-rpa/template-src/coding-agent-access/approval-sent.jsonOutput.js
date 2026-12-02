// Template: coding-agent-access.json
// Node: Approval sent
// Parameter: jsonOutput
//
// Handed to RPA: Approve by email, which mails the approver and waits for them: the version and name as the import made
// them, the approver from Set by setup, and the time. Never the approval link: it is in the approver's mail only. A Send
// for approval turned off passes the item on without starting anything (no sub-execution on it): then nothing was sent.

={{
  (
    (x, approver, name, started) => ({
      envelope: started
        ? ENVELOPE_OK('approve', {
          sent: true,
          version: x.version,
          approver,
          message: 'Version ' + x.version + ' of "' + name + '" was sent for approval by email to ' + (approver || 'the approver set in RPA: Approve by email') + ' at ' + $now.toISO() + '. Nothing runs until they approve it: status says when it is approved.'
        })
        : ENVELOPE_OK('approve', {
          sent: false,
          version: x.version,
          approver,
          needsForm: true,
          reason: 'Send for approval is turned off in this workflow.',
          message: 'Version ' + x.version + ' of "' + name + '" was not sent: Send for approval is turned off in RPA: Coding agent access. The person turns it on (or runs npx n8n-nodes-rpa setup again), or uploads the step document on the import form, RPA: Import and approve a bot, and approves it there.'
        })
    })
  )(
    $json,
    String($('Set by setup').first().json.approver ?? ''),
    (BOT_NAME)($json.name),
    Boolean($('Send for approval').first()?.metadata?.subExecution)
  )
}}
