// Shared types for the engine. Every module imports from here.

export interface LocatorCommon {
  /** Scope the match inside another element (e.g. the navigation landmark). */
  within?: Locator;
  /** CSS selector of an iframe to search inside. */
  frame?: string;
  /** Tried in order when the primary candidate has no unique visible match. Each fallback is a complete locator: it does not inherit this locator's within/frame. */
  fallbacks?: Locator[];
}
export type Locator =
  | (LocatorCommon & { role: string; name?: string; exact?: boolean })
  | (LocatorCommon & { label: string; exact?: boolean })
  | (LocatorCommon & { text: string; exact?: boolean })
  | (LocatorCommon & { testId: string })
  | (LocatorCommon & { css: string });

export interface Expect {
  url?: string;
  heading?: string;
  visible?: Locator;
}

/**
 * When a browser step runs; otherwise it is skipped with "condition not met". `visible` and `hidden` look at the element
 * once, without waiting. A variable condition compares the run variable's value with literal text (case and spaces
 * count); a variable that is not set fails the step.
 */
export type StepWhen =
  | { visible: Locator }
  | { hidden: Locator }
  | { var: string; equals: string }
  | { var: string; notEquals: string };

export interface StepBase {
  intent: string;
  optional?: boolean;
  when?: StepWhen;
  expect?: Expect;
  checkpoint?: boolean;
  timeoutMs?: number;
  /**
   * An optional group: the step runs only when the run variable of this name is `true` (it must be `true` or `false`).
   * The steps of one name are one contiguous run of top-level steps. Chosen by the approver on the review page and
   * signed with the steps (Sign Steps' Optional Groups); an import removes it.
   */
  runIf?: string;
  /**
   * Writes the approver allowed this step to send (Sign Steps' Allowed Requests), matched exactly, only while this
   * top-level step runs and until the network is quiet after it, at most 3 per run of the step. An import removes it.
   */
  allow?: AllowedRequest[];
}

/** A write a step may send: method (POST, PUT, PATCH or DELETE), exact host and path, never a query or a wildcard. */
export interface AllowedRequest {
  method: string;
  host: string;
  path: string;
}

/**
 * A write the import's test run blocked (never sent): the top-level step (from 1) that was running, the method, and the
 * masked host and path without the query string.
 */
export interface FoundRequest {
  step: number;
  method: string;
  host: string;
  path: string;
}

export type FieldAttribute = 'text' | 'href' | 'src' | 'title' | 'alt' | 'aria-label';
export interface FieldSpec {
  locator?: Locator;
  pattern?: string;
  /** What to read from the element the locator finds inside the item (default text). href/src become absolute URLs. */
  attribute?: FieldAttribute;
}
export interface ExtractSpec {
  scope: Locator;
  /** Required when there is no idPattern: each match is one row. */
  item?: Locator;
  fields?: Record<string, FieldSpec>;
  /** Optional: when set, rows need an ID matching it, are de-duplicated by ID and carry `id`. */
  idPattern?: string;
  textMode?: 'text' | 'textContent';
}
export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
export interface SignInSpec {
  username: Locator;
  /**
   * A two-page (identity-first) sign-in: the button that moves from the username page to the password page. The
   * password field is looked up only after it is clicked, and every login-page check is re-run on the second page.
   */
  next?: Locator;
  password: Locator;
  submit: Locator;
  totp?: {
    field: Locator;
    submit: Locator;
    /**
     * Where the code comes from. 'seed' (default): generated from the Site Login's TOTP secret. 'workflow': asked of the
     * run's codeProvider (in n8n, a sub-workflow) once the code field shows; no TOTP secret is needed.
     */
    source?: 'seed' | 'workflow';
    /**
     * Pages between the password and the code field (a factor choice, "Send me the code"): after the password is
     * submitted, each locator is clicked in order, each only if it shows before the code field does (waiting up to the
     * step timeout), until the code field shows. A locator that never shows is skipped. With via, the code field must
     * show within the step timeout after the last click, or the step fails. With source 'workflow', the retry after a
     * rejected code clicks the last locator again when the code page shows it (a code sent anew).
     */
    via?: Locator[];
    /** Checkboxes ticked after the code is typed and before its submit (e.g. "Trust this browser"). Each must be on the page. */
    check?: Locator[];
  };
  /**
   * A site that forces a new password at sign-in: once the sign-in (and its code) is done, when `detect` shows, the
   * step clicks `via` (when given) until the change form shows, types the Site Login password into `current` (when the
   * form has one), the variable's value into each `new` field, and clicks `submit`. With `signInAgain`, it then signs in
   * once more with the new password when the site shows its sign-in page again.
   * The change page must be a declared login page. `value` follows the rule of a secret fill: exactly one {{var.name}},
   * masked from the start of the run, signed steps only. No variable is allowed in the locators.
   */
  changePassword?: ChangePasswordSpec;
}

