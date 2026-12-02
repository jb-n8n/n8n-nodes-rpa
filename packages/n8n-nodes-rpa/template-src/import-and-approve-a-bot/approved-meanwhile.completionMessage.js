// Template: import-and-approve-a-bot.json
// Node: Approved meanwhile
// Parameter: completionMessage
//
// Another version of a reviewed step list was approved, rejected or sent for approval by email while the review page was
// open: the page names those lists with their newest version, a version that only waits for its approver (pending)
// and one approved by email that RPA: Approve by email could not sign (failed) apart from one approved or rejected.
// Nothing was signed or rejected.

={{
  (
    (rows, lists, e) => (
      (taken) => (
        (said) => 'Nothing was signed or rejected. While this page was open, '
          + [
            said(taken.filter((x) => !['pending', 'failed'].includes(x.row.status)), ' was approved or rejected'),
            said(taken.filter((x) => x.row.status === 'pending'), ' was sent for approval by email and waits for its approver'),
            said(taken.filter((x) => x.row.status === 'failed'), ' was approved by email but could not be signed')
          ].filter((x) => x).join('; ')
          + '.\nOpen the form again and start again: it shows the version that runs now.'
      )(
        (some, what) => (
          some.length
            ? 'another version of '
              + some.map((x) => e(x.name) + ' (version ' + e(x.row.version) + ')').join(', ')
              + what
            : ''
        )
      )
    )(
      lists.filter((l) => rows.some((r) => r.name === l.name && Number(r.version) >= Number(l.version))).map(
        (l) => ({
          name: l.name,
          row: rows.filter((r) => r.name === l.name).sort((a, b) => Number(b.version) - Number(a.version))[0]
        })
      )
    )
  )(
    $('Versions now').all().map((i) => i.json).filter((r) => typeof r.name === 'string'),
    $('Import steps').all(1).map((i) => i.json),
    ESCAPE_HTML
  )
}}
