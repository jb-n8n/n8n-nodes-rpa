import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class RpaSecretVariablesApi implements ICredentialType {
  name = 'rpaSecretVariablesApi';

  displayName = 'RPA Secret Variables';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/security.md#secret-variables';

  properties: INodeProperties[] = [
    {
      displayName:
        'Passwords and other secrets the steps use as {{var.name}}. Run Steps adds them to the run variables and masks every value in its outputs, errors, traces and screenshots and in what the chat model sees. Only signed steps type one: a browser fill with secret: true, or a desktop fill of exactly {{var.name}}; any other use of a value is refused. Each value must be at least 4 characters. Give a name here or in Options → Variables, not in both.',
      name: 'about',
      type: 'notice',
      default: '',
    },
    {
      displayName: 'Variables',
      name: 'variables',
      type: 'fixedCollection',
      typeOptions: { multipleValues: true },
      default: {},
      placeholder: 'Add Secret Variable',
      options: [
        {
          name: 'values',
          displayName: 'Variable',
          values: [
            {
              displayName: 'Name',
              name: 'name',
              type: 'string',
              default: '',
              placeholder: 'password',
              description: 'The name the steps use, as in {{var.password}}: letters, digits and _',
            },
            {
              displayName: 'Value',
              name: 'value',
              type: 'string',
              typeOptions: { password: true },
              default: '',
              description: 'The secret itself, at least 4 characters',
            },
          ],
        },
      ],
    },
    {
      displayName: 'May Be Typed Into',
      name: 'mayBeTypedInto',
      type: 'string',
      typeOptions: { rows: 3 },
      default: '',
      noDataExpression: true,
      placeholder: 'ErpDemo.exe\nerp.example.com',
      description:
        "Where these values may be typed, one per line: an app's program file name for desktop steps (ErpDemo.exe), or a site's exact host for browser steps (erp.example.com). A desktop run of an app not listed is refused before the app starts, and a browser step is refused before it types a value on a site not listed. Empty means the values may be typed into any app or site the signed steps use.",
    },
    {
      displayName: 'Require Instance Policy',
      name: 'requireInstancePolicy',
      // Decides where the secrets may be used: set by the credential's owner, never read from an item.
      noDataExpression: true,
      type: 'boolean',
      // Off by default: n8n stores no value left at its default and fills the default in on every run, so a credential
      // saved before this field existed reads exactly as one left off, and runs as before.
      default: false,
      description:
        "Whether the RPA node may use these values only on an n8n process that runs under a valid instance policy (RPA_POLICY_FILE or RPA_POLICY). On, a run on a process without one stops with policy_invalid before any of them is used. Off (the default, and every credential saved before this field): used as before.",
    },
  ];
}
