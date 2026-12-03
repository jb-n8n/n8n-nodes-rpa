// Template: approve-by-email.json
// Node: Not saved
// Parameter: completionMessage
//
// Save re-signed failed (its error output), for whatever reason n8n gives: those rows keep their approval as it was.

={{
  (
    (failed, e) =>
      'Not saved: ' + failed.length + (failed.length === 1 ? ' row keeps its' : ' rows keep their') + ' approval as it was. n8n said: '
      + e([...new Set(failed.map((j) => String(j.error?.message ?? j.error ?? j.message ?? 'no reason given')))].join('; ')) + '.'
      + '\nOpen this form again once that is fixed: only the rows still listed are re-signed.'
  )($input.all().map((i) => i.json), ESCAPE_HTML)
}}
