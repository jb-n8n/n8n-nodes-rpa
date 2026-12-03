// Template: approve-by-email.json
// Node: Approvals to re-sign
// Parameter: jsonOutput
//
// The active rows the re-sign page lists (rows): an HMAC (0.2) signature, 64 hex characters, that Check approvals found
// to verify as a run checks it; and a key-pair row it found made on another n8n instance that would fit here but for
// that (otherInstance). Check Only gives one answer per row, in the order of Active approvals. A bot with more than one
// active row has none of them listed: its name is in doubles, for the page to say.

={{
  (
    (all, checks) => (
      (listed) => ({
        rows: listed.filter((r) => all.filter((x) => x.name === r.name).length === 1),
        doubles: [...new Set(listed.filter((r) => all.filter((x) => x.name === r.name).length > 1).map((r) => String(r.name)))]
      })
    )(
      all.filter((r, k) => (/^[0-9a-f]{64}$/.test(String(r.signature ?? '')) && checks[k]?.json.approvedVersion?.signatureFits === true)
        || (String(r.signature ?? '').startsWith('pw3.') && checks[k]?.json.approvedVersion?.otherInstance === true))
    )
  )($('Active approvals').all().map((r) => r.json), $('Check approvals').all())
}}
