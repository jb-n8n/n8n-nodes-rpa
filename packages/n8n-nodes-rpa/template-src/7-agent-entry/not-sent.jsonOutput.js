// Template: 7-agent-entry.json
// Node: Not sent
// Parameter: jsonOutput
//
// Why the steps were not sent, from Approval facts: approval by email is not set up (the person approves on the import
// form), an approval of this bot still waits, or the request has no name or no step document.

={{
  (
    (x, name) => ({
      envelope: x.reason === 'NEEDS_FORM'
        ? {
          ok: true,
          command: 'approve',
          data: {
            sent: false,
            version: x.version,
            approver: x.approver,
            needsForm: true,
            reason: 'Approval by email is not set up in this n8n.',
            message: 'Version ' + x.version + ' of "' + name + '" was not sent: approval by email is not set up in this n8n. The person uploads the step document on the import form, RPA: 5 Import a bot, and approves it there.'
          }
        }
        : {
          ok: false,
          command: 'approve',
          error: x.reason === 'APPROVAL_OPEN'
            ? {
              code: 'APPROVAL_OPEN',
              message: 'Version ' + Math.max(...x.waiting) + ' of "' + name + '" waits for the approver: one approval of a bot is open at a time.',
              fix: 'Ask the person to answer the open approval first (or let it expire), then send the steps again.',
              decidedBy: 'person'
            }
            : x.reason === 'NO_NAME'
            ? {
              code: 'NO_NAME',
              message: 'approve needs the bot\'s name in name.',
              fix: 'Pass name: the name the steps run under.',
              decidedBy: 'agent'
            }
            : {
              code: 'NO_DOCUMENT',
              message: 'approve needs the step document in document.',
              fix: 'Pass the step document you tried as document.',
              decidedBy: 'agent'
            }
        }
    })
  )($json, (BOT_NAME)($json.name))
}}
