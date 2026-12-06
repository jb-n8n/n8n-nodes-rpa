// Template: approve-by-email.json
// Node: Approvals to re-sign
// Parameter: jsonOutput
//
// The active rows the re-sign page lists (rows): a key-pair row that Check approvals found made on another n8n instance
// that would fit here but for that (otherInstance). Check Only gives one answer per row, in the order of Active
// approvals. A bot with more than one active row has none of them listed: its name is in doubles, for the page to say.

={{
  (
    (all, checks) => (
      (listed) => ({
        rows: listed.filter((r) => all.filter((x) => x.name === r.name).length === 1),
        doubles: [...new Set(listed.filter((r) => all.filter((x) => x.name === r.name).length > 1).map((r) => String(r.name)))]
      })
    )(
      all.filter((r, k) => String(r.signature ?? '').startsWith('pw3.') && checks[k]?.json.approvedVersion?.otherInstance === true)
    )
  )($('Active approvals').all().map((r) => r.json), $('Check approvals').all())
}}
