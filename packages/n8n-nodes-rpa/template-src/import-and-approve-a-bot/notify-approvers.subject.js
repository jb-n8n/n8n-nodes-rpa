// Template: import-and-approve-a-bot.json
// Node: Notify approvers
// Parameter: subject
//
// The mail's subject: the version and the bot's name, as Sign steps recorded them.

=RPA: version {{ $('Sign steps').item.json.version }} of {{ (PLAIN_LINE)($('Sign steps').item.json.name) }} was signed
