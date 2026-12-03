// Template: approve-by-email.json
// Node: 0.2 approvals that verify
// Parameter: jsonOutput
//
// The active rows the re-sign page lists: an HMAC (0.2) signature, 64 hex characters, that Check 0.2 approvals found
// to verify as a run checks it. Check Only gives one answer per row, in the order of Active approvals.

={{
  (
    (checks) => ({
      rows: $('Active approvals').all()
        .map((r) => r.json)
        .filter((r, k) => /^[0-9a-f]{64}$/.test(String(r.signature ?? '')) && checks[k]?.json.approvedVersion?.signatureFits === true)
    })
  )($('Check 0.2 approvals').all())
}}
