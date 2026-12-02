// Template: coding-agent-access.json
// Node: List result
// Parameter: jsonOutput
//
// Every bot of playwright_steps by name: its active version (else its highest), and its state as status gives it.

={{
  (
    (rows) => ({
      envelope: ENVELOPE_OK('list', [...new Set(rows.map((x) => x.name))].sort().map(
        (name) => (
          (mine) => (
            (active, waiting) => ({
              name,
              version: active.length ? Math.max(...active) : HIGHEST_VERSION(mine),
              state: waiting.length ? 'waiting' : active.length ? 'active' : 'none'
            })
          )(
            mine.filter((x) => x.status === 'active').map((x) => Number(x.version)),
            WAITING_VERSIONS(mine)
          )
        )(rows.filter((x) => x.name === name))
      ))
    })
  )($('Every row').all().map((i) => i.json).filter((x) => typeof x.name === 'string' && x.name !== ''))
}}