/** signIn.changePassword: the change page's marker, its fields and button, and the variable that holds the new password. */
export interface ChangePasswordSpec {
  detect: Locator;
  /**
   * A change form behind a link or button ("Modify password"): once `detect` shows, each locator is clicked in order,
   * each only if it shows before the first `new` field does (waiting up to the step timeout), until that field shows. A
   * locator that never shows is skipped. With via, the first `new` field marks the change page: the change counts as
   * done once it is gone, and as refused when the site sends it back.
   */
  via?: Locator[];
  /**
   * Sign in again with the new password when the site asks for it after the change: its `via` buttons or links (a
   * "Continue" on the confirmation page) are clicked in order, each only if it shows, until the username field (or
   * the password field) shows on a declared login page; then the step signs in as before with the new password, and
   * its code when the step has `totp`. When the run leaves the login pages instead, nothing more is typed.
   */
  signInAgain?: { via?: Locator[] };
  /** The current-password field; absent for a form that asks only for the new password. */
  current?: Locator;
  /** One or two fields (the new password and its confirmation). */
  new: Locator[];
  submit: Locator;
  value: string;
}

/** What a run tells the code provider when it asks for a one-time code. */
export interface CodeRequest {
  /**
   * When the run made the site send the code (ISO 8601): stamped right before the first totp.via click, or right before
   * the password submit when no via button was clicked, so it is no later than the click that sent the code. The retry
   * after a rejected code clicks the last via button again when the code page shows it, and sends a new value stamped
   * right before that click; otherwise it sends the same value (the run requests no new code then).
   */
  requestedAt: string;
}
/**
 * Supplies the one-time code for a signIn whose totp.source is 'workflow'. Resolves to 6 to 10 digits (spaces allowed,
 * they are removed). Its error message is shown in the run's failure, so it must never contain the code.
 */
export type CodeProvider = (req: CodeRequest) => Promise<string>;
/** How long a run waits for the code provider by default. */
export const DEFAULT_CODE_TIMEOUT_MS = 120_000;
/** The longest a browser step's own timeoutMs may be. A desktop step stays capped at 120 000 ms. */
export const MAX_STEP_TIMEOUT_MS = 300_000;
export interface SubmitTarget {
  path: string;
  host?: string;
  method?: string;
}

export type Step = StepBase &
  (
    | { goto: string; waitUntil?: WaitUntil }
    | { signIn: SignInSpec }
    /** `modifiers`: keys held during the click (Ctrl+click adds an item to a selection). */
    | { click: Locator; modifiers?: ClickModifier[] }
    /**
     * `secret: true` is the only way fill may type into a password input: `value` must then be exactly one {{var.name}}
     * template, the rendered value is masked in everything the run shows, and only signed steps may use it.
     */
    | { fill: { field: Locator; value: string; secret?: boolean } }
    /** A string array selects exactly those options of a multi-select and clears the others. */
    | { select: { field: Locator; value: string | string[] } }
    | { check: { field: Locator; checked?: boolean } }
    | { clickAll: { target: Locator; max: number } }
    | {
        waitFor: {
          target?: Locator;
          state?: 'visible' | 'hidden' | 'attached';
          hasText?: string;
          minCount?: number;
          response?: { urlContains: string };
        };
      }
    | { paginate: { next: Locator; until: 'absent' | 'disabled'; max: number; nextWaitMs?: number; each: Step[] } }
    | { extract: ExtractSpec }
    | { submit: SubmitTarget & { button: Locator } }
    | { download: { trigger: Locator; via?: SubmitTarget; maxBytes?: number; mime?: string[]; check?: FileCheck } }
    | { popup: { trigger: Locator } }
    | { detect: { name: string; checks: Record<string, Locator>; require?: string } }
    | { screenshot: { capture: 'full' | 'viewport' | 'element'; element?: Locator } }
    | { pdf: { paper?: 'A4' | 'Letter'; background?: boolean } }
    | { read: { what: 'text' | 'html' | 'title' | 'url' } }
    | { extractTable: { table: Locator; idPattern?: string } }
    /**
     * One key chord (steps/browser-keys.ts: Enter, Tab, Escape, arrows and the like, never one that types a character),
     * sent to `target` or, without one, to the element that has the focus. Refused on a password input.
     */
    | { press: { key: string; target?: Locator } }
    | { hover: Locator }
  );
