// Template: 7-agent-entry.json
// Node: Steps result
// Parameter: jsonOutput
//
// The approved step document of the bot: its newest active version, only when its signature fits (Check Only).

={{
  (
    (a, check, name) => ({
      envelope: a.version === undefined
        ? {
          ok: false,
          command: 'steps',
          error: {
            code: 'NOT_APPROVED',
            message: 'No version of "' + name + '" is approved.',
            fix: 'Send the steps for approval (approve), then ask the person to approve them.',
            decidedBy: 'agent'
          }
        }
        : check.approvedVersion?.signatureFits !== true
        ? {
          ok: false,
          command: 'steps',
          error: {
            code: 'SIGNATURE',
            message: 'The signature of version ' + a.version + ' of "' + name + '" does not fit the signing key and Site Login of this workflow, so its steps are not returned.',
            fix: 'Ask the person: the approved row was changed, or signed with another key or Site Login. They approve the steps again on the import form.',
            decidedBy: 'person'
          }
        }
        : { ok: true, command: 'steps', data: JSON.parse(a.steps) }
    })
  )($('Active row').first().json, $json, (BOT_NAME)($('Request').first().json.name))
}}
