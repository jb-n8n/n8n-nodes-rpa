// Template: approve-by-email.json
// Node: Answer
// Parameter: jsonOutput
//
// Either approval form's answer, in one shape: data.approved; data.writeSteps, the numbers of the ticked steps and of
// the typed ones (desktop steps; '' for browser steps); data.aiRepair and data.pictures, whether each AI choice is
// ticked (its one option, AI_REPAIR_OPTION or PICTURES_OPTION in snippets.js). No answer: an empty object.

={{
  $json.data === undefined
    ? {}
    : {
      data: {
        approved: $json.data['Decision'] === 'Approve and sign',
        writeSteps: [].concat($json.data['Steps that save, send or submit'] ?? []).map(
          (l) => (/^Step (\d+):/.exec(String(l)) ?? [])[1]
        ).filter((n) => n).concat(
          String($json.data['Any other step that saves, sends or submits (its number)'] ?? '')
        ).join(' ').trim(),
        aiRepair: [].concat($json.data['AI Repair'] ?? []).includes(AI_REPAIR_OPTION),
        pictures: [].concat($json.data['Pictures'] ?? []).includes(PICTURES_OPTION)
      }
    }
}}
