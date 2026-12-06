// Template: approve-by-email.json
// Node: Re-signed
// Parameter: completionMessage
//
// What Re-sign did: the rows re-signed (reboundFrom: made on another n8n) and who confirmed (resignedBy, not stored in
// the row), and each refusal with its reason.

={{
  (
    (out, e) => ((done, refused) =>
      (done.length ? 'Re-signed ' + done.length + ': ' + done.map((r) => e(r.name) + ' version ' + e(r.version) + ' (made on another n8n, now bound to this one)').join(', ') + '. Confirmed by ' + e([...new Set(done.map((r) => r.resignedBy))].join(', ')) + '.' : 'Nothing was re-signed.')
      + (refused.length ? '\nNot re-signed, each keeps its approval as it was: ' + refused.map((r) => e(r.message)).join('; ') : '')
    )(
      out.filter((j) => j.reboundFrom !== undefined),
      out.filter((j) => j.error !== undefined)
    )
  )($('Re-sign').all().map((i) => i.json), ESCAPE_HTML)
}}
