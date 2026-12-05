# Limitations

**For:** everyone who evaluates or runs RPA for n8n. **What:** what it does not do, and the limits of what it does.

- **Self-hosted n8n 2.45 or later, in the 2.x line**, not n8n 3 or n8n Cloud.
- **Approval is a default, and a policy makes it a rule.** A workflow editor can turn **Require Signed Steps** off on
  a Run Steps node, and the quick operations (Fill and Submit Form and the others) run without approved steps. The
  instance policy's `signing.required` refuses both ([Instance policy](instance-policy.md#the-keys));
  with it, a desktop bot whose window changed stops instead of repairing itself.
- **Approvals made with 0.2's shared key (HMAC) are accepted until 2027-06-30.** A workflow that holds that key can
  approve; [upgrading from 0.2.0](../../CHANGELOG.md#upgrading-from-020) moves a bot to the key pair.
- **Windows apps:** Citrix and other remote displays, Java Swing and AWT apps, on-screen text recognition and SAP GUI
  for Windows have no equivalent; a bot runs on the desktop of a bot user of its own. The recorder is verified on
  WinForms and Win32 apps; the runner drives WPF and WebView2 apps with gaps ([Desktop support](desktop-support.md#not-supported)).
  Desktop steps have no loops, right-click, scroll, drag, hover or screenshot step, and drive one app per run
  ([Steps](steps.md#desktop-steps)).
- **Windows 10 and 11:** the package does not sign a bot user in unattended there, and so offers no RPA Control: bots
  run on the direct connection. A machine on the 0.2 package does not connect through RPA Control either.
- **Fixed limits:** a run of Run Steps lasts at most 10 minutes, the wait for a free machine included. A work queue
  grants a lock of at most 3,600 s, tries an item 3 times and keeps it 30 days; none of the three has a setting. A
  browser run keeps its debug trace only up to 32 MiB: a larger one is not attached, and the failure says so.
- **RPA Control** runs as one replica or two, and only one serves at a time. The chart brings no database. The compose
  stack does not offer the console; the Amazon ECS module has no console settings and cannot set
  `RPA_CONTROL_TLS_POST_QUANTUM=require`. Machines and n8n use one `https://` address, with a certificate both trust.
  The capacity page measured up to 8,000 simulated machines on one host, not real Windows machines.
- **Signatures are not post-quantum:** approvals are Ed25519, a machine's identity is ECDSA P-256
  ([Post-quantum cryptography](security.md#post-quantum-cryptography)).
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.
- **An agent connected to the MCP as the n8n owner can sign.** Guards make a self-approval harder and visible. To
  keep approval out of an agent's reach, connect the MCP as another n8n member and keep the signing key and the
  approval workflows in a project that member cannot open ([Security](security.md#agents-and-the-n8n-mcp)).
- **A remote browser looks names up itself**: limit the browser's network
  ([Names a remote browser looks up](security.md#names-a-remote-browser-looks-up)).
- **External secrets** (a `$secrets` reference in the RPA Site Login's Username, Password and TOTP Secret) need n8n's
  Enterprise plan; the first use on a worker is a manual check ([Security](security.md#secrets-from-an-external-secrets-store)).
