// Template: approve-by-email.json
// Node: Confirm re-signing
// Parameter: jsonOutput
//
// The re-sign page: the approvals made on another n8n instance with the same key pair as this workflow's RPA Step
// Signing (name, version, approver, and when, if the row says), the RPA Site Login each is bound to and the one
// re-signing binds it to (marked when they differ), and what re-signing binds them to. Then the bots left out because
// the steps table holds more than one active row of them, and one question.

={{
  JSON.stringify(
    (
      (found, e) => (
        (moved, li) => [
          {
            fieldType: 'html',
            html: (moved.length
              ? '<p>' + moved.length + (moved.length === 1 ? ' approval was' : ' approvals were')
                + ' made on another n8n with the same key pair as the RPA Step Signing of this workflow (a restore to a new database, or rows brought over from an n8n with that key pair), so they do not run here as they are:</p><ul>' + moved.map(li).join('')
                + '</ul><p>Re-signing binds each to this n8n and to the RPA Site Login of this workflow: the same steps, version, approver and AI choices, and no later expiry. One marked Another RPA Site Login was approved for a different Site Login, and once re-signed runs with the Site Login of this workflow instead. A row whose steps this Site Login does not allow is not re-signed, and the last page says why. If you do not recognise one, choose Change nothing, and add it to Revoked Versions in RPA Step Verification or delete its row.</p>'
              : '')
              + (found.doubles.length ? '<p>Not listed, as the steps table holds more than one active row of each: ' + found.doubles.map(e).join(', ') + '. Keep one active row of each, then open this page again.</p>' : '')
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
        found.rows,
        (
          (login) => (r, k) => (
            (s) => '<li>' + e(r.name) + ', version ' + e(r.version) + ', approved by ' + e(r.approvedBy) + (String(r.approvedAt ?? '').trim() ? ' at ' + e(r.approvedAt) : '')
              + (!s ? ''
                : s.same ? ', bound to ' + login(s.here, found.siteLogin) + ', which it keeps'
                : '. <strong>Another RPA Site Login:</strong> approved for ' + login(s.approval, null) + ', re-signing binds it to ' + login(s.here, found.siteLogin))
              + '</li>'
          )((found.siteLogins ?? [])[k])
        )(
          (id, name) => (id ? 'the RPA Site Login ' + (name ? e(name) + ' (id ' + e(id) + ')' : 'with id ' + e(id)) : 'no RPA Site Login')
        )
      )
    )($('Approvals to re-sign').first().json, ESCAPE_HTML)
  // "$" goes out as $: n8n puts this text in with String.replace, where "$&" or "$$" would change it.
  ).split('$').join('\\u0024')
}}
