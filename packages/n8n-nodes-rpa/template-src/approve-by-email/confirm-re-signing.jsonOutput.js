// Template: approve-by-email.json
// Node: Confirm re-signing
// Parameter: jsonOutput
//
// The re-sign page: the approvals that verify (name, version, approver, and when, if the row says), whose trust
// re-signing carries over, what re-signing changes and what the Legacy HMAC Key still allows, then one question.

={{
  JSON.stringify(
    (
      (rows, e) => [
        {
          fieldType: 'html',
          html: '<p>' + rows.length + (rows.length === 1 ? ' approval' : ' approvals')
            + ' made with an HMAC key (0.2) verify with the RPA Step Verification and RPA Site Login of this workflow:</p><ul>'
            + rows.map((r) => '<li>' + e(r.name) + ', version ' + e(r.version) + ', approved by ' + e(r.approvedBy) + (String(r.approvedAt ?? '').trim() ? ' at ' + e(r.approvedAt) : '') + '</li>').join('')
            + '</ul><p><strong>Re-signing carries the trust of the 0.2 key over: whoever held that HMAC key could have made any approval listed here, with any approver\'s name.</strong> Read the list. If you do not recognise one, choose Change nothing, add it to Revoked Versions in RPA Step Verification (it stops running and is no longer listed here), have its steps approved again, and open this page again.</p>'
            + '<p>Re-signing gives each a key-pair approval of the same steps, version and approver, with AI Repair allowed and Pictures not: a 0.2 approval allowed no pictures, and only a fresh approval grants them. The steps are not changed. You are recorded as who re-signed, in the row\'s resignedBy column. Rows signed for another RPA Site Login, or with another key, are not listed.</p>'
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
