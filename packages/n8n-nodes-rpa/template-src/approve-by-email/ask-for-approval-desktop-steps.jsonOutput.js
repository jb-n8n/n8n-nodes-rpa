// Template: approve-by-email.json
// Node: Ask for approval (desktop steps)
// Parameter: jsonOutput
//
// The desktop approval form's fields, as JSON: Decision, the candidate writes from the safety flags as tick boxes, then
// the steps the steps given marked as writes that the rule does not flag (writeCandidates marked: a stored row's marks
// when a bot is signed again), and a field for the numbers of other steps that save, send or submit. None is ticked,
// except for a desktop AI repair whose approved version's signature fits (DESKTOP_REPAIR_BASE): a step it did not change
// starts as that version marked it, a tick box as a tick, any other write as its number. Never from the item itself.
// Last, the AI choices: AI Repair ticked and Pictures not, as the node's defaults (AI_REPAIR_OPTION and PICTURES_OPTION
// are in snippets.js).

={{
  (
    (base, c) => JSON.stringify(
    [{
      fieldLabel: 'Decision',
      fieldType: 'dropdown',
      fieldOptions: { values: [{ option: 'Approve and sign' }, { option: 'Reject' }] },
      requiredField: true
    }].concat(
      (
        (c) => c.length
          ? [
            Object.assign(
              {
                fieldLabel: 'Steps that save, send or submit',
                fieldType: 'checkbox',
                fieldOptions: { values: c.map((o) => ({ option: o })) }
              },
              (
                (ticked) => (ticked.length ? { defaultValue: ticked.join(',') } : { })
              )(
                base
                  ? c.filter((o) => base.write[Number((/^Step (\d+):/.exec(o) ?? [])[1]) - 1] === true)
                  : []
              )
            )
          ]
          : []
      )(c),
      [
        Object.assign(
          {
            fieldLabel: 'Any other step that saves, sends or submits (its number)',
            fieldType: 'text',
            placeholder: 'for example 7, 9'
          },
          (
            (more) => (more.length ? { defaultValue: more.join(', ') } : { })
          )(
            base
              ? base.write.map((w, i) => (w ? i + 1 : 0)).filter(
                (k) => k && !c.some((o) => o.startsWith('Step ' + k + ': '))
              )
              : []
          )
        )
      ],
      // The AI choices signed with the approval, as the node's defaults: AI Repair ticked, Pictures not.
      [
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
  // "$" goes out as \u0024: n8n puts this text in with String.replace, where "$&" or "$$" would change it.
  ).split('$').join('\\u0024')
  )(
    (DESKTOP_PROOF)($('Repaired steps received').item.json)
      ? (DESKTOP_REPAIR_BASE)($('Repaired steps received').item.json)
      : null,
    (
      (flagged) => flagged.concat(
        [].concat($('Repaired steps received').item.json.writeCandidates ?? []).filter(
          (w) => w && w.marked === true && Number.isInteger(w.step)
            && !flagged.some((o) => o.startsWith('Step ' + w.step + ': '))
        ).map((w) => [String(w.step), String(w.intent ?? '')])
      ).map(
        (m) => (
          typeof m === 'string'
            ? m
            : 'Step ' + m[0] + ': ' + m[1].split(',').join(';').split('<').join('\u2039').split('>').join('\u203a')
        )
      )
    )(
      ($('Repaired steps received').item.json.safetyFlags ?? []).map(
        (f) => /^candidate write: step (\d+) \((.*)\) may save, post or submit/.exec(String(f))
      ).filter((m) => m).map(
        (m) => 'Step '
          + m[1]
          + ': '
          + m[2].split(',').join(';').split('<').join('\u2039').split('>').join('\u203a')
      )
    )
  )
}}
