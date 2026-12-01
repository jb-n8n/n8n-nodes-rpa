// Template: 3-approve-steps.json
// Node: Notify approvers
// Parameter: text
//
// The mail every signed version sends to the approvers: the bot's name, the version, who signed as recorded, and
// how (by email). Never the steps, the signature, the hash or a link: it is there so that an approval nobody expected
// is seen at once.

=Version {{ $('Sign steps').item.json.version }} of {{ (PLAIN_LINE)($('Sign steps').item.json.name) }} was signed by {{ (PLAIN_LINE)($('Sign steps').item.json.approvedBy) }}, approved by email.
RPA mails the approvers for every version signed here. If nobody you know approved this one, find out who did before the bot runs again: in n8n, look at the executions of RPA: 3 Approve steps.
