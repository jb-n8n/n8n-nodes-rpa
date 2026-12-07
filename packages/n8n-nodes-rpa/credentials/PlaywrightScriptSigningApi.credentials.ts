import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class PlaywrightScriptSigningApi implements ICredentialType {
  name = 'playwrightScriptSigningApi';

  displayName = 'RPA Step Signing';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.4.0/docs/reference/security.md#signing-and-approval';

  properties: INodeProperties[] = [
    {
      displayName:
        'Sign Steps signs approved steps with this private key. Runs check them with its public key in the RPA Step Verification credential, so the workflows that run bots never hold this one.',
      name: 'ed25519Notice',
      type: 'notice',
      default: '',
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
    },
  ];
}
