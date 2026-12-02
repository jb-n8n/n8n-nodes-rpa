// Template: coding-agent-access.json
// Node: Status result
// Parameter: jsonOutput
//
// The bot's state: waiting (an approval is open), active (a version is approved) or none; the active version, whether
// its signature fits (Check Only, with this workflow's signing key and Site Login), and the version that waits.

={{
  (
    (a, rows, check) => (
      (waiting) => ({
        envelope: ENVELOPE_OK('status', {
          state: waiting.length ? 'waiting' : a.version !== undefined ? 'active' : 'none',
          ...(a.version !== undefined ? { version: Number(a.version) } : { }),
          signatureFits: check.approvedVersion?.signatureFits === true,
          ...(waiting.length ? { waitingVersion: Math.max(...waiting) } : { })
        })
      })
    )(WAITING_VERSIONS(rows))
  )(
    $('Active row').first().json,
    $('Approved rows').all().map((i) => i.json).filter((x) => x.name === $('Request').first().json.name),
    $json
  )
}}
