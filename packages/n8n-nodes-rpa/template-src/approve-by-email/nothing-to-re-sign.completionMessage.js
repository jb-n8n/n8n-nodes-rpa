// Template: approve-by-email.json
// Node: Nothing to re-sign
// Parameter: completionMessage
//
// No row to re-sign: why none is listed, and the bots left out because the steps table holds more than one active row
// of them (doubles).

={{
  (
    (doubles, e) =>
      'No active approval made on another n8n with the same key pair as the RPA Step Signing of this workflow would run here but for that. Approvals of another key pair, and approvals not signed with a key pair, are approved again here, never re-signed. Rows signed for another RPA Site Login are re-signed on the copy of this workflow that has it.'
      + (doubles.length ? ' Not listed, as the steps table holds more than one active row of each: ' + doubles.map(e).join(', ') + '. Keep one active row of each, then open this page again.' : '')
  )($json.doubles ?? [], ESCAPE_HTML)
}}
