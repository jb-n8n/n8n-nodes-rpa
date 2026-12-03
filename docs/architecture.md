# Architecture

How the parts of RPA for n8n fit together, for browser bots and Windows desktop bots. Every arrow is a connection one
part makes to another; the labels say what travels over it.

## The whole system

Everything a bot needs lives in your n8n: the RPA node, the workflow templates the setup command installs, the Data
Tables that hold each bot's signed steps and its run log, and the credentials. A person sets it up once, approves each
bot, and approves each repair. A coding agent, when you use one, reaches n8n only through the n8n MCP server.

```mermaid
graph LR
  P[Person / owner]
  AG[Coding agent<br/>Claude Code, Codex]
  CLI[n8n-nodes-rpa command<br/>setup, steps check,<br/>explain, copy-entry]
  subgraph N8N [n8n, self-hosted]
    MCP[n8n MCP server]
    T7[RPA: Coding agent access<br/>try, approve, status]
    T5[RPA: Import and approve a bot<br/>form and review page]
    BOT[Bot workflows<br/>RPA example: Scheduled bot with self-repair, patterns]
    NODE[RPA node<br/>Run / Import / Sign Steps]
    T3[RPA: Approve by email<br/>email approval]
    DT[(Data Tables<br/>playwright_steps<br/>playwright_runs)]
  end
  AP[Approver]
  MAIL[Mail server]
  LLM[Chat model<br/>Claude Sonnet 5.5]
  BR[Browser service<br/>rpa-browser]
  WIN[Windows machine<br/>RPA runner]
  WEB[Websites]
  APP[Windows apps]

  AG -- MCP only --> MCP
  AG -. offline .-> CLI
  P -- setup --> CLI
  CLI -- REST API or n8n CLI --> T5
  CLI -- makes --> T7
  MCP --> T7
  P -- upload a bot --> T5
  T7 -- try, import --> NODE
  T5 -- import, test run --> NODE
  BOT -- run active steps --> NODE
  T7 -- approve --> T3
  BOT -- repaired steps --> T3
  T3 -- review mail --> MAIL --> AP
  AP -- Approve link --> T3
  T3 -- Sign Steps --> DT
  T5 -- Sign Steps --> DT
  BOT -- read steps through RPA: Approved steps, write run log --> DT
  NODE -- AI repair --> LLM
  NODE -- Playwright protocol --> BR
  NODE -- desktop protocol --> WIN
  BR --> WEB
  WIN --> APP
```

- **RPA: Import and approve a bot** is the form where you upload a bot, review every step and approve it.
- **RPA: Approve by email** sends the review by email and signs the steps when the approver answers.
- **RPA: Coding agent access** is what a coding agent calls: it tries steps with every write blocked and sends them for
  approval.
- **RPA example: Scheduled bot with self-repair** and the workflows the form hands over run the approved steps on a
  schedule.

These workflows are **dependencies** of the node, not optional extras. Some parts can only be workflows: n8n lets only
its own Data Table nodes write to Data Tables, passes a person's n8n sign-in only to its own form nodes, and shows
agents only workflows through its MCP. The setup command installs **RPA: Import and approve a bot**,
**RPA: Approved steps** (which every workflow that runs an approved bot calls for its steps) and **RPA: Coding agent
access** and updates them when you run it again after an upgrade; **RPA: Approve by email** is needed for approval by
email, which self-repair and coding agents use. The node finds them by name, so keep those names.

## Browser bots

The RPA node does not ship a browser. Its **RPA Browser** credential points at a browser service: here the
`rpa-browser` image, a gate that checks a token and serves up to four sessions at a time (`BROWSER_GATE_MAX_SESSIONS`,
1 to 64), in front of Playwright's server and Chromium.

```mermaid
graph LR
  subgraph N8N [n8n container]
    WF[Bot workflow<br/>schedule, Get active steps]
    RS[Run Steps<br/>RPA node]
    ENG[RPA engine<br/>policy, masking, traces]
    VER[Signature check<br/>RPA Step Verification]
    MODEL[Chat model node]
    LOG[(playwright_runs)]
    STEPS[(playwright_steps)]
    APPR[RPA: Approve by email]
    CODE[RPA: One-time sign-in code]
  end
  subgraph BRC [rpa-browser container]
    GATE[Gate :3000<br/>token check, up to 4 sessions]
    PWS[Playwright run-server<br/>loopback :3001]
    CHR[Chromium]
  end
  SITE[Portal website]
  IDP[Mailbox / authenticator<br/>one-time codes]
  LLM[Model provider<br/>Claude Sonnet 5.5]
  OUT[Destination<br/>files, sheet, alert]

  WF -- active row, through RPA: Approved steps --> STEPS
  WF --> RS
  RS --> VER
  VER -- signature fits --> ENG
  ENG -- ws://browser:3000 on the compose net,<br/>or wss:// + certificate fingerprint --> GATE
  GATE --> PWS --> CHR
  CHR -- only Site Login sites;<br/>private addresses only if allowed --> SITE
  ENG -- sign-in code --> CODE
  CODE --> IDP
  ENG -- page changed: drift --> MODEL
  MODEL --> LLM
  MODEL -- repaired steps,<br/>proved in a fresh browser --> APPR
  APPR -- person approves:<br/>new signed version --> STEPS
  RS -- rows, files, masked --> OUT
  RS -- run log row --> LOG
```

