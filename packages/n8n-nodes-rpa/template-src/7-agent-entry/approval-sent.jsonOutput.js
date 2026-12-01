// Template: 7-agent-entry.json
// Node: Approval sent
// Parameter: jsonOutput
//
// Handed to RPA: 3 Approve steps, which mails the approver and waits for them: the version and name as the import made
// them, the approver from Set by setup, and the time. Never the approval link: it is in the approver's mail only.

={{
  (
    (x, approver, name) => ({
      envelope: {
        ok: true,
        command: 'approve',
        data: {
          sent: true,
          version: x.version,
          approver,
          message: 'Version ' + x.version + ' of "' + name + '" was sent for approval by email to ' + (approver || 'the approver set in RPA: 3 Approve steps') + ' at ' + $now.toISO() + '. Nothing runs until they approve it: status says when it is approved.'
        }
      }
    })
  )($json, String($('Set by setup').first().json.approver ?? ''), (BOT_NAME)($json.name))
}}
