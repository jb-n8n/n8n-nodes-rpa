// Template: approve-by-email.json
// Node: Ask for approval
// Parameter: jsonOutput
//
// The browser approval form's fields, as JSON: Decision, then the AI choices signed with the approval, AI Repair ticked
// and Pictures not, as the node's defaults (AI_REPAIR_OPTION and PICTURES_OPTION are in snippets.js).

={{
  JSON.stringify(
    [
      {
        fieldLabel: 'Decision',
        fieldType: 'dropdown',
        fieldOptions: { values: [{ option: 'Approve and sign' }, { option: 'Reject' }] },
        requiredField: true
      },
      {
        fieldLabel: 'AI Repair',
        fieldType: 'checkbox',
        fieldOptions: { values: [{ option: AI_REPAIR_OPTION }] },
        defaultValue: AI_REPAIR_OPTION
      },
      {
        fieldLabel: 'Pictures',
        fieldType: 'checkbox',
        fieldOptions: { values: [{ option: PICTURES_OPTION }] }
      }
    ]
  )
}}
