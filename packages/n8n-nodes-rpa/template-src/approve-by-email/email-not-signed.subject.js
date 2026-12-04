// Template: approve-by-email.json
// Node: Email not signed
// Parameter: subject
//
// The subject of the email that says approved steps could not be signed: the version, the short hash the approval
// request's subject named, and the bot's name, as plain text, so every subject of one approval names the same thing.

=Not signed: steps version {{ $('Repaired steps received').item.json.version }}{{ ((h) => (/^[0-9a-f]{8}/.test(h) ? ' (' + h.slice(0, 8) + ')' : ''))(String($('Repaired steps received').item.json.hash ?? '')) }} for {{ (PLAIN_LINE)($('Settings').item.json.name) }}
