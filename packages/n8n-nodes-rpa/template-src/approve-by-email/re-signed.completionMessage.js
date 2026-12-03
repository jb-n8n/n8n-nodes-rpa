// Template: approve-by-email.json
// Node: Re-signed
// Parameter: completionMessage
//
// What Re-sign did: the rows re-signed (migratedFrom pw-steps/2, or reboundFrom: made on another n8n) and who confirmed
// (resignedBy, not stored in the row), each refusal with its reason, and, while a 0.2 approval was listed, what the
// Legacy HMAC Key still allows.

={{
  (
    (out, e) => ((done, refused, hmac) =>
      (done.length ? 'Re-signed ' + done.length + ': ' + done.map((r) => e(r.name) + ' version ' + e(r.version) + (r.reboundFrom !== undefined ? ' (made on another n8n, now bound to this one)' : '')).join(', ') + '. Confirmed by ' + e([...new Set(done.map((r) => r.resignedBy))].join(', ')) + '.' : 'Nothing was re-signed.')
      + (refused.length ? '\nNot re-signed, each keeps its approval as it was: ' + refused.map((r) => e(r.message)).join('; ') : '')
      + (hmac ? '\nWhile the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that: remove it once every 0.2 approval is re-signed.' : '')
    )(
      out.filter((j) => j.migratedFrom === 'pw-steps/2' || j.reboundFrom !== undefined),
      out.filter((j) => j.error !== undefined),
      $('Approvals to re-sign').first().json.rows.some((r) => !String(r.signature ?? '').startsWith('pw3.'))
    )
  )($('Re-sign').all().map((i) => i.json), ESCAPE_HTML)
}}
