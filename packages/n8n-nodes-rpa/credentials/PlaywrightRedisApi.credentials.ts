import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

const SERVER = { show: { connectionType: ['server'] } };
const SENTINEL = { show: { connectionType: ['sentinel'] } };

export class PlaywrightRedisApi implements ICredentialType {
  name = 'playwrightRedisApi';

  displayName = 'RPA Redis';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/operator.md#queue-mode';

  properties: INodeProperties[] = [
    {
      displayName: 'Connection Type',
      name: 'connectionType',
      type: 'options',
      options: [
        { name: 'Single Server', value: 'server', description: 'One Redis server, or one address in front of several' },
        {
          name: 'Redis Sentinel',
          value: 'sentinel',
          description: 'The sentinels name the current master, so the breaker and the lock follow it through a failover',
        },
      ],
      default: 'server',
      description: 'How to find the Redis that keeps the login breaker and the run lock',
    },
    {
      displayName: 'Host',
      name: 'host',
      type: 'string',
      default: 'localhost',
      description: 'The Redis server. In queue mode, the Redis that n8n queues jobs in works.',
      displayOptions: SERVER,
    },
    { displayName: 'Port', name: 'port', type: 'number', default: 6379, description: 'The Redis port', displayOptions: SERVER },
    {
      displayName: 'Sentinels',
      name: 'sentinels',
      type: 'string',
      default: '',
      placeholder: 'sentinel-1:26379, sentinel-2:26379, sentinel-3:26379',
      description: 'The sentinels as host:port, separated by commas (26379 when the port is left out). They are asked in this order for the master; list all of them.',
      displayOptions: SENTINEL,
    },
    {
      displayName: 'Master Name',
      name: 'masterName',
      type: 'string',
      default: '',
      placeholder: 'mymaster',
      description: 'The name the sentinels monitor the master under: the name in their sentinel monitor line',
      displayOptions: SENTINEL,
    },
    { displayName: 'Database Number', name: 'database', type: 'number', default: 0, description: 'The Redis database to keep the breaker and lock in' },
    { displayName: 'User', name: 'user', type: 'string', default: '', description: 'Leave empty when Redis has no user (ACL) set up' },
    {
      displayName: 'Password',
      name: 'password',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description: 'Leave empty when Redis has no password',
    },
    {
      displayName: 'Sentinel User',
      name: 'sentinelUser',
      type: 'string',
      default: '',
      description: 'Leave empty when the sentinels have no user (ACL) set up. The User and Password above are for the Redis servers.',
      displayOptions: SENTINEL,
    },
    {
      displayName: 'Sentinel Password',
      name: 'sentinelPassword',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description: 'The sentinels\' own password (requirepass in their configuration). Leave empty when they have none.',
      displayOptions: SENTINEL,
    },
    {
      displayName: 'SSL',
      name: 'ssl',
      type: 'boolean',
      default: false,
      description: 'Whether to connect over TLS (with Redis Sentinel: to the sentinels and to the Redis servers)',
    },
    {
      displayName: 'Disable TLS Verification',
      name: 'disableTlsVerification',
      type: 'boolean',
      default: false,
      description: 'Whether to accept a certificate that cannot be verified (self-signed). Turn on only for a Redis you control.',
      displayOptions: { show: { ssl: [true] } },
    },
  ];
}
