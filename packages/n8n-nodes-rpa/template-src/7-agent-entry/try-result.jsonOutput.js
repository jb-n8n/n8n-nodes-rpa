// Template: 7-agent-entry.json
// Node: Try result
// Parameter: jsonOutput
//
// The try's answer: what Try steps found, or why it did not try (Try Only answers on Data either way).

={{
  (
    (r) => ({
      envelope: r.refused
        ? { ok: false, command: 'try', error: r.refused }
        : r.try
        ? { ok: true, command: 'try', data: r.try }
        : {
          ok: false,
          command: 'try',
          error: {
            code: 'NO_DOCUMENT',
            message: 'try needs a step document in document.',
            fix: 'Pass the browser step document as document, as Run Steps takes it.',
            decidedBy: 'agent'
          }
        }
    })
  )($json)
}}
