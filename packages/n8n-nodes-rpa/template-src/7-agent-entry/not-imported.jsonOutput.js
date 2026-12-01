// Template: 7-agent-entry.json
// Node: Not imported
// Parameter: jsonOutput
//
// The import gave no step list to send (Import for approval's Data item lists each one with its reason).

={{
  (
    (drafts) => ({
      envelope: {
        ok: false,
        command: 'approve',
        error: {
          code: 'NOT_IMPORTED',
          message: drafts.length ? drafts.map((d) => String(d.reason ?? '')).filter((s) => s !== '').join(' ') || 'The import gave no step list to approve.' : 'The import gave no step list to approve.',
          fix: 'Correct the step document as the message says, try it, then send it again.',
          decidedBy: 'agent'
        }
      }
    })
  )(Array.isArray($json.drafts) ? $json.drafts : [])
}}
