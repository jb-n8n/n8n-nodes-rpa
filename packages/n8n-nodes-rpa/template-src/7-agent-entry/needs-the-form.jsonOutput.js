// Template: 7-agent-entry.json
// Node: Needs the form
// Parameter: jsonOutput
//
// The import's test run stopped at a request the steps send (partly replayed): only the import form lets the approver
// allow it, so the steps are not sent by email.

={{
  (
    (x, name) => ({
      envelope: {
        ok: true,
        command: 'approve',
        data: {
          sent: false,
          version: x.version,
          approver: $('Approval facts').first().json.approver,
          needsForm: true,
          reason: 'The test run stopped at step ' + x.evidence.stoppedAt + ', at a request the steps send: only the import form lets the approver allow it.',
          message: 'Version ' + x.version + ' of "' + name + '" was not sent: the import\'s test run stopped at step ' + x.evidence.stoppedAt + ', at a request the steps send, and only the import form, RPA: 5 Import a bot, lets the approver allow it. The person uploads the step document there.'
        }
      }
    })
  )($json, (BOT_NAME)($json.name))
}}
