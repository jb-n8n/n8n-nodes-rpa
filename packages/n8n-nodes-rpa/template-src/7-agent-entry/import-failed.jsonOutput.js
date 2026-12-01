// Template: 7-agent-entry.json
// Node: Import failed
// Parameter: jsonOutput
//
// Import for approval's error output: its code and message, and its guidance as the fix. A sign-in that was refused or
// blocked, a missing browser or a setting is for the person; anything else (the steps) for the agent.

={{
  (
    (e, code) => ({
      envelope: {
        ok: false,
        command: 'approve',
        error: {
          code: code === '' ? 'SETTING' : code.toUpperCase(),
          message: String(e.message ?? e.error ?? ''),
          fix: String(e.details?.guidance ?? ''),
          decidedBy: code === '' || ['login_failed', 'account_locked', 'locked_out', 'auth_blocked', 'browser_unavailable', 'site_down'].includes(code) ? 'person' : 'agent'
        }
      }
    })
  )($json, String($json.details?.code ?? ''))
}}
