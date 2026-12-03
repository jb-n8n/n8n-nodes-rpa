// Template: approve-by-email.json
// Node: Ask for approval
// Parameter: options.responseFormDescription
//
// The text above the browser approval form: the version and name (HTML-escaped, ESCAPE_HTML is in snippets.js), and
// what each answer does.

=Steps version {{ (ESCAPE_HTML)($('Repaired steps received').item.json.version) }} for {{ (ESCAPE_HTML)($('Repaired steps received').item.json.name) }}, as listed in the email. Approve and sign: these exact steps are signed with the AI choices below. Reject: nothing is signed.
