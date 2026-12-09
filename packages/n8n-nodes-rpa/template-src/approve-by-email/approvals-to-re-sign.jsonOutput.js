// Template: approve-by-email.json
// Node: Approvals to re-sign
// Parameter: jsonOutput
//
// The active rows the re-sign page lists (rows): a key-pair row that Check approvals found made on another n8n instance
// that would fit here but for that (otherInstance). Check Only gives one answer per row, in the order of Active
// approvals. A bot with more than one active row has none of them listed: its name is in doubles, for the page to say.
// siteLogins holds, for each listed row in the same order, the RPA Site Login its approval is bound to and the one of
// this workflow (Check Only's siteLogins, null for desktop steps), and siteLogin the name of this workflow's.

={{
  (
    (all, checks) => (
      (listed) => (
        (single) => ({
          rows: single.map((x) => x.row),
          doubles: [...new Set(listed.filter((x) => all.filter((y) => y.name === x.row.name).length > 1).map((x) => String(x.row.name)))],
          siteLogins: single.map((x) => x.check?.approvedVersion?.siteLogins ?? null),
          siteLogin: checks[0]?.json.siteLogin ?? null
        })
      )(
        listed.filter((x) => all.filter((y) => y.name === x.row.name).length === 1)
      )
    )(
      all.map((row, k) => ({ row, check: checks[k]?.json })).filter((x) => String(x.row.signature ?? '').startsWith('pw3.') && x.check?.approvedVersion?.otherInstance === true)
    )
  )($('Active approvals').all().map((r) => r.json), $('Check approvals').all())
}}
