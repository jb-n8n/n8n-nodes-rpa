// Template: approve-by-email.json
// Node: Re-signed
// Parameter: completionMessage
//
// What Re-sign did: the rows re-signed (migratedFrom pw-steps/2) and who confirmed (resignedBy, not stored in the row),
// each refusal with its reason, and what to do next.

={{
  (
    (out, e) => ((done, refused) =>
      (done.length ? 'Re-signed ' + done.length + ': ' + done.map((r) => e(r.name) + ' version ' + e(r.version)).join(', ') + '. Confirmed by ' + e([...new Set(done.map((r) => r.resignedBy))].join(', ')) + '.' : 'Nothing was re-signed.')
      + (refused.length ? '\nNot re-signed, still a 0.2 approval: ' + refused.map((r) => e(r.message)).join('; ') : '')
      + '\nWhile the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that: remove it once every 0.2 approval is re-signed.'
    )(out.filter((j) => j.migratedFrom === 'pw-steps/2'), out.filter((j) => j.error !== undefined))
  )($('Re-sign').all().map((i) => i.json), ESCAPE_HTML)
}}
