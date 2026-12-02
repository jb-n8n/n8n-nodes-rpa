import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class RpaStepVerifyApi implements ICredentialType {
  name = 'rpaStepVerifyApi';

  displayName = 'RPA Step Verification';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/security.md#signing-and-approval';

  properties: INodeProperties[] = [
    {
      displayName:
        'Run Steps checks signed steps with the public keys listed here. This credential holds no private key: a workflow that has it can run approved steps but cannot approve any. Each public key comes from an RPA Step Signing credential with Key Type Ed25519.',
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
              options: [
                { name: 'This Instance', value: 'instance', description: 'Run Steps on this n8n accepts the steps this key signed' },
                {
                  name: 'Re-Bind Source',
                  value: 'rebind',
                  description: 'A key of another n8n instance: only for bringing its approved steps here to be approved again, never for running them',
                },
              ],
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
    {
      displayName: 'Legacy HMAC Key',
      name: 'legacySecretKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description:
        'Only while bots still have approvals made with an HMAC (0.2) RPA Step Signing key: that same key, so Run Steps can check them. Leave it empty once every bot has an Ed25519 approval.',
    },
  ];
}
