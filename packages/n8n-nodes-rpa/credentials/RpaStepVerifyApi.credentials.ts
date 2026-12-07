import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class RpaStepVerifyApi implements ICredentialType {
  name = 'rpaStepVerifyApi';

  displayName = 'RPA Step Verification';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.4.0/docs/reference/security.md#signing-and-approval';

  properties: INodeProperties[] = [
    {
      displayName:
        'Run Steps checks signed steps with the public keys listed here. A public key cannot approve anything: a workflow that has this credential can run approved steps but cannot approve any. Each public key comes from an RPA Step Signing credential.',
      name: 'about',
      type: 'notice',
      default: '',
    },
    {
      displayName: 'Public Keys',
      name: 'keys',
      type: 'fixedCollection',
      typeOptions: { multipleValues: true },
      default: {},
      placeholder: 'Add Public Key',
      options: [
        {
          name: 'values',
          displayName: 'Public Key',
          values: [
            {
              displayName: 'Key ID',
              name: 'keyId',
              type: 'string',
              default: '',
              noDataExpression: true,
              placeholder: 'approvals-2026',
              description: 'The Key ID of the RPA Step Signing credential that holds the private key: 1 to 64 letters, digits, - or _',
            },
            {
              displayName: 'Public Key',
              name: 'publicKey',
              type: 'string',
              typeOptions: { rows: 4 },
              default: '',
              noDataExpression: true,
              placeholder: '-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----',
              description: 'The Ed25519 public key in PEM form, from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----. Never a private key: this field is not masked.',
            },
            {
              displayName: 'Use',
              name: 'use',
              type: 'options',
              noDataExpression: true,
              options: [{ name: 'This Instance', value: 'instance', description: 'Run Steps on this n8n accepts the steps this key signed' }],
              default: 'instance',
              description: 'What this key is trusted for',
            },
          ],
        },
      ],
    },
    {
      displayName: 'Revoked Versions',
      name: 'revokedVersions',
      type: 'string',
      typeOptions: { rows: 3 },
      default: '',
      noDataExpression: true,
      placeholder: 'orders-export: below 7',
      description:
        'One bot per line, as <bot name>: below <version>. Run Steps refuses the versions of that bot below the number, even with a valid signature. Use it when an approved version must never run again.',
    },
  ];
}
