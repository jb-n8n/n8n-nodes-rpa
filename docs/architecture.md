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
  BOT -- read steps, write run log --> DT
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
agents only workflows through its MCP. The setup command installs **RPA: Import and approve a bot** and **RPA: Coding
agent access** and updates them when you run it again after an upgrade; **RPA: Approve by email** is needed for
approval by email, which self-repair and coding agents use. The node finds them by name, so keep those names.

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
    VER[Signature check<br/>RPA Step Signing]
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

  WF -- active row --> STEPS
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

  WF -- active row --> STEPS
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
- The Windows package is code-signed (Authenticode, Microsoft Artifact Signing) when its release notes say so: its
  programs, scripts and its two lists of files carry the publisher's signature, and the lists name every other file
  with its SHA-256. The installer checks a copy of the package, in a folder only administrators can change, against
  both before it loads anything. Each file of the release has a build attestation and a SHA-256: check `Get-Rpa.ps1`
  with `gh attestation verify`, and its signature, before it runs.

Details: [Operator guide](reference/operator.md), [Windows guide](install/windows.md),
[Security](reference/security.md).
