// Template: approve-by-email.json
// Node: Not saved
// Parameter: completionMessage
//
// Save re-signed failed (its error output): those rows keep their 0.2 approval. The usual cause is a steps table made
// before re-signing existed, with no resignedBy column: n8n will not write a column the table lacks.

={{
  (
    (failed, e) =>
      'Not saved: ' + failed.length + (failed.length === 1 ? ' row keeps' : ' rows keep') + ' its 0.2 approval. n8n said: '
      + e([...new Set(failed.map((j) => String(j.error?.message ?? j.error ?? j.message ?? 'no reason given')))].join('; ')) + '.'
      + '\nRe-signing records who confirmed it in the resignedBy column of playwright_steps, and a table made before re-signing existed has none. Add it in n8n (Data tables, playwright_steps, add a column: resignedBy, type String), then open this form again.'
  )($input.all().map((i) => i.json), ESCAPE_HTML)
}}
