// Template: 3-approve-steps.json
// Node: Version taken?
// Parameter: conditions.conditions[0].leftValue
//
// Whether other steps (another hash) already hold this name and version: an active or superseded row, or one that
// still waits for its approver (WAITING_ROW, as RPA: 7 Agent entry and the data feed read it). A rejected or expired
// row, or a pending one past its expiresAt, does not count: that version may be proposed again.

={{
  $('Rows of this version').all().some(
    (r) => typeof r.json.hash === 'string'
      && r.json.hash !== ''
      && r.json.hash !== $('Repaired steps received').item.json.hash
      && (['active', 'superseded'].includes(r.json.status) || (WAITING_ROW)(r.json))
  )
}}
