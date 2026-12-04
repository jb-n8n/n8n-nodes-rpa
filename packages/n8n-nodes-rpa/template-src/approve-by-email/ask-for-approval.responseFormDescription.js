// Template: approve-by-email.json
// Node: Ask for approval
// Parameter: options.responseFormDescription
//
// The text above the browser approval form: the version and name (HTML-escaped, ESCAPE_HTML is in snippets.js), for a
// repair compared with the approved version it repairs when its signature fits (COMPARED_WITH_BASE: what changed, and
// each changed, added or removed step as it was there and as it is now, a line each), and what each answer does. n8n
// makes a line break of a backslash before n in this text: each line of the comparison goes through FORM_LINE, so no
// text from the steps or the name starts a line of its own.

=Steps version {{ (ESCAPE_HTML)($('Repaired steps received').item.json.version) }} for {{ (ESCAPE_HTML)($('Repaired steps received').item.json.name) }}, as listed in the email.{{
  (
    (c) => (
      c === ''
        ? ''
        : '\nWhat changed: ' + c.map((l) => (FORM_LINE)(l)).join('\n') + '\n'
    )
  )((COMPARED_WITH_BASE)($('Repaired steps received').item.json))
}} Approve and sign: these exact steps are signed with the AI choices below. Reject: nothing is signed.
