import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class PlaywrightSiteLoginApi implements ICredentialType {
  name = 'playwrightSiteLoginApi';

  displayName = 'RPA Site Login';

  icon: Icon = { light: 'file:rpa.svg', dark: 'file:rpa.svg' };

  documentationUrl = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.4.0/docs/reference/security.md#browser-runs';

  properties: INodeProperties[] = [
    {
      displayName:
        'What the browser signs in with, and the only sites it may open, load files from or post to. Anything outside these lists is blocked and the run fails as policy_violation. Used by Run Steps, Sign Steps and Import Steps. n8n\'s connection test checks these fields, not the password: the password is tried on the first run.',
      name: 'notice',
      type: 'notice',
      default: '',
    },
    {
      displayName: 'Login Page URL',
      name: 'loginUrl',
      // Decides where the browser may go and where the password may be typed: typed by the credential's owner, never read
      // from an item. (The editor then offers no Expression switch for it.)
      noDataExpression: true,
      type: 'string',
      default: '',
      required: true,
      placeholder: 'https://example.com/login',
      description: 'Where a run starts when neither the steps nor the Start URL name a start. Its site is always allowed.',
    },
    { displayName: 'Username', name: 'username', type: 'string', default: '', required: true, description: 'The account the browser signs in as' },
    {
      displayName: 'Password',
      name: 'password',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description: 'Typed only on the Pages Where the Password May Be Typed; never shown to the chat model',
    },
    {
      displayName: 'TOTP Secret',
      name: 'totpSecret',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description: 'The authenticator key (base32), or the otpauth://totp/ link of its QR code, if the site asks for one-time codes. It never enters the browser.',
    },
    {
      displayName: 'Sites the Browser May Open',
      name: 'navHosts',
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 3 },
      default: '',
      placeholder: 'example.com',
      description: "Exact hosts, one per line. Empty means the login page's site only. Add every host the site redirects to.",
    },
    {
      displayName: 'Sites It May Load Files From',
      name: 'subresourceHosts',
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 3 },
      default: '',
      placeholder: 'cdn.example.com',
      description: 'Hosts the site loads scripts, styles or images from, one per line. Empty means only the sites above.',
    },
    {
      displayName: 'Sites Allowed in Embedded Frames',
      name: 'frameHosts',
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 2 },
      default: '',
      placeholder: 'www.recaptcha.net',
      description:
        'Hosts embedded frames (for example a CAPTCHA widget) may load, one per line. Never opened as pages. Frames on these sites may send requests to one another, writes included, at any time in a run except during AI repair and its proof: list only the sites a frame needs, such as a CAPTCHA or a sign-in widget.',
    },
    {
      displayName: 'Pages Where the Password May Be Typed',
      name: 'login',
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 2 },
      default: '',
      placeholder: 'example.com/login',
      description:
        "Every address of the sign-in, as host/path, one per line: each page the address bar shows (user name, password, code) and each address a sign-in form posts to, which the address bar does not show (the run's error names it). Empty means the login page.",
    },
    {
      displayName: 'Forms It May Submit',
      name: 'allowedSubmits',
      // Decides what approved steps may post: typed by the credential's owner, never read from an item.
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 2 },
      default: '',
      placeholder: 'POST example.com/reports/export',
      description: 'Form submissions the steps may make, as METHOD host/path, one per line. Everything else stays read-only.',
    },
    {
      displayName: 'Approvers May Allow Requests',
      name: 'approversMayAllowRequests',
      // Decides what approved steps may post: set by the credential's owner, never read from an item.
      noDataExpression: true,
      type: 'boolean',
      // Off by default: n8n stores no value left at its default and fills the default in on every run, so a Site Login
      // saved before this field existed reads exactly as one left untouched. Both keep the strict rule.
      default: false,
      description:
        "Whether a request the approver ticked on the review page (exact method, host and path, signed with the steps) may be sent on these sites without being listed in Forms It May Submit. Off (the default, and every Site Login saved before this field): it must be listed there too.",
    },
    {
      displayName: 'Requests That Only Read',
      name: 'readPosts',
      // Decides what approved steps may post: typed by the credential's owner, never read from an item.
      noDataExpression: true,
      type: 'string',
      typeOptions: { rows: 2 },
      default: '',
      placeholder: 'POST example.com/sap/opu/odata/sap/ZLINEITEMS_SRV/$batch',
      description:
        'POST requests the site makes to read data (some sites, such as SAP, post on every screen), as POST host/path, one per line. * matches letters, digits and _ . ( ) = ~ - (and %3D) within one part of the path, never / ; or another % code, so write the rest exactly (for example ZSRV;v=0002). Listed requests pass in every run, repairs included, without any check of what they send, and are listed in the approval evidence. On SAP the same endpoints also save data: sign in with an SAP user that can only display, and name the exact service, not *. Forms that change data belong in Forms It May Submit.',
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
        "Whether the RPA node may use this sign-in only on an n8n process that runs under a valid instance policy (RPA_POLICY_FILE or RPA_POLICY). On, a run on a process without one stops with policy_invalid before its user name, password or TOTP Secret is used. Off (the default, and every credential saved before this field): used as before.",
    },
  ];
}
