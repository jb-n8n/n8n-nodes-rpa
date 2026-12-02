// Template: coding-agent-access.json
// Node: Needs the form
// Parameter: jsonOutput
//
// The import's test run stopped at a request the steps send (partly replayed), or blocked one or more requests they
// send: only the import form lets the approver allow them, so the steps are not sent by email.

={{
  (
    (x, name, n) => (
      (what, them) => ({
        envelope: ENVELOPE_OK('approve', {
          sent: false,
          version: x.version,
          approver: $('Approval facts').first().json.approver,
          needsForm: true,
          reason: 'The test run ' + what + ': only the import form lets the approver allow ' + them + '.',
          message: 'Version ' + x.version + ' of "' + name + '" was not sent: the import\'s test run ' + what + ', and only the import form, RPA: Import and approve a bot, lets the approver allow ' + them + '. The person uploads the step document there.'
        })
      })
    )(
      x.evidence?.stoppedAt !== undefined
        ? 'stopped at step ' + x.evidence.stoppedAt + ', at a request the steps send'
        : 'blocked ' + (n === 1 ? 'a request' : n + ' requests') + ' the steps send',
      x.evidence?.stoppedAt === undefined && n > 1 ? 'them' : 'it'
    )
  )($json, (BOT_NAME)($json.name), [].concat($json.evidence?.blocked ?? []).length + Number($json.evidence?.blockedMore ?? 0))
}}
