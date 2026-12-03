// Template: approve-by-email.json
// Node: Confirm re-signing
// Parameter: jsonOutput
//
// The re-sign page: the approvals that verify (name, version, approver), what re-signing changes and what the Legacy
// HMAC Key still allows, then one question.

={{
  JSON.stringify(
    (
      (rows, e) => [
        {
          fieldType: 'html',
          html: '<p>' + rows.length + (rows.length === 1 ? ' approval' : ' approvals')
            + ' made with an HMAC key (0.2) verify with the RPA Step Verification and RPA Site Login of this workflow:</p><ul>'
            + rows.map((r) => '<li>' + e(r.name) + ', version ' + e(r.version) + ', approved by ' + e(r.approvedBy) + '</li>').join('')
            + '</ul><p>Re-signing gives each a key-pair approval of the same steps, version and approver. The steps are not changed. Rows signed for another RPA Site Login, or with another key, are not listed.</p>'
            + '<p><strong>While the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that.</strong> Until then, an earlier acceptHmacUntil in the instance policy, or Revoked Versions, limits it.</p>'
        },
        {
          fieldLabel: 'Re-sign',
          fieldName: 'resign',
          fieldType: 'dropdown',
          fieldOptions: { values: [{ option: 'Re-sign these approvals' }, { option: 'Change nothing' }] },
          requiredField: true
        }
      ]
    )($('0.2 approvals that verify').first().json.rows, ESCAPE_HTML)
  // "$" goes out as $: n8n puts this text in with String.replace, where "$&" or "$$" would change it.
  ).split('$').join('\\u0024')
}}
