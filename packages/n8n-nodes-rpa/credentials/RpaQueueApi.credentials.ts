import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

// RPA Queue, the work queue service. The same three fields as RPA Control's, read by the same code
// (nodes/Playwright/control.ts rpaControlConfig): the client key goes only to the address stored with it, which must be
// the RPA Queue URL. No `authenticate` block, as for RPA Control: n8n would add the client key to requests of its own
// making (an HTTP Request node picking this credential could send it anywhere). Only the RPA node and the RPA Queue
// Trigger send it.
export class RpaQueueApi implements ICredentialType {
  name = 'rpaQueueApi';

  displayName = 'RPA Queue';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/operations.md#work-queues';

  properties: INodeProperties[] = [
    {
      displayName:
        'RPA Queue is the work queue service. The work queue nodes and the RPA Queue Trigger use this credential. Run queue-key in the RPA Queue container: it makes the queues you name and prints a client key for them with its address (rpa_ck_…@host). This credential stores the key with that address and sends it nowhere else.',
      name: 'about',
      type: 'notice',
      default: '',
    },
    {
      displayName: 'RPA Queue URL',
      name: 'url',
      type: 'string',
      default: '',
      required: true,
      noDataExpression: true,
      placeholder: 'https://queue.example.com',
      description:
        "The address of RPA Queue with its host name: https://, and http:// only for localhost and 127.0.0.1. No user name or password, IPv6 address or path. It must be the address after the @ of the Client Key. RPA Control's address does not go here: the test of this credential fails on it.",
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
      placeholder: 'rpa_ck_…@queue.example.com',
      description:
        'Paste the whole line queue-key printed in the RPA Queue container: the key (it starts with rpa_ck_ and is shown once), then @ and the address of the RPA Queue it belongs to. The key is sent to that address only. Whoever may use this credential reaches every queue the key names: give each team a key of its own.',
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
        "Only for RPA Queue with a certificate from your own certificate authority: paste that authority's certificate (PEM). When it is filled, n8n trusts only this authority for RPA Queue. Leave it empty when n8n already trusts RPA Queue's certificate.",
    },
  ];
}