/** A key held during a click. */
export type ClickModifier = 'Ctrl' | 'Shift' | 'Alt';

export const STEP_VERBS = [
  'goto', 'signIn', 'click', 'fill', 'select', 'check', 'clickAll', 'waitFor',
  'paginate', 'extract', 'submit', 'download', 'popup', 'detect',
  'screenshot', 'pdf', 'read', 'extractTable', 'press', 'hover',
] as const;
export type StepVerb = (typeof STEP_VERBS)[number];

export interface Interrupt {
  target: Locator;
  click: Locator;
}
export interface Script {
  /** Absent or "browser": a desktop step set is a DesktopScript, which parseScript refuses. */
  surface?: 'browser';
  name?: string;
  version?: number;
  /** Always set after parseScript: the document's startUrl, else its first absolute goto, else the default. */
  startUrl: string;
  interrupts?: Interrupt[];
  steps: Step[];
}

/** Security configuration: from the Site Login credential, or derived from the URL by the node's policyFor. */
export interface PortalPolicy {
  startUrl: string;
  navHosts: string[];
  /** Hosts sub-resources may load from, or '*' for any http(s) host: reads only, never private addresses, ignored in Local Browser mode. */
  subresourceHosts: string[] | '*';
  /** Hosts that sub-frames (iframes) may load from and talk to, e.g. a CAPTCHA widget. Never navigation or goto targets. */
  frameHosts?: string[];
  login: { host: string; path: string }[];
  /** Forms the steps may post: each passes only while the submit or download step that declares it runs (Session.armSubmit). */
  allowedSubmits: { host: string; path: string; method: string }[];
  /** POSTs that only read (Site Login 'Requests That Only Read'): admitted in every run, never counted as writes; `*` in `path` matches within one segment. */
  readPosts?: { host: string; path: string }[];
  /** Sub-frame writes between frame hosts (e.g. a CAPTCHA widget). Default true; false (noWritePolicy) leaves only declared login POSTs. */
  frameHostWrites?: boolean;
  /** 'fatal' (default): a disallowed write ends the run. 'block': sub-resource writes are aborted and logged in blockedRequests. */
  writeMode?: 'fatal' | 'block';
  /** Admit private addresses (loopback, RFC 1918, …) for navigation hosts only. Default false. */
  allowPrivateNetwork?: boolean;
  /**
   * When set, allowPrivateNetwork admits private addresses only for these hosts (and only those that are navigation
   * hosts too): the hosts a person named, as a try sets it (import/try.ts). Unset: every navigation host.
   */
  privateHosts?: string[];
  /**
   * Fill and Submit only: while the click at top-level step `step` runs, up to `maxPosts` (3) main-frame POST requests to
   * `hosts` pass the write rules. Never present in agent or prove sessions (noWritePolicy drops it).
   */
  writeWindow?: { step: number; maxPosts: 3; hosts: string[] };
  /** Run Steps without a Site Login: declared submit / download.via targets on a navigation host become allowedSubmits (effectivePolicy). */
  submitsFromSteps?: boolean;
  /**
   * Agent and prove sessions only (noWritePolicy): a main-frame navigation whose decoded path or query names a
   * destructive action (policy/destructive.ts) is a fatal violation. The start URL and the login pages are exempt.
   */
  refuseDestructiveNavigation?: boolean;
  /**
   * With a Site Login: a step's signed `allow` entries pass only when the Site Login's Forms It May Submit lists them too
   * (its Approvers May Allow Requests off). Absent or false: they pass on its navigation hosts without that list.
   */
  signedRequestsNeedForms?: boolean;
  /**
   * The import's test run only (lane/draft.ts and adoptDraft's proof; runTask drops it for every other caller): a write
   * the policy blocks from the steps' own page (a navigation host, the main frame or a navigation-host frame) is never
   * sent, is recorded as a FoundRequest, and only a write that would navigate the main frame ends the run.
   */
  learnWrites?: boolean;
}
/** A blocked or allowed write, as reported to the user. Host and path are masked; no query string. */
export interface RequestRecord {
  method: string;
  host: string;
  path: string;
}
export interface PortalSecrets {
  username: string;
  password: string;
  totpSecret?: string;
}

