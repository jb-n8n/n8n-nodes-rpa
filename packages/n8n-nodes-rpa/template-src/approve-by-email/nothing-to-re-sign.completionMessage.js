// Template: approve-by-email.json
// Node: Nothing to re-sign
// Parameter: completionMessage
//
// No row to re-sign: why none is listed, the bots left out because the steps table holds more than one active row of
// them (doubles), and what the Legacy HMAC Key still allows.

={{
  (
    (doubles, e) =>
      'No active approval made with an HMAC key (0.2) verifies with the RPA Step Verification and RPA Site Login of this workflow, and none made on another n8n with the same key pair as the RPA Step Signing of this workflow would run here but for that. Approvals of another key pair are approved again here, never re-signed. Rows signed for another RPA Site Login are re-signed on the copy of this workflow that has it.'
      + (doubles.length ? ' Not listed, as the steps table holds more than one active row of each: ' + doubles.map(e).join(', ') + '. Keep one active row of each, then open this page again.' : '')
      + ' While the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that.'
  )($json.doubles ?? [], ESCAPE_HTML)
}}
