// Template: 3-approve-steps.json
// Node: Not a higher version
// Parameter: errorMessage
//
// Why steps were not sent for approval: repaired desktop steps that are not higher than the version in use, or browser
// steps the import's test run stopped in after it blocked a request they send (Partly replayed?), which are approved
// only on the import form, where the requests they need can be ticked.

=Not sent for approval: {{
  $('Repaired steps received').item.json.evidence?.stoppedAt !== undefined
    ? 'steps version ' + $('Repaired steps received').item.json.version + ' for ' + $('Settings').item.json.name
      + ' stopped in the import\'s test run at a request they send. Approve it on the import form, where the requests it needs can be ticked'
    : 'repaired desktop steps version ' + $('Repaired steps received').item.json.version + ' for ' + $('Settings').item.json.name
      + ' are not higher than the version in use'
}}. Nothing was signed.
