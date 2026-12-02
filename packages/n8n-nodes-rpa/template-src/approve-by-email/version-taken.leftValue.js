// Template: approve-by-email.json
// Node: Version taken?
// Parameter: conditions.conditions[0].leftValue
//
// Whether this name and version is not to be sent: other steps (another hash) already hold it, as an active or
// superseded row, or one that still waits for its approver (WAITING_ROW, as RPA: Coding agent access and the data feed
// read it); or these same steps are already its active row, which Mark pending would otherwise move back to pending, or
// already wait for their approver, so a second approval could settle the row the first one made active. A rejected,
// expired or failed row, or a pending one past its expiresAt, does not count: that version may be proposed again.

={{
  $('Rows of this version').all().some(
    (r) => typeof r.json.hash === 'string'
      && r.json.hash !== ''
      && (
        r.json.hash === $('Repaired steps received').item.json.hash
          ? r.json.status === 'active' || (WAITING_ROW)(r.json)
          : ['active', 'superseded'].includes(r.json.status) || (WAITING_ROW)(r.json)
      )
  )
}}
