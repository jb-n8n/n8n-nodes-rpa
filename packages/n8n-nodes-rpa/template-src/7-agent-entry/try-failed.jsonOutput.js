// Template: 7-agent-entry.json
// Node: Try failed
// Parameter: jsonOutput
//
// Try steps stopped on its own settings (its error output): a setting or credential of this workflow, for the person.

={{
  (
    (e) => ({
      envelope: {
        ok: false,
        command: $('Request').first().json.action,
        error: {
          code: 'SETTING',
          message: String(e.message ?? e.error ?? ''),
          fix: String(e.details?.guidance ?? '') || 'Ask the person to correct the settings of Try steps in this workflow, as the message says.',
          decidedBy: 'person'
        }
      }
    })
  )($json)
}}
