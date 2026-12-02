// Template: approve-by-email.json
// Node: Email not signed
// Parameter: text
//
// To the approver, when an approval was not signed: why (Sign steps' refusal, as it words it, or a higher version
// approved meanwhile), what to change when the approver is not on Sign steps' Approver Allowlist, and what the failed
// row means for the data feed. Names and addresses as plain text, never a link.

=Steps version {{ $('Repaired steps received').item.json.version }} for {{ (PLAIN_LINE)($('Settings').item.json.name) }} were approved by email but could not be signed: {{
  (
    (refused, inUse) => (
      refused !== null
        ? (PLAIN_LINE)(String(refused.message ?? refused.error ?? '')).replace(/[.​]+$/, '')
          + '.'
          + (
            /not on the Approver Allowlist/.test(String(refused.message ?? refused.error ?? ''))
              ? ' In RPA: Approve by email, Settings → approver is '
                + (PLAIN_LINE)($('Settings').item.json.approver)
                + ': type that same address in Sign steps → Approver Allowlist, and publish the workflow.'
              : ''
          )
        : 'version '
          + inUse
          + ' of '
          + (PLAIN_LINE)($('Settings').item.json.name)
          + ' was approved meanwhile and is the one in use, so version '
          + $('Repaired steps received').item.json.version
          + ' would never run.'
    )
  )(
    $('Sign steps').isExecuted ? ($('Sign steps').all(1)[0] ?? { json: null }).json : null,
    Math.max(0, ...$('Versions in use now').all().map((r) => Number(r.json.version)).filter((v) => Number.isInteger(v)))
  )
}}
Nothing was signed, and the version in use keeps running. The row of version {{ $('Repaired steps received').item.json.version }} in playwright_steps is now failed: while it is newer than the version in use, RPA example: Scheduled bot with self-repair does not repair {{ (PLAIN_LINE)($('Settings').item.json.name) }} again. When the cause is fixed, delete that row, or send the steps again.
