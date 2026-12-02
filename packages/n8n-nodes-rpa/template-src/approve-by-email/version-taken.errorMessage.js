// Template: approve-by-email.json
// Node: Version taken
// Parameter: errorMessage
//
// The answer of Version taken?: these same steps are already the active row of this version (nothing changes), these
// same steps already wait for their approver (one approval at a time), or other steps hold this name and version.

={{
  $('Rows of this version').all().some(
    (r) => r.json.hash === $('Repaired steps received').item.json.hash && r.json.status === 'active'
  )
    ? 'Not sent for approval: these steps of ' + $('Settings').item.json.name + ' are already approved as version '
      + $('Repaired steps received').item.json.version + ', and they are the ones in use. Nothing changed.'
    : $('Rows of this version').all().some(
      (r) => r.json.hash === $('Repaired steps received').item.json.hash && (WAITING_ROW)(r.json)
    )
      ? 'Not sent for approval: these steps of ' + $('Settings').item.json.name + ' already wait for the approver as version '
        + $('Repaired steps received').item.json.version + '. Wait for that answer. Nothing was signed.'
      : 'Not sent for approval: version ' + $('Repaired steps received').item.json.version + ' of '
        + $('Settings').item.json.name
        + ' already has other steps in playwright_steps. Send the steps as the next version (one more than the highest version of the name). Nothing was signed.'
}}
