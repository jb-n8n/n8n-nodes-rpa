# Install

This page says what RPA for n8n needs and how to install each of its parts: the node, the setup command, a browser,
RPA Queue, RPA Control and the Windows package. RPA Queue is the work queue service, which browser bots and desktop
bots both use. RPA Control is the control service: it connects the Windows machines that run desktop bots.

## Requirements

- A **self-hosted n8n** 2.45 or later ([Compatibility](../reference/compatibility.md)), in the 2.x line, that allows
  unverified community packages. The node depends on `playwright-core`, so it cannot be a verified community node.
- For browser bots: a **browser service**: the `rpa-browser` image, this repository's compose stack, or a browser
  service of a provider that speaks the Playwright protocol.
- For work queues: RPA Queue with a **PostgreSQL** database. The compose stack starts both, with a certificate it
  makes itself.
- For desktop bots through RPA Control: RPA Control with a **PostgreSQL** database (16 to 18 tested), a **DNS name**
  and a **certificate** that the machines and n8n trust, and **Windows Server 2019 or later** machines.
- For one machine on the direct connection: Windows Server 2019 or later, Windows 10 or Windows 11, with the bot user
  signed in (automatic sign-in or a person), which n8n reaches on TCP 8765. Running with nobody signed in needs RPA Control.
- For repair: a **chat model** connected to the node.

## Install the parts

You need the first two parts, then a browser for browser bots, RPA Queue for work queues, or RPA Control and the
Windows package for desktop bots.

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. The GitHub Release
   `v0.4.0` carries the same tarball with a build attestation, and the
   [n8n operator reference](../reference/operator.md#install-the-node) covers installing it in a Docker image and in queue mode.
2. **The setup command**, once and after each upgrade. Run where n8n runs, as n8n's user, it needs no API key. With
   n8n in Docker: `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.
   From anywhere else (Node.js 22.12 or later), and always when n8n runs in queue mode, with an n8n API key:
   `npx n8n-nodes-rpa@0.4.0 setup --url <n8n address>`.
   It makes the key pair (**RPA Step Signing** and **RPA Step Verification**), the import form
   **RPA: Import and approve a bot**, **RPA: Approved steps** and **RPA: Coding agent access**. Add `--browser-url <ws-url>` for the browser, or
   `--control <url> --control-key-file <file> --control-pool <pool>` for RPA Control ([The setup command](../reference/operator.md#the-setup-command)).
3. **A browser**, for browser bots: the image `ghcr.io/jb-n8n/rpa-browser:0.4.0` (from the `browser-v0.4.0` tag, with a
   build attestation), the compose stack, or a hosted one ([Where the browser runs](#where-the-browser-runs)).
4. **RPA Queue**, for work queues: the compose stack starts it and its PostgreSQL, and one command connects n8n
   ([RPA Queue: install](rpa-queue.md)). Its image is `ghcr.io/jb-n8n/rpa-queue:0.4.0`, built from `images/control`. With
   the Helm chart: [RPA Queue on Kubernetes](rpa-queue-kubernetes.md). On Amazon ECS:
   [RPA Queue on Amazon ECS](rpa-queue-ecs.md), with a module of its own.
5. **RPA Control**, for desktop bots: the image `ghcr.io/jb-n8n/rpa-control:0.4.0`. In the compose
   stack, once its secret files and certificate are made, `docker compose --profile control up --build -d` adds it and
   its PostgreSQL ([RPA Control: install](rpa-control.md)); with the Helm chart or on Amazon ECS:
   [RPA Control on Kubernetes and Amazon ECS](rpa-control-kubernetes.md).
6. **The Windows package**, for desktop bots: from the GitHub Release `desktop-v0.4.0`, download `Get-Rpa.ps1`, check
   it with `gh attestation verify`, and run `.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt`
   as administrator, with an enrollment token from RPA Control. For many machines, push the MSI
   ([Windows fleet](windows-fleet.md)). Every step: [Windows guide](windows.md). One machine on
   n8n's network: [the direct connection](windows.md#6-connect-n8n).

## Where the browser runs

The node does not ship a browser. The **RPA Browser** credential points at one: the compose stack's
(`ws://browser:3000/`) to try it out; the `rpa-browser` image (`ghcr.io/jb-n8n/rpa-browser:0.4.0`) on Docker,
Kubernetes or Amazon ECS in production ([Kubernetes](../deploy/kubernetes.md), [Amazon ECS](../deploy/aws-ecs.md));
a hosted browser; or the browser the Windows package adds with `-WithBrowser`, on a machine n8n reaches directly and
not on a machine that dials out to RPA Control.

If n8n cannot connect, start the compose stack's browser with `docker compose up -d browser`, or on a Windows machine
run `rpa status` there, in an administrator PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Every
option, the token gate, TLS and version matching: [n8n operator reference](../reference/operator.md#where-the-browser-runs).