- The engine checks the steps' signature before it opens a page, and lets the browser reach only the sites the Site
  Login lists.
- Passwords, codes and secret variables are masked in every output, log and trace.
- When a page changed, the connected chat model finds the new way. The engine proves the repaired steps in a fresh
  browser, and they wait for a person's approval as the next version.

## Windows desktop bots

A Windows machine runs the **RPA runner**, which drives apps through UI Automation. n8n connects to it with the
**Connection Line** the installer prints: its address, a token and its certificate's fingerprint.

```mermaid
graph LR
  subgraph N8N [n8n, any host]
    WF[Bot workflow<br/>schedule, Get active steps]
    RS[Run Steps<br/>desktop steps]
    VER[Signature check<br/>and declared writes]
    MODEL[Chat model node<br/>vision repair]
    STEPS[(playwright_steps)]
    APPR[RPA: Approve by email]
    CRED[RPA Desktop Runner<br/>Connection Line]
    FORM[RPA: Import and approve a bot<br/>form]
  end
  subgraph WINM [Windows machine]
    SUP[RPA Supervisor<br/>Windows service, SYSTEM]
    RDP[RDP to itself<br/>signs bot user in and out]
    RUN[RPA runner<br/>wss :8765/rpa/v1]
    POL[Local policy floor<br/>apps, write controls]
    UIA[UI Automation<br/>FlaUI]
    APP[Windows app<br/>ERP, etc.]
    REC[RPA Recorder<br/>person records a bot]
    INST[Get-Rpa.ps1 / Install-Rpa.ps1<br/>attested package, access rules]
  end
  LLM[Model provider<br/>Claude Sonnet 5.5]

  WF -- active row, through RPA: Approved steps --> STEPS
  WF --> RS --> VER
  VER -- uses --> CRED
  VER -- JSON-RPC over wss :8765,<br/>bearer token, pinned fingerprint --> SUP
  SUP -- unattended: proxies the port --> RUN
  VER -- attended: same protocol, direct --> RUN
  SUP --> RDP --> RUN
  RUN --> POL
  RUN --> UIA --> APP
  RUN -- drift: screenshot, secrets blacked out --> MODEL
  MODEL --> LLM
  MODEL -- probe clicks held back;<br/>repaired steps --> APPR
  APPR -- person approves --> STEPS
  REC -- saves steps file --> FORM
  FORM -- review, approve, sign --> STEPS
  INST -. installs .-> RUN
  INST -. installs .-> SUP
```

- **Attended**, a person is signed in and n8n connects to the runner directly.
- **Unattended**, the **RPA Supervisor** service answers on the runner's port, signs the bot user in over a Remote
  Desktop connection to the machine itself, and hands the connection to the runner.
- The runner's local policy limits which apps it may start and which controls count as writes.
- When an app changed, the chat model sees a screenshot with typed values and secrets blacked out; clicks that could
  write are held back until a person approves the repaired steps.
- The Windows package is not code-signed (no Authenticode signature). Each file of the release has a build
  attestation and a SHA-256: check `Get-Rpa.ps1` with `gh attestation verify` before it runs.

Details: [Operator guide](reference/operator.md), [Windows guide](install/windows.md),
[Security](reference/security.md).

## Windows machines through RPA Control

**RPA Control** sits between n8n and Windows machines that n8n cannot reach, or that work as a pool. Nothing connects
in to the machine: its RPA Supervisor dials out to RPA Control's one `https://` address (443 unless you give another
port), and so do n8n's workers. RPA Control pairs a run with a free machine of the pool and relays the run's data
channel between them; the runner and its policy work as above.

```mermaid
graph LR
  W[n8n worker<br/>Run Steps, RPA Control credential] -- wss /v1/connect,<br/>client key --> S
  M[RPA Supervisor<br/>Windows machine] -- wss /v1/machine and /v1/data/,<br/>enrolled machine key --> S
  subgraph RC [RPA Control, one or two replicas]
    S[Service listener<br/>the one https:// address]
    A[Admin listener<br/>127.0.0.1:8081 by default]
  end
  RC --> DB[(PostgreSQL)]
  ADM[Admin: control commands,<br/>console with single sign-on] --> A
  RC -- signed JSON lines over HTTPS --> SIEM[Your audit receiver]
```

- The **admin listener** serves the admin API, the console and the metrics. It is never on the address the machines
  dial; keep it on the loopback or behind a proxy of your own.
- **Two replicas** share the database: one leads, the other stands by and takes over
  ([Two replicas](install/rpa-control-kubernetes.md#8-two-replicas)).
- **Audit events** wait in the database until the receiver at `RPA_CONTROL_AUDIT_URL` takes them
  ([Audit events](reference/audit-events.md)).

Install: [Desktop bots through RPA Control](install/rpa-control.md); the wire format:
[RPA Control protocol](reference/rpa-control-protocol.md).
