// Template: approved-steps.json
// Node: Answer
// Parameter: jsonOutput
//
// What the caller asked for (want), of the rows this project's playwright_steps holds, with the least each caller
// needs: the signed steps only where something runs or checks them.
//   active   the newest active row of the name: name, version, steps, signature, approvedBy (what Run Steps takes;
//            the signature binds the approver, so the check cannot run without approvedBy)
//   pending  the rows of the name that wait for a decision or failed to sign: name, version, status, expiresAt, hash
//   versions every row of the name: name, version, status, expiresAt (the next version, an open approval)
//   status   the same, and on the newest active row also its steps, signature and approvedBy (the entry checks it)
//   list     every row of every name: name, version, status, expiresAt
// Anything else, or no table yet: no rows.

={{
  (
    (want, name, rows) => (
      (lean, newest) => ({
        rows: want === 'active' ? newest(rows.filter((r) => r.name === name && r.status === 'active')).map(
          (r) => ({ name: r.name, version: r.version, steps: r.steps, signature: r.signature, approvedBy: r.approvedBy })
        )
          : want === 'pending' ? rows.filter((r) => r.name === name && !['active', 'superseded', 'rejected', 'expired'].includes(r.status)).map(
            (r) => ({ ...lean(r), hash: r.hash })
          )
          : want === 'versions' ? rows.filter((r) => r.name === name).map(lean)
          : want === 'status' ? (
            (active) => rows.filter((r) => r.name === name).map(
              (r) => (r === active ? { ...lean(r), steps: r.steps, signature: r.signature, approvedBy: r.approvedBy } : lean(r))
            )
          )(newest(rows.filter((r) => r.name === name && r.status === 'active'))[0])
          : want === 'list' ? rows.filter((r) => typeof r.name === 'string' && r.name !== '').map(lean)
          : []
      })
    )(
      (r) => ({ name: r.name, version: r.version, status: r.status, expiresAt: r.expiresAt }),
      (list) => list.slice().sort((a, b) => Number(b.version) - Number(a.version)).slice(0, 1)
    )
  )(
    String($('Called').first().json.want ?? ''),
    String($('Called').first().json.name ?? ''),
    $('Rows of the name').isExecuted ? $('Rows of the name').all().map((i) => i.json)
      : $('Every row').isExecuted ? $('Every row').all().map((i) => i.json) : []
  )
}}