/** Row checks, run only after an extract step. Each check runs only when configured. */
export interface OutputSpec {
  idPattern?: string;
  requiredFields?: string[];
  totalPattern?: string;
  /** Case-insensitive regex for the page's own "nothing here" text. Zero rows pass only when evidence matches it. */
  emptyPattern?: string;
}

/** One extracted row. `id` is present only when an ID Pattern is set. */
export type Row = Record<string, string>;
export const MAX_ROWS = 10_000;
/** The page a run ended on: final URL (masked, query kept), title (masked) and the main document's HTTP status. */
export interface PageInfo {
  url: string;
  title: string;
  status: number | null;
}
export interface Evidence {
  url: string;
  text: string;
}
/** What a download step requires of the file it receives; a miss is drift. Part of the signed step document. */
export interface FileCheck { name?: string; minBytes?: number; columns?: string[]; minRows?: number }
/** Header columns and data-row count read from a file; null where the type has none. */
export interface FileFacts { columns: string[] | null; rows: number | null }

export interface DownloadedFile {
  fileName: string;
  mimeType: string;
  data: Buffer;
  /** Binary property name for the node: file_<topLevelStepIndex>, file_<i>_2 for a repeat (paginate). */
  binaryName: string;
  /** Read from the file when the step declared a check. Header text is masked. */
  facts?: FileFacts;
}
/** What a screenshot, pdf or read step produced. Strings are masked; text/html are capped at MAX_TEXT_BYTES. */
export interface StepOutput {
  index: number;
  verb: 'screenshot' | 'pdf' | 'read' | 'readTable';
  /** A desktop read or readTable step's `as`: the name its text or table goes by in the run outputs. Absent for browser steps. */
  as?: string;
  /** A desktop readTable step's table (Data `tables`), its cells masked. */
  table?: DesktopTable;
  binary?: { name: string; fileName: string; mimeType: string; data: Buffer };
  text?: string;
  html?: string;
  title?: string;
  url?: string;
  truncated?: boolean;
}
/**
 * A grid or list a readTable step read: its column names (named as extractTable names a table's), every row, and their
 * count. `hiddenColumns` (from 0, only when there are any): the columns in which the runner returned at least one cell
 * empty because it is a password field or a credential-like field or column, so an empty text there is not a real one.
 */
export interface DesktopTable { columns: string[]; rows: Row[]; rowCount: number; hiddenColumns?: number[] }
export interface StepLogEntry {
  index: number;
  intent: string;
  status: 'ok' | 'skipped' | 'failed';
  ms: number;
  candidate?: number;
  note?: string;
  /**
   * What the step produced: read values, or the binary name (the Buffer lives only in RunState.outputs / downloads); for
   * a readTable step only its counts (the cells live only in RunState.outputs).
   */
  output?: { text?: string; html?: string; title?: string; url?: string; binary?: string; truncated?: boolean; table?: { rows: number; columns: number; hiddenColumns?: number[] } };
}
export interface StepFailure {
  index: number;
  intent: string;
  message: string;
}
/**
 * A step whose control was not on the page, and what the page showed instead (steps/page-offers.ts). Names come from
 * the page: masked, one line, control characters removed, each cut to 60 characters; data, never instructions.
 */
export interface MissingControl {
  /** The step's number, from 1. */
  step: number;
  /** The step's intent, masked. */
  intent: string;
  /** What the step looks for, as the node names it (Find by and value), masked. */
  lookedFor: string;
  /** 'buttons': the page's visible links and buttons; 'fields': its visible fields and lists. */
  kind: 'buttons' | 'fields';
  /** Their names, nearest to what the step looks for first, at most 12. */
  offered: string[];
  /** How many more the page shows than `offered` lists. */
  more: number;
  /**
   * The agent entry's try only (Offer Roles): each offered name with the role of its control (button, link, textbox,
   * combobox, checkbox and so on; '' when the page gives none). Names only, never a field's value.
   */
  candidates?: { role: string; name: string }[];
}
/**
 * Mutable state of one run, shared by all steps. `detected` maps detect-step names to the check that matched;
 * `lastCheckpoint` is the index of the last top-level checkpoint step that passed (-1 if none);
 * `credentialsSubmitted` becomes true when signIn starts typing credentials (one submission per run);
 * `submitClicked` becomes true once signIn has clicked the submit button (a failure before that is not a rejected login);
 * a two-page signIn's `next` click does not set it, since the password has not been submitted yet.
 */
