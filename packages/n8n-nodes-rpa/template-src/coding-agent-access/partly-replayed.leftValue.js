// Template: coding-agent-access.json
// Node: Partly replayed?
// Parameter: conditions.conditions[0].leftValue
//
// Steps that need a request allowed: the import's test run stopped in them at a request they send, or blocked one or
// more requests they send. RPA: Approve by email refuses them by email: only the import form lets the approver allow
// one.

={{
  $json.evidence?.stoppedAt !== undefined
    || [].concat($json.evidence?.blocked ?? []).length > 0
    || Number($json.evidence?.blockedMore ?? 0) > 0
}}
