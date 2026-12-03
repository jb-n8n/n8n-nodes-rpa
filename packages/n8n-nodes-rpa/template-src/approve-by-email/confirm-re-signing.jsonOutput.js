// Template: approve-by-email.json
// Node: Confirm re-signing
// Parameter: jsonOutput
//
// The re-sign page, in two groups: the 0.2 approvals that verify (name, version, approver, and when, if the row says),
// whose trust re-signing carries over, and what the Legacy HMAC Key still allows; the approvals made on another n8n
// instance with the same key pair as this workflow's RPA Step Signing, and what re-signing binds them to. Then the
// bots left out because the steps table holds more than one active row of them, and one question.

={{
  JSON.stringify(
    (
      (found, e) => (
        (hmac, moved, li) => [
          {
            fieldType: 'html',
            html: (hmac.length
              ? '<p>' + hmac.length + (hmac.length === 1 ? ' approval' : ' approvals')
                + ' made with an HMAC key (0.2) verify with the RPA Step Verification and RPA Site Login of this workflow:</p><ul>' + hmac.map(li).join('')
                + '</ul><p><strong>Re-signing carries the trust of the 0.2 key over: whoever held that HMAC key could have made any approval listed here, with any approver\'s name.</strong> Read the list. If you do not recognise one, choose Change nothing, add it to Revoked Versions in RPA Step Verification (it stops running and is no longer listed here), have its steps approved again, and open this page again.</p>'
                + '<p>Re-signing gives each a key-pair approval of the same steps, version and approver, with AI Repair allowed and Pictures not: a 0.2 approval allowed no pictures, and only a fresh approval grants them. The steps are not changed. Rows signed for another RPA Site Login, or with another key, are not listed.</p>'
              : '')
              + (moved.length
                ? '<p>' + moved.length + (moved.length === 1 ? ' approval was' : ' approvals were')
                  + ' made on another n8n with the same key pair as the RPA Step Signing of this workflow (a restore to a new database, or rows brought over from an n8n with that key pair), so they do not run here as they are:</p><ul>' + moved.map(li).join('')
                  + '</ul><p>Re-signing binds each to this n8n and to the RPA Site Login of this workflow: the same steps, version, approver and AI choices, and no later expiry. A row whose steps this Site Login does not allow is not re-signed, and the last page says why. If you do not recognise one, choose Change nothing, and add it to Revoked Versions in RPA Step Verification or delete its row.</p>'
                : '')
              + (found.doubles.length ? '<p>Not listed, as the steps table holds more than one active row of each: ' + found.doubles.map(e).join(', ') + '. Keep one active row of each, then open this page again.</p>' : '')
              + (hmac.length ? '<p><strong>While the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that.</strong> Until then, an earlier acceptHmacUntil in the instance policy, or Revoked Versions, limits it.</p>' : '')
          },
          {
            fieldLabel: 'Re-sign',
            fieldName: 'resign',
            fieldType: 'dropdown',
            fieldOptions: { values: [{ option: 'Re-sign these approvals' }, { option: 'Change nothing' }] },
            requiredField: true
          }
        ]
      )(
        found.rows.filter((r) => !String(r.signature ?? '').startsWith('pw3.')),
        found.rows.filter((r) => String(r.signature ?? '').startsWith('pw3.')),
        (r) => '<li>' + e(r.name) + ', version ' + e(r.version) + ', approved by ' + e(r.approvedBy) + (String(r.approvedAt ?? '').trim() ? ' at ' + e(r.approvedAt) : '') + '</li>'
      )
    )($('Approvals to re-sign').first().json, ESCAPE_HTML)
  // "$" goes out as $: n8n puts this text in with String.replace, where "$&" or "$$" would change it.
  ).split('$').join('\\u0024')
}}
