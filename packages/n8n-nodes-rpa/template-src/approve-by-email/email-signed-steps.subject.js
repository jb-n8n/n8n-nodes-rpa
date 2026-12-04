// Template: approve-by-email.json
// Node: Email signed steps
// Parameter: subject
//
// The subject of the email that confirms what was signed: the version, the short hash the approval request's subject
// named (the steps the approver reviewed; the body says when ticking writes changed the hash of the steps signed), and
// the bot's name, as plain text, so every subject of one approval names the same thing.

=Signed: steps version {{ $('Sign steps').item.json.version }}{{ ((h) => (/^[0-9a-f]{8}/.test(h) ? ' (' + h.slice(0, 8) + ')' : ''))(String($('Repaired steps received').item.json.hash ?? '')) }} for {{ (PLAIN_LINE)($('Sign steps').item.json.name) }} are active
