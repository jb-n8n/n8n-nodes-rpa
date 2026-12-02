// Template: import-and-approve-a-bot.json
// Node: Notify approvers
// Parameter: text
//
// The mail every signed version sends to the addresses on Sign steps → Approver Allowlist: the bot's name, the
// version, who signed as recorded, and how (on the import form). Never the steps, the signature, the hash or a link:
// it is there so that an approval nobody expected is seen at once.

=Version {{ $('Sign steps').item.json.version }} of {{ (PLAIN_LINE)($('Sign steps').item.json.name) }} was signed by {{ (PLAIN_LINE)($('Sign steps').item.json.approvedBy) }}, approved on the import form.
RPA mails the addresses on the import form's Approver Allowlist for every version signed there. If nobody you know approved this one, find out who did before the bot runs again: in n8n, look at the executions of the import form.
