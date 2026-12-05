import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

// No `authenticate` block: n8n would add the client key to requests of its own making (an HTTP Request node picking
// this credential could send it anywhere). Only the RPA node sends it, and only to the address stored with the key,
// which must be the RPA Control URL below (nodes/Playwright/control.ts).
export class RpaControlApi implements ICredentialType {
  name = 'rpaControlApi';

  displayName = 'RPA Control';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/rpa-control-protocol.md#worker-leg';

  properties: INodeProperties[] = [
    {
      displayName:
        'RPA Control connects the Windows machines. Work queues are in RPA Queue, which has a credential of its own: a workflow saved on 0.3.0 keeps this credential for the queues RPA Control made on 0.3.0. The client key RPA Control made for this n8n is stored with the address it belongs to, and this credential sends it nowhere else. The setup command makes this credential from the file that holds the key, for example: npx n8n-nodes-rpa setup --control https://rpa.example.com --control-key-file client.key',
      name: 'about',
      type: 'notice',
      default: '',
    },
    {
      displayName: 'RPA Control URL',
      name: 'url',
      type: 'string',
      default: '',
      required: true,
      noDataExpression: true,
      placeholder: 'https://rpa.example.com',
      description:
        'The address of RPA Control with its host name: https:// or wss://, and http:// or ws:// only for localhost and 127.0.0.1. No user name or password, IPv6 address or path. It must be the address the Client Key belongs to.',
    },
    // The rule reads only the field's name: a client key is a secret.
    // eslint-disable-next-line @n8n/community-nodes/credential-unnecessary-password
    {
      displayName: 'Client Key',
      name: 'clientKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      noDataExpression: true,
      placeholder: 'rpa_ck_…@rpa.example.com',
      description:
        'The client key RPA Control made for this n8n (it starts with rpa_ck_ and is shown once), then @ and the address of the RPA Control it belongs to, with :port when the port is not 443. The key is sent to that address only. Whoever may use this credential reaches every pool and queue the key is scoped to: give each team a key of its own.',
    },
    {
      displayName: 'CA Certificate',
      name: 'ca',
      type: 'string',
      typeOptions: { rows: 4 },
      default: '',
      noDataExpression: true,
      placeholder: '-----BEGIN CERTIFICATE-----',
      description:
        "Only for RPA Control with a certificate from your own certificate authority: paste that authority's certificate (PEM). When it is filled, n8n trusts only this authority for RPA Control. Leave it empty when n8n already trusts RPA Control's certificate.",
    },
  ];
}
