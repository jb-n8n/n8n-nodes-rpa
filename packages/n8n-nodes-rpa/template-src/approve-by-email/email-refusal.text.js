// Template: approve-by-email.json
// Node: Email refusal
// Parameter: text
//
// The same sentence as Not a higher version (REFUSAL_REASON), to the approver, so a refusal is not only in n8n's
// executions. The name as plain text, never a link.

=Not sent for approval: {{
  (REFUSAL_REASON)($('Repaired steps received').item.json, (PLAIN_LINE)($('Settings').item.json.name))
}}. Nothing was signed.
