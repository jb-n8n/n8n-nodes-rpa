// Template: 7-agent-entry.json
// Node: List result
// Parameter: jsonOutput
//
// Every bot of playwright_steps by name: its active version (else its highest), and its state as status gives it.

={{
  (
    (rows) => ({
      envelope: {
        ok: true,
        command: 'list',
        data: [...new Set(rows.map((x) => x.name))].sort().map(
          (name) => (
            (mine) => (
              (active, waiting) => ({
                name,
                version: active.length ? Math.max(...active) : Math.max(0, ...mine.map((x) => Number(x.version)).filter((v) => Number.isInteger(v))),
                state: waiting.length ? 'waiting' : active.length ? 'active' : 'none'
              })
            )(
              mine.filter((x) => x.status === 'active').map((x) => Number(x.version)),
              mine.filter(WAITING_ROW).map((x) => Number(x.version))
            )
          )(rows.filter((x) => x.name === name))
        )
      }
    })
  )($('Every row').all().map((i) => i.json).filter((x) => typeof x.name === 'string' && x.name !== ''))
}}
