# What the node sends to an AI model

This page is for security and privacy reviewers. It says which actions of the RPA node call a chat model, what each
call holds, what never goes, which settings limit it, and what the product does not control. It describes what the
code does; report a gap as [`SECURITY.md`](../../SECURITY.md) describes.

**Contents:** [In short](#in-short) · [Every call to a model](#every-call-to-a-model) ·
[What is never sent](#what-is-never-sent) · [The settings, and which wins](#the-settings-and-which-wins) ·
[Which model, and where the data goes](#which-model-and-where-the-data-goes) · [What is recorded](#what-is-recorded)

## In short

The node uses a chat model for one thing: AI repair. When a step no longer finds its control, the model explores the
page or the app and the engine turns what it did into changed steps, which run only after a person approves them.
With empty browser steps, the model builds the first version the same way. A run whose steps all match calls no
model: the node asks n8n for the connected model only when it makes the first call, so n8n does not even run the
model node. The instance policy key `"ai": "off"` turns AI repair off for every bot on the instance.

## Every call to a model

Every call goes through one conversation loop in the engine. Each call sends the conversation so far: the system
prompt, the first message (with the first view of the page or app), and the result of every action the model asked
for. Of those results, only the two latest keep their view; earlier ones show `(earlier page omitted)`. Only the
latest screenshot is sent.

| Action | What starts it |
|---|---|
| **Browser repair** (Run Steps) | A step no longer matches the page (`drift_detected`), with **AI Repair** on, a model on the **Model** input and AI allowed (see [the settings](#the-settings-and-which-wins)). Only for steps that read rows or download one file ([Steps](steps.md#ai-repair)). At most one repair per workflow execution, none after a write left the browser, and none again after a failed repair until a person resets it (**AI Repair Reset Key**). |
| **Browser first run** (Run Steps) | Empty steps, with **AI Repair** on, a model connected and AI allowed by the instance policy. |
| **Import Steps' test run** | An imported browser step list no longer matches the page while the import runs it, with **AI Repair** on (the default in Import Steps) and a model connected. Desktop step lists are not run, so they call no model. **Try Only** never repairs. |
| **Desktop repair** (Run Steps) | A step of signed desktop steps no longer finds its control, with **AI Repair** on and a model connected. None after a write step ran. |

Nothing else calls a model: not the other operations (Screenshot, Get Page, Save as PDF, Extract Data, Fill and Submit
Form, Download File, Sign Steps, List Machines), not the `n8n-nodes-rpa` command, not the browser service, RPA Control
or the desktop runner. The UiPath importer calls no model itself; its browser step lists go through Import Steps' test
run above.

**The coding agent.** A coding agent reaches n8n through n8n's MCP server ([Security](security.md#agents-and-the-n8n-mcp)).
The product calls no model for it: the agent entry's **Try steps** and **Import for approval** come with AI Repair
off, and a try never repairs. What the entry answers (the step log, the requests the steps would send, file names and
sizes, the names of controls the page offered when a step did not match, all masked) goes back through n8n's MCP to
your agent, and so to your agent's own model provider.

**What one call holds.** "Always" means in every call of that kind. All text is masked first (see
[What is never sent](#what-is-never-sent)). The model acts only through tools that name a control by its reference
(`e12`); it never gets the page's code or a cookie.

| Data | Browser (repair, first run, import) | Desktop repair |
|---|---|---|
| The node's **Goal** | Always, masked | Always, masked, first 500 characters |
| What the result must be | Always: the ID Pattern, required fields, or the file checks of a download | Never |
| The failed step | Always on a repair: its description and the error message. Not on a first run | Always: its number, description and the error message |
| Other steps | The descriptions of up to 12 steps after the failed one (80 characters each) | The descriptions of 3 steps before and up to 12 after (80 characters each) |
| Run variables | Always: the names and values of Run Steps' **Variables**, each value cut to 64 characters; a secret one shows `[secret]` | Never |
| Where it is | The page address as origin and path (no query, no fragment) and the page title. An address in a tool's error is cut the same way | The app's program file name, the window title, and the titles of the run's other windows. An address in an error is cut the same way |
| Text view | The first 1,500 characters of the page's visible text, and up to 120 controls: role, name and visible text (80 characters each), type, link path (with its origin when it is another site; no query), and ticked and open states | The window's UI Automation tree: up to 400 elements and 12,000 characters, each with control type, name, automation id, enabled |
| What fields hold | The value of text fields and drop-downs (80 characters). A password or credential-like field shows only `value=(hidden)`. No field values at all on a declared login page | The value of each element (80 characters). A password or credential-like field shows only `value=(hidden)` |
| Values typed into fields | Seen as the field's value (row above), except secrets | Masked, when 4 characters or longer |
| Values read from the page or app | The IDs of the rows the model extracted | The text of one element when the model asks to read it (1,500 characters) |
| Table contents | Only what the text view shows, and row IDs | What UI Automation exposes as names and values, which includes grid cells |
| Downloaded file | Its name, type, size, first 20 column names and row count. Never its content | Never |
| Screenshots | Never | Only with a setting: **Show the Model Screenshots** on, the approval allows **Pictures**, and the policy's `ai` is `"on"` or left out |

A desktop screenshot shows only the windows of the app the run started, at most 1280 pixels on its longer side. Before
it leaves the Windows machine, the runner covers with black boxes every password or credential-like field, every field
the run typed into, and every control that shows a masked value. When it cannot do that, the look goes without a
screenshot. The details are in [Security: Desktop runs](security.md#desktop-runs).

Each call lets the model take one action. **Options → Max Agent Actions** (default 40, at most 200) and **Max LLM
Tokens** (default 200,000, at most 1,000,000) cap a repair, and **Max Seconds** caps the run. Import Steps uses 40
actions and 200,000 tokens. A call with a screenshot that the model refuses is sent once more without it, and the
repair goes on with the text view.

## What is never sent

| Never sent | Why |
|---|---|
| The RPA Site Login's password and TOTP Secret | The model cannot type them: its `sign_in` and `enter_code` tools make the engine type them. Password fields show only `value=(hidden)`. The run's masker replaces both with `[secret]` in all text, in common encodings and in any letter case. |
| One-time codes | Each code, from the TOTP Secret (with the codes before and after it) or from the One-Time Code Workflow, joins the masker before it is typed, as a whole number. |
| Values of RPA Secret Variables | They join the masker when the run starts, used by a step or not. In the run variables they show as `[secret]`. A desktop screenshot covers every control that shows one. The model cannot type one: a value with a secret in it is refused. |
| Keys and tokens of the run | The HMAC key that checks 0.2 approvals (it can also sign them), the RPA Browser token, the RPA Desktop Runner token and the RPA Control client key are in the masker. The desktop runner never gets the HMAC key. The private key of a key pair is used only by Sign Steps, which calls no model. |
| Other n8n credentials | No other credential's values go into a request. The model's own API key stays in n8n's model node. |
| Browser screenshots | Browser repair has no picture: the engine always asks for the text view only. |
| File contents | Only the facts in the table above. |

**What can still reach the model.** A reviewer should know these before turning AI repair on:
- **What the page or app shows.** Business data and personal data on the screen are in the text view, and on the
  desktop in a screenshot when screenshots are on. This is the purpose of the view.
- **A secret the page or app shows in another form.** The masker finds a secret as a whole, in common encodings. Only
  a part of it, a secret split across elements, reformatted, or line-wrapped base64, is not found. The page can show
  a secret back (for example a profile page that shows an API key): then it goes masked only when it is shown whole.
- **The Site Login's user name** is masked only as a whole word in its own letter case. `JOHN` on a page goes as
  written when the user name is `john`.
- **Desktop typed values of 3 characters or fewer**, and text an app draws without UI Automation telling the runner
  (inside an image, a control drawn by hand), are not masked or covered.
- **Run variables that are not secret** go on purpose, in browser runs. Put every secret in RPA Secret Variables, not
  in **Variables**.
- **The Goal** goes masked: a secret the run knows shows `[secret]` in it. A secret the run does not know goes as
  written, so still do not write one there.

## The settings, and which wins

| Setting | Who sets it | What it limits |
|---|---|---|
| **AI Repair** and the **Model** input | The workflow's editor, on the node. Off by default in Run Steps, on in Import Steps | Off, or no model connected: no call. |
| **Show the Model Screenshots** | The workflow's editor, Run Steps options, desktop steps only. Off by default | Off: no screenshot. |
| **AI Repair** and **Pictures** of the approval | The approver, on the review page. Signed with the steps in a key-pair approval | No repair, or no screenshot, for that version. An HMAC (0.2) approval allows AI Repair and never Pictures, and so does the same approval re-signed with a key pair. Unsigned steps carry no AI choice and limit nothing. |
| `ai` in the [instance policy](instance-policy.md#the-keys) | Whoever keeps the policy file | `"off"`, `"text"` or `"on"`; left out, `"on"`. |

**The strictest wins.** A repair runs only when all three allow it, and a screenshot goes only when all three allow
it. The node, the approval and the policy cannot widen each other.

| Policy `ai` | What changes in the tables above |
|---|---|
| `"off"` | No call at all. Steps still run. A drift fails `drift_detected` and its message ends with who turned AI off (a browser item also carries `repairOff`). A first run with empty steps is refused: `instance policy: ai is "off", so AI repair cannot make the first version of these steps…`, with a `policy.refuse` [audit event](audit-events.md). Import Steps runs its step lists without repair. |
| `"text"` | Browser calls do not change: they never send a screenshot. Desktop repair runs from the text view only; a failed repair says that the model had the text view only, and why. |
| `"on"` | The node and the approval decide. |

When the node or the approval turns repair off, the run behaves as under `"off"`: the steps run, and a drift says who
turned it off and who can change it. With empty steps and **AI Repair** off on the node, the node refuses the run.

One more policy key stops a repair: with `signing.required: true`, AI repair of desktop steps does not start, whatever
the settings above say. The approved steps run, and a drift says why no repair ran. Browser repair and a browser first
run do not change ([Instance policy](instance-policy.md#what-signingrequired-still-runs)).

## Which model, and where the data goes

- **Which model.** The node takes one chat model on its **Model** input: any n8n chat model node that supports tool
  calling. The node checks only that. The templates come with the Anthropic Chat Model node. Screenshots need a
  model that takes pictures; one that does not gets the text view.
- **From where.** The node hands the request to the model node n8n gives it, in the n8n process that runs the
  execution (the main process, or a worker in queue mode). That model node sends it, with its own credential, to the
  endpoint of that credential. Desktop views and screenshots first come from the runner to n8n, directly or through
  RPA Control, and go to the model from n8n.
- **No other recipient.** The node, the engine, the browser service, RPA Control and the desktop runner connect only
  to the sites a bot opens and to services the operator sets up (the browser service, RPA Control, runners, Redis,
  audit receivers, the console's identity provider, n8n's own API and forms for the setup command, the container
  platform's agent when that option is on). There is no telemetry.
- **What the product does not control.** Where the provider processes the data, how long it keeps it, whether it
  logs it or trains on it: these are terms between you and the provider of the credential you chose.
- **Nothing outside your network.** Connect a chat model node whose credential points at a model server inside your
  network, such as a server with an OpenAI-compatible API set as the credential's base URL. It must support tool
  calling. Then no request of AI repair leaves your network.

## What is recorded

The product stores no request to the model and no full answer. The engine keeps a masked copy of the conversation,
without pictures, in memory during the run; the node writes it to no output, table, trace or audit event.

| Place | What it keeps about model calls |
|---|---|
| Run Steps' Data item and error item | `lane: "agent"`, `llmCalls`, `llmTokens`. After a call, the message ends with `It used 4 chat model calls and 27,321 tokens.` A failed repair's message can quote the model's one-sentence note, masked. Browser: `repairOff` when AI Repair was on but did not run. The step log lists the actions the model took as step descriptions (`Fill Search`). |
| Repaired Steps item | The repaired steps, which may hold a value the model typed (64 characters at most, never a secret). Desktop: `llmCalls`, `llmTokens`, `costLine`. Browser: the before and after screenshots and the proof's trace when there is one, which the engine took and which never went to the model. |
| `playwright_runs` table | The run log the templates and generated workflows write: `lane` and `llmTokens`, and in a generated workflow's log also `message` (with the sentence above). |
| A failed repair's hold | Its time, version, error code, `llmCalls` and tokens, in the workflow's static data or in Redis. |
| **Debug Trace** | The browser session, the repair included, as the browser saw it (masked), with the model's actions marked `AI:`. Not the requests or the answers. |
| Audit events | Nothing about model calls. Only the `policy.refuse` above, with `rule: "ai"`, and one with `rule: "signing.required"` when a desktop repair did not start because of that key. |
| n8n's execution data | n8n's chat model node records what it was sent, as for every AI node in n8n; a screenshot appears there as `[image]`, without its pixels ([Security](security.md#desktop-runs)). n8n keeps it as long as it keeps the execution: n8n's settings for saving and pruning executions decide. This is where requests are stored at rest inside your systems. |
