// Template: coding-agent-access.json
// Node: Active row
// Parameter: jsonOutput
//
// The newest active row of the bot's name ({ } when none), with the fields Check the active version reads.

={{
  (
    (rows) => (
      (active) => (
        active
          ? { name: active.name, version: active.version, steps: active.steps, signature: active.signature, approvedBy: active.approvedBy }
          : { }
      )
    )(rows.filter((x) => x.status === 'active').sort((a, b) => Number(b.version) - Number(a.version))[0])
  )($('Approved rows').all().map((i) => i.json).filter((x) => x.name === $('Request').first().json.name))
}}
