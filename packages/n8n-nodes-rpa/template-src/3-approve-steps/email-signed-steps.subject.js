// Template: 3-approve-steps.json
// Node: Email signed steps
// Parameter: subject
//
// The subject of the email that confirms what was signed: the version and the bot's name, as plain text.

=Signed: steps version {{ $('Sign steps').item.json.version }} for {{ (PLAIN_LINE)($('Sign steps').item.json.name) }} are active
