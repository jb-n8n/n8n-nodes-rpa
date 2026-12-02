// Template: coding-agent-access.json
// Node: Try result
// Parameter: jsonOutput
//
// The try's answer: what Try steps found, or why it did not try (Try Only answers on Data either way).

={{
  (
    (r) => ({
      envelope: r.refused
        ? ENVELOPE_ERROR('try', r.refused)
        : r.try
        ? ENVELOPE_OK('try', r.try)
        : ENVELOPE_ERROR('try', {
          code: 'NO_DOCUMENT',
          message: 'try needs a step document in document.',
          fix: 'Pass the browser step document as document, as Run Steps takes it.',
          decidedBy: 'agent'
        })
    })
  )($json)
}}
