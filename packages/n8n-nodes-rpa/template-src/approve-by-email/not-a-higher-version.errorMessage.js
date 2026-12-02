// Template: approve-by-email.json
// Node: Not a higher version
// Parameter: errorMessage
//
// Why steps were not sent for approval (REFUSAL_REASON in snippets.js): repaired desktop steps that are not higher than
// the version in use, or browser steps that need a request allowed (partly replayed, or a test run that blocked one),
// which are approved only on the import form, where the requests they need can be ticked.

=Not sent for approval: {{
  (REFUSAL_REASON)($('Repaired steps received').item.json, $('Settings').item.json.name)
}}. Nothing was signed.
