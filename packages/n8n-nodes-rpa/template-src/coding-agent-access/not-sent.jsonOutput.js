// Template: coding-agent-access.json
// Node: Not sent
// Parameter: jsonOutput
//
// Why the steps were not sent, from Approval facts: approval by email is not set up, or the step document holds desktop
// steps (either way the person approves on the import form), an approval of this bot still waits, or the request has no
// name or no step document.

={{
  (
    (x, name) => ({
      envelope: x.reason === 'NEEDS_FORM'
        ? ENVELOPE_OK('approve', {
          sent: false,
          version: x.version,
          approver: x.approver,
          needsForm: true,
          reason: 'Approval by email is not set up in this n8n.',
          message: 'Version ' + x.version + ' of "' + name + '" was not sent: approval by email is not set up in this n8n. The person uploads the step document on the import form, RPA: Import and approve a bot, and approves it there.'
        })
        : x.reason === 'DESKTOP_STEPS'
        ? ENVELOPE_OK('approve', {
          sent: false,
          version: x.version,
          approver: x.approver,
          needsForm: true,
          reason: 'Desktop steps are approved on the import form, where the approver marks the steps that save, send or submit.',
          message: 'Version ' + x.version + ' of "' + name + '" was not sent: it holds desktop steps, which are approved on the import form, RPA: Import and approve a bot, where the approver marks the steps that save, send or submit. The person uploads the step document there.'
        })
        : ENVELOPE_ERROR('approve', x.reason === 'APPROVAL_OPEN'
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
          })
    })
  )($json, (BOT_NAME)($json.name))
}}