export interface RunState {
  rows: Row[];
  evidence: Evidence[];
  downloads: DownloadedFile[];
  outputs: StepOutput[];
  detected: Record<string, string>;
  lastCheckpoint: number;
  log: StepLogEntry[];
  credentialsSubmitted: boolean;
  submitClicked: boolean;
  /** True once an extract (or extractTable) step ran: only then are rows verified. */
  extractRan: boolean;
  /** Field names read from an attribute (href, src, title, alt, aria-label): DOM values, never in the text evidence. */
  attributeFields: string[];
  /** True once a write left the browser: a window POST, a submit click or a download through a form. */
  submitted: boolean;
  /** True once signIn.changePassword submitted the change form and the change page went away. */
  passwordChanged?: boolean;
  /** True once signIn.changePassword started typing into the change form (set before the first keystroke). */
  passwordChangeStarted?: boolean;
  /**
   * Set when the top-level download step `index` clicked its trigger (no `via`) but no download came: the click still
   * happened (it may have opened a format dialog). A repair that resumes from that step replays the click (compile
   * keepTriggerClick). Cleared when the next top-level step starts and when a download arrives.
   */
  clickedTrigger?: { index: number };
}
export type StepsResult =
  | { ok: true; state: RunState }
  /** `missing`: the failed step's control was not found (ControlNotFound): its rendered locator. Top-level browser steps only. */
  | { ok: false; state: RunState; failure: StepFailure; missing?: Locator };

/** fatal=true violations end the run as policy_violation; non-fatal ones were blocked and logged. */
export interface Violation {
  kind: 'host' | 'write' | 'websocket' | 'signin' | 'private' | 'secret';
  url: string;
  /** The host the violation is about (private-address and off-list violations). */
  host?: string;
  method?: string;
  fatal: boolean;
}

export type ErrorCode =
  | 'login_failed' | 'account_locked' | 'auth_blocked' | 'site_down' | 'browser_unavailable'
  | 'drift_detected' | 'not_found' | 'incomplete' | 'script_untrusted' | 'policy_violation'
  | 'locked_out' | 'busy'
  /** signIn.changePassword submitted a new password and the site still showed its change page. */
  | 'password_change_failed'
  /** Desktop runs: the desktop runner could not be reached, refused the token or certificate, or its desktop is locked or signed out. */
  | 'runner_unavailable'
  /** One Session for All Items: the session stopped before this item, so none of its steps ran. */
  | 'not_started';

export interface BrowserEndpoint {
  mode: 'local' | 'playwright' | 'cdp';
  wsUrl?: string;
  token?: string;
  headless?: boolean;
  /** Private Network Endpoint: allow plain ws:// to a private-network host, only together with a token. */
  privateNetwork?: boolean;
  /** Slow Motion: milliseconds Playwright waits before each browser action, to watch a run in a live view. 0 or absent: off. */
  slowMo?: number;
  /**
   * Browser Server mode only: how long to wait for a free session while the browser service's gate answers 503 busy or
   * draining, in milliseconds. Absent: SESSION_WAIT_MS (60 s). 0: one attempt, no waiting. The wait comes before the run's
   * budget, which starts once the session is granted (openLaneRuntime). Still busy or draining at the end: the code
   * busy, cause no_free_session.
   */
  sessionWaitMs?: number;
  /**
   * Browser Server mode with a wss:// URL only: the SHA-256 fingerprint of the server's certificate (64 hexadecimal
   * characters, colons optional). When set, the certificate is trusted by this fingerprint instead of by its chain and
   * name (a self-signed certificate), and no request and no token is sent to a server that presents another one. The
   * TLS handshake is sent to it, with the URL's host name when the URL has a name.
   * Not covered: if the pinned server answers the WebSocket upgrade with a redirect to another host, Playwright
   * follows it on a connection of its own, without the Authorization header, and that connection is not checked
   * against the fingerprint. A redirect back to the loopback address the engine connects through is closed there, so
   * the connect fails.
   */
  fingerprint?: string;
  /**
   * Browser Server mode only: the SHA-256 of the instance policy the node runs under (64 lowercase hex digits), sent as
   * X-RPA-Policy-Hash beside the token. A browser service whose gate requires a policy (BROWSER_GATE_REQUIRE_POLICY)
   * refuses a session without it. It is declared, not verified, and it is not a secret: it authenticates nobody (the
   * token and TLS do). Never sent in CDP mode.
   */
  policyHash?: string;
}

