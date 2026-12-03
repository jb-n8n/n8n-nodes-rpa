import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class PlaywrightScriptSigningApi implements ICredentialType {
  name = 'playwrightScriptSigningApi';

  displayName = 'RPA Step Signing';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/security.md#signing-and-approval';

  // Key Type defaults to HMAC (0.2): n8n stores no value equal to the default and drops the values of hidden fields, so
  // a credential saved before Key Type existed reads as HMAC with its Signing Key. An Ed25519 credential stores its type.
  properties: INodeProperties[] = [
    {
      displayName: 'Key Type',
      name: 'keyType',
      type: 'options',
      noDataExpression: true,
      options: [
        {
          name: 'Ed25519',
          value: 'ed25519',
          description: 'A key pair: this credential signs with the private key, and Run Steps checks with the public key in RPA Step Verification, which cannot sign',
        },
        {
          name: 'HMAC (0.2)',
          value: 'hmac',
          description: 'One shared key that both signs and checks, as credentials made before key pairs use',
        },
      ],
      default: 'hmac',
      description: 'Choose Ed25519 for a new key. HMAC (0.2) keeps the shared key of an existing credential working.',
    },
    {
      displayName:
        'Sign Steps signs approved steps with this private key. Runs check them with its public key in the RPA Step Verification credential, so the workflows that run bots never hold this one.',
      name: 'ed25519Notice',
      type: 'notice',
      default: '',
      displayOptions: { show: { keyType: ['ed25519'] } },
    },
    {
      displayName:
        'Sign Steps signs Repaired steps with this key, and Run Steps refuses steps whose signature does not match it. Use 32 or more random characters, for example a password your password manager generates.',
      name: 'notice',
      type: 'notice',
      default: '',
      displayOptions: { show: { keyType: ['hmac'] } },
    },
    {
      displayName: 'Key ID',
      name: 'keyId',
      type: 'string',
      default: '',
      required: true,
      noDataExpression: true,
      placeholder: 'approvals-2026',
      description: 'A name for this key pair, signed into every approval: 1 to 64 letters, digits, - or _. Give its public key the same Key ID in RPA Step Verification.',
      displayOptions: { show: { keyType: ['ed25519'] } },
    },
    {
      displayName: 'Private Key',
      name: 'privateKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      placeholder: '-----BEGIN PRIVATE KEY-----…',
      description:
        'The Ed25519 private key in PKCS#8 PEM form: the whole block, from its BEGIN PRIVATE KEY line to its END PRIVATE KEY line. Share it with no one: the workflows that run bots get RPA Step Verification instead.',
      displayOptions: { show: { keyType: ['ed25519'] } },
    },
    {
      displayName: 'Signing Key',
      name: 'secretKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      hint: 'Let your password manager generate a password of 32 or more characters, and paste it here',
      description: 'At least 32 characters. Share it only with the owners of the workflows that run and approve the steps.',
      displayOptions: { show: { keyType: ['hmac'] } },
    },
  ];
}
