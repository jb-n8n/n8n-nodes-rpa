// Template: approve-by-email.json
// Node: Still higher than the version in use?
// Parameter: conditions.conditions[0].leftValue
//
// After the approver answered, read again: an approved repair (it has a base version) is signed only while no active row
// of its name has its version or a higher one. Otherwise a higher version was approved meanwhile (on the import form,
// for example), and this one would never run. A rejection goes on to Sign steps, which records it, and an import (no
// base version) replaces what runs, as before.

={{
  $('Timed out?').item.json.data.approved !== true
    || typeof $('Repaired steps received').item.json.baseVersion !== 'number'
    || !$('Versions in use now').all().some(
      (r) => Number(r.json.version) >= Number($('Repaired steps received').item.json.version)
    )
}}
