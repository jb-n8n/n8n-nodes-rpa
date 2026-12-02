// Template: coding-agent-access.json
// Node: Request
// Parameter: jsonOutput
//
// What the agent sent, from the body of the trigger's data (the n8n MCP's execute_workflow pins it there): the action,
// the bot's name, its step document and a start address. Anything else in the body is left out.

={{
  (
    (b) => ({
      action: typeof b.action === 'string' ? b.action.trim() : '',
      name: typeof b.name === 'string' ? b.name.trim() : '',
      document: b.document,
      startUrl: typeof b.startUrl === 'string' ? b.startUrl.trim() : ''
    })
  )($json.body !== null && typeof $json.body === 'object' && !Array.isArray($json.body) ? $json.body : { })
}}
