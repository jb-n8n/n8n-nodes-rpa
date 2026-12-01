// Template: 7-agent-entry.json
// Node: Import failed
// Parameter: jsonOutput
//
// Import for approval's error output: its code and message, its guidance as the fix, and who acts on it as Import Steps
// decided (the error catalogue's decision, nodes/Playwright/guidance.ts). An item without one (a setting) is the person's.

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
          decidedBy: e.details?.decidedBy === 'agent' ? 'agent' : 'person'
        }
      }
    })
  )($json, String($json.details?.code ?? ''))
}}