// Desktop step sets (`surface: "desktop"`): they drive a Windows app through the desktop runner (desktop/), never a browser.

/** Which window a target is in. Every given field must match; `exe` is the file name, case-insensitive. */
export interface WindowSel { exe?: string; title?: string; titlePattern?: string; automationId?: string; className?: string }
/**
 * A row of the grid the conditions before it found, named by one column's value: the one row whose cell in `column`
 * (a header text, or a column index from 0) holds exactly `equals` (ordinal, as a readTable returns the cell's text;
 * may hold {{var.name}}). `cell` (a header text or an index) targets that row's cell in that column instead of the row.
 */
export interface UiaRowCond { column: string | number; equals: string; cell?: string | number }
/**
 * One UI Automation condition. `index` picks among siblings that match the rest (0-based). `row` stands alone in its
 * condition (no other key): see UiaRowCond.
 */
export interface UiaCond { controlType?: string; automationId?: string; name?: string; className?: string; index?: number; row?: UiaRowCond }
/** A UI Automation target: `path` is matched as descendants in order, each condition below the previous match. */
export interface UiaTarget { window?: WindowSel; path: UiaCond[] }
/** A desktop locator: a primary UI Automation target and up to five fallbacks, tried in order like a browser locator's. */
export interface DesktopLocator { uia: UiaTarget; fallbacks?: { uia: UiaTarget }[] }
/** The app a desktop step set launches. */
export interface DesktopApp { exe: string; args?: string[] }

export interface DesktopStepBase {
  intent: string;
  optional?: boolean;
  when?: { visible: DesktopLocator };
  expect?: { visible?: DesktopLocator };
  checkpoint?: boolean;
  timeoutMs?: number;
  /**
   * The owner declares this step a write (signed with the steps): the runner then accepts it on a declared write
   * control or a gated key. Only on click, doubleClick, fill, select, check and key.
   */
  write?: boolean;
}
export type DesktopStep = DesktopStepBase &
  (
    | { click: DesktopLocator }
    /** A double click on the element (the runner action doubleClick): a list row that opens on a double click. */
    | { doubleClick: DesktopLocator }
    /** `value` may hold {{$exportDir}}, the run's export directory, filled in by the runner. */
    | { fill: { field: DesktopLocator; value: string } }
    | { select: { field: DesktopLocator; option: string } }
    | { check: { field: DesktopLocator; checked?: boolean } }
    | { waitFor: { target: DesktopLocator; state?: 'visible' | 'hidden' } }
    /**
     * The element's text, or with `clipboard: true` (no target) the clipboard's text through the runner's policy-gated
     * clipboard.read, for an app whose value is only available through a Copy button. Either way the text goes to the run
     * outputs under `as`; a clipboard value is masked everywhere else (log, messages, views).
     */
    | { read: DesktopRead }
    /**
     * Every row of a grid or list (a virtualized one too, which the runner scrolls) into the run outputs under `as`:
     * its columns and rows. More rows than `maxRows` (default 5000, at most 10000), more than 200 columns or more than
     * 8 MiB of cell text fail the step: it never returns part of a list.
     */
    | { readTable: DesktopReadTable }
    | { key: { key: string; target?: DesktopLocator } }
    | { expectFile: { pattern: string; check?: FileCheck; maxBytes?: number; mime?: string[] } }
  );

/** A desktop read: an element's text, or the clipboard's (see DesktopStep). */
export type DesktopRead = { target: DesktopLocator; as: string } | { clipboard: true; as: string };
/** A desktop table read: the grid or list `target` names, every row of it (see DesktopStep). */
export interface DesktopReadTable { target: DesktopLocator; as: string; maxRows?: number }

export const DESKTOP_VERBS = ['click', 'doubleClick', 'fill', 'select', 'check', 'waitFor', 'read', 'readTable', 'key', 'expectFile'] as const;
export type DesktopVerb = (typeof DESKTOP_VERBS)[number];

export interface DesktopScript {
  surface: 'desktop';
  name?: string;
  version?: number;
  app: DesktopApp;
  steps: DesktopStep[];
}
