# Desktop support

Which desktop technologies the RPA desktop runner is tested against, and what a bot can and cannot do with their
controls. The runner drives an app through Windows UI Automation, so what works depends on what the app's UI framework
exposes through it. The rows use the step verbs of [Steps](steps.md#desktop-steps): `fill`, `select`, `check`,
`waitFor`, `read`, `readTable`, `key`, `click`.

A row says **Works**, **Partly** (read the note) or **Does not work**. A step that reports success without making the
change is **Does not work**: the run goes on with a wrong value. Where a runner defect is the cause, its issue is named,
and the row changes when the issue is fixed.

**Contents:** [Technologies](#technologies) · [Not supported](#not-supported) · [How it is tested](#how-it-is-tested) ·
[What a step checks](#what-a-step-checks) · [WPF](#wpf) ·
[WebView2](#webview2) · [Rows and grids](#rows-and-grids) · [Dates](#dates) · [Keys](#keys) · [Measured with](#measured-with)

## Technologies

| Technology | Status | Tested with |
| --- | --- | --- |
| WinForms | Verified | The ERP Demo app, in the `desktop` workflow ([how it is described](../../desktop/README.md)) |
| Win32 (standard dialogs, menus, list view) | Verified | The ERP Demo app's menus and file dialogs, and its vendor list (`--vendors`) |
| WPF | Verified, with the gaps below | The WPF Demo app (`desktop/samples/wpf-demo`) |
| WebView2 (a web page in a window) | Verified, with the gaps below | The WebView2 Demo app (`desktop/samples/webview2-demo`) |

The `desktop` workflow runs for pull requests and pushes to `main` that change the desktop code or the engine files its
`paths` list, every night, and on demand.

## Not supported

The runner finds and drives controls only through UI Automation, and no step reads the screen as a picture. So these
do not work:

- **Drag and drop.** There is no drag step, nor hover, right-click or scroll ([Steps](steps.md#desktop-steps), "Not
  there yet").
- **On-screen text recognition.** No step reads text from pixels. Text an app draws without telling UI Automation
  (inside an image, or in a control drawn by hand) cannot be found or read.
- **Remote displays** (Citrix, an app published over Remote Desktop). The machine shows a picture of the remote app,
  with none of its controls in UI Automation. The runner must run on the machine where the app itself runs.
- **Java Swing and AWT apps.** They show their controls through the Java Access Bridge, which the runner does not use;
  through UI Automation only their window is there.
- **SAP GUI for Windows.** The runner does not use SAP GUI Scripting, the interface SAP GUI for Windows offers for
  automation, and it is not tested with SAP GUI.
- **Attended bots in a person's session.** The runner drives the desktop of the bot user, an account of its own: the
  installer refuses an administrator as the bot user, and with nobody signed in, runs are refused while someone is
  signed in as the bot user ([Windows guide](../install/windows.md#4-signing-in)).
- **Unattended sign-in on Windows 10 and 11**, and so RPA Control on them. They run bots with automatic sign-in
  (`-AutoSignIn`), which keeps the bot user signed in and the desktop unlocked, or with a person who signs the bot user
  in ([Windows guide](../install/windows.md#1-before-you-start)). Windows 10 and 11 themselves were not tested.

## How it is tested

The workflow builds the sample apps with the rest of the solution, starts the published runner on a hosted
`windows-latest` machine (an interactive, unlocked desktop) with a policy that allows only the sample apps, and drives
each app through the runner's protocol: sign in, search, read the grid, click a row, fill a form, check and uncheck,
set a date, click **Save** with `write: true`, and read back the JSON file the app wrote into the run's export folder.

Those steps must pass. Every other thing the scenario tries on a control is a probe with a verdict, `works` or `does not
work`, decided from what the probe observed (for example, a read compared with the value a user expects). A table in
the scenario lists the verdict each probe must have, with the issue number for a known defect, and the run fails when
a verdict differs from it in either direction. So a row below that says "Works" is backed by a step or by a probe whose
verdict CI pins. The findings, the scenario's output, snapshots and screenshots are kept in the `desktop-samples`
artifact of each run.

Both samples have a grid or table of several hundred rows (the WPF `DataGrid` has 500 and virtualizes its rows, the web
table has 300), a form with text boxes, a combo box, a check box and a date field, and a **Save** button. The WebView2
sample needs the Evergreen WebView2 Runtime, which the hosted image carries; the runner's policy must list
`msedgewebview2.exe` under `helperProcesses` ([Windows guide](../install/windows.md#8-allow-your-own-app)).

## What a step checks

Many controls apply a change a moment after they are asked (a web page in WebView2 always does). So each of these steps
reads the control back, waiting a short, fixed time for the change to show, and succeeds only when it shows what the step
asked for. Otherwise, at the end of the step's timeout, it fails `drift_detected` (the runner's `timeout`) with a sentence
that says what the control shows, and AI repair does not try it (the control was found).

| Step | Succeeds when | Fails with, for example |
| --- | --- | --- |
| `check`, `check` with `checked: false` | The box shows exactly checked or unchecked (indeterminate is neither). A toggle that does not show within 2 seconds is followed by one click on the box, as a person would. | `the check box shows unchecked, not checked, after 2 attempts to change it` |
| `fill` | The field holds what was typed, allowing for its own formatting: line ends, surrounding spaces, letter case, a mask's separators, a number (`03` shows as `3`) or a date (`2026-03-15` shows as `3/15/2026`). A password field is never read back: it must show as many characters as were typed (the dots a web page or a WPF PasswordBox draws, a Win32 edit's text length); one that shows no count, or a count that does not follow the typing (not 0 while empty, or its own number of dots), succeeds once every character went to it. | `the field holds only the first 8 characters of the 12 typed`; for a password field only `the password field did not take the typed text`. The message never holds the field's text or what was typed: a `read` step shows the field. |
| `select` | The combo box or list shows the item selected. The list is closed again afterwards. | `the list has no item with the requested name`, `the item was chosen, and the control still shows another selection` |
| `click` on a menu that opens a submenu | The menu shows open. A click on a menu that is already open leaves it open: two clicks on the same menu no longer close it again. | `the menu did not open` |

`read` returns what a control holds, never its label in its place:

- a check box, radio button or toggle button: `on`, `off` or `indeterminate`;
- a combo box or list: the selected item's text (several joined by `, `; none: an empty text);
- a slider or spinner: its number;
- a text field: its text, an empty text when it is empty. A field made of parts (a WebView2 date field) gives its value only
  when its parts show the same date; otherwise, after a short wait, the step fails `drift_detected` with
  `the field's value and its parts disagree, so the value was not returned`, and a snapshot leaves the value out;
- a label, a cell, a button: its text. A control that shows nothing to read fails the step.

Bots made before 0.3 that read a check box got its label, and a WPF combo box an empty text: they now get `on`, `off`
or `indeterminate` and the selected item, and a step that reported a success it did not have now fails.

## WPF

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WPF | Controls found by `AutomationId` | Works | A control's `x:Name` is its `AutomationId`. Windows are found by title. |
| WPF | `TextBox`, `PasswordBox`: `fill` | Works | A password field's value is hidden in snapshots. |
| WPF | `Button`: `click` | Works | A **Save** button the policy lists as a write control needs `write: true`. |
| WPF | `ComboBox`: `select` an item by its text | Works | |
| WPF | `ComboBox`: `read` the selection | Works | `read` returns the selected item's text. |
| WPF | `CheckBox`: `check`, uncheck | Works | A `read` right after `check` returns `on`, and right after uncheck `off`. The saved file shows the state. |
| WPF | `CheckBox`: `read` whether it is checked | Works | `read` returns `on` for a checked box and `off` for an unchecked one. |
| WPF | `DatePicker`: `fill` a date | Works | Fill `2026-03-15`; see [Dates](#dates). |
| WPF | A picture of the window (`look`, for AI repair and failure evidence) | Works | After the test's steps, the runner sent the window's picture with the controls it must cover filled in black and its controls numbered. |
| WPF | `DataGrid`: `click` a row | Works | When the row's text is unique; see [Rows and grids](#rows-and-grids). |
| WPF | `DataGrid`: see all rows | Does not work | A virtualizing grid exists for UI Automation only where it shows: 12 of 100 matching rows in the test. A locator sees only those; a `readTable` step reads every row (last row of this table). |
| WPF | `DataGrid`: `read` a cell by its own text | Does not work | The row, its cell and the cell's text share one name, so the target is `not_unique`. |
| WPF | `DataGrid`: `read` the Company cell of a row | Works | Found as the row, then its `Text` with the cell's text, or as the row, then its third `Custom` cell with an `index`. |
| WPF | `DataGrid`: reach a row that is scrolled out | Does not work | By a locator, the row is `not_found`: a step document cannot scroll or loop today. A row target reaches it by a column's value ([Rows and grids](#rows-and-grids)), or narrow the grid with the app's own search or filter until the row shows. |
| WPF | `DataGrid`: `readTable`, every row | Works | All 500 rows of the virtualizing grid, in order, with the column headers; the scroll position is put back. With `maxRows: 100` the step fails at the limit and says the grid has 500 rows. |

## WebView2

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WebView2 | The page's accessibility tree | Works | The tree is built when a client first asks for it, which takes several seconds: give the first step a timeout of 60 seconds. |
| WebView2 | Inputs found by `id` | Works | An element's HTML `id` is its `AutomationId`. |
| WebView2 | Text input and password input: `fill` | Works | A password input's value is hidden in snapshots. |
| WebView2 | Text on the page (`span`, `div`) | Partly | It has no `AutomationId`: it is found by `controlType: "Text"` and its text, so `waitFor` and `read` work for a text the bot knows. A value it does not know belongs in an `input`. |
| WebView2 | `<select>`: `select` an item | Works | The step waits for the list's items after it opened it, and succeeds once the `<select>` shows the item. |
| WebView2 | `<select>`: `read` the selection | Works | `read` returns the selected option's text. |
| WebView2 | `<input type="checkbox">`: `check`, uncheck | Works | The page applies a change a moment after it is asked: the step waits for the box to show it, and succeeds only then. |
| WebView2 | `<input type="checkbox">`: `read` whether it is checked | Works | `read` returns `on` or `off`. |
| WebView2 | `<input type="date">`: `fill` | Works | Fill the digits in the order the field shows its parts, `03152026` for month, day and year with US English, or fill each part, a `Spinner` inside the field (`Month <label>`, `Day <label>`, `Year <label>`). The typing starts in the field's first part. Filled by parts, each step confirms its own part. The whole field's value as UI Automation gives it does not follow digits typed into its parts ([#247](https://github.com/jb-n8n/n8n-nodes-rpa/issues/247)), so a `read` of the whole field after its parts were filled fails, saying the field's value and its parts disagree, instead of returning the date it held before. Rely on each part's `fill`, or on what the app saved. The field reads back as `2026-03-15`, and as an empty text when it is empty. A `fill` with an empty value does not empty it: the page keeps its date, and the step fails saying the field still holds 10 characters. |
| WebView2 | A picture of the window (`look`, for AI repair and failure evidence) | Does not work | After the test's steps on the page, the runner sent no picture: a control it must cover was reported outside the window, and it sends no picture rather than one it could not cover. AI repair and failure evidence then get the window's controls as text, and `details.noPicture` says why ([Failure evidence of a desktop run](errors.md#failure-evidence-of-a-desktop-run)). |
| WebView2 | Table: `click` a row | Works | By a cell's text or by the row's `id`. |
| WebView2 | Table: `read` a cell of a row | Works | The row by its `id`, then the cell by its text or by its position (`index`). |
| WebView2 | Table: see all rows | Does not work | Only the rows in view are in the tree: 8 of 60 matching rows in the test. A locator sees only those; a `readTable` step reads every row (last row of this table). |
| WebView2 | Table: reach a row that is scrolled out | Does not work | By a locator, the row is `not_found`. A row target reaches it by a column's value ([Rows and grids](#rows-and-grids)), or narrow the table with the page's own search until the row shows. |
| WebView2 | Table: `readTable`, every row | Works | All 300 rows, with the header row as the column names. A web grid that leaves rows out of the page while they are out of view must number its rows with `aria-rowindex`, or the step fails. |

## Rows and grids

`readTable` reads every row of a grid, a table or a list in details view, from the first row down, into the run's Data
under `tables.<as>` ([Steps](steps.md#desktop-steps)). It reads through UI Automation's Grid, Table, GridItem and
Scroll patterns only: it sends no input, selects and focuses nothing, and puts the scroll position back.

A row target (`{ "row": { "column", "equals", "cell"? } }` in a `click`, `doubleClick`, `fill`, `check` or `read`
target, [Steps](steps.md#desktop-steps)) finds its row the same way: it reads the list whole, then acts on the one row
whose cell in `column` holds `equals`. Each app below is launched with `--pin-column` for these rows, which adds a PIN
column of made-up values, so the refusal of a hidden column is tested on the real control.

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WinForms | `DataGridView`: `readTable` | Works | The ERP Demo's line items, with the column headers, as the cells' values. With `maxRows: 5` the step fails at the limit. |
| Win32 | List view in details view: `readTable` | Works | The ERP Demo's 300 vendors (`ErpDemo.exe --vendors`), with the column headers. With `maxRows: 100` the step fails at the limit and says the list has 300 rows. |
| WPF | `DataGrid`: `readTable` | Works | See [WPF](#wpf). |
| WebView2 | Table: `readTable` | Works | See [WebView2](#webview2). |
| WinForms | `DataGridView`: a row target | Works | The ERP Demo's 12 line items: the row by its Document, its Vendor cell read, and a click on its Document cell selects that row. No row, several rows (with their count) and the PIN column are refused with the runner's sentences. Measured: 126 ms to find the row among 12 and read its cell. |
| Win32 | List view in details view: a row target | Works | The 300 vendors: the row by its Vendor, its City cell read; the same refusals. Measured: 958 ms for the row where Vendor is V-0250 (a `readTable` of the same list: 889 ms). |
| WPF | `DataGrid`: a row target | Works | The 500 customers, rows virtualized: the row where Id is 499, its Name cell read; a click on a row selects it; the same refusals. Measured: 9,935 ms for the row where Id is 499 (a `readTable` of the same grid: 9,970 ms). |
| WebView2 | Table: a row target | Works | The 300 customers: the row where Id is 299, its Name cell read; a click on a row selects it; the same refusals. Measured: 1,021 ms for the row where Id is 299 (a `readTable` of the same table: 1,011 ms). |

- A row is known by its place in the list (UI Automation's GridItem row), never by its text, so two rows with the same
  text are both kept. A control that does not number its rows fails the step `drift_detected`. A web grid that shows
  only part of its rows needs `aria-rowindex` on them.
- A cell of a password field, or of a credential-like field or column (a column headed Password, PIN, Token or API
  key), comes back empty, and `hiddenColumns` names its column. A cell whose own text reads like a credential word is
  such a field too, where UI Automation names a cell by its text (a list view or a web table does).
- A list that changes while it is read (a row added, removed or changed, or a gap between two pages) is read again from
  the top until the step's timeout; then the step fails `drift_detected` with `the list changed while it was read`.
- The table comes back whole or the step fails, `incomplete`, with a sentence that starts `limit:`: more rows than
  `maxRows` (default 5,000, at most 10,000), more than 200 columns, or more than 8 MiB of cell text. The sentence says
  how many rows the list states when it states a count, and the two ways out: raise `maxRows`, or narrow the list with
  the app's own search or filter first. `optional: true` does not skip it.
- Without a row target, a row is found by its text. "Click a row" works only when the row's item has a text of its own
  that is unique: a WPF row is named by the item's `ToString`, which many apps do not override (every row then has the
  same name). Such a locator's uniqueness is judged among the rows in view: a key that occurs twice, with one copy
  scrolled away, looks unique, and an `index` counts only the rows in view.
- A row target judges uniqueness over the whole list. It reads every row as `readTable` does (the same limits and the
  same "the list changed" rule, at most 5,000 rows), so it takes about as long as a `readTable` of that list; then it
  brings the row on screen (UI Automation's ScrollItem, else a scroll from the top) and checks that the row still shows
  the text it was found with. A row it acts on stays on screen; after a failure the scroll position is put back.
- The times in the table come from one run of the `desktop` workflow on a GitHub-hosted Windows runner (2026-12-03),
  each the time of one step, from the request to the cell's text: measurements of that run, not promises for another
  machine or app. A row target reads the whole list wherever the row is, so its time grows with the list, not with the
  row's place. A WPF grid is the slow case: about 20 ms a row there, so a long list takes many seconds (500 rows took
  almost 10 seconds), where the list view and the web table took about 3 ms a row. Narrow the list with the app's own
  search or filter first, as for `readTable`, and give a row step on a long WPF grid a `timeoutMs` that covers the read.
- The lookup stops at the step's `timeoutMs`, checked before each view of rows it reads, and at a cancelled run; out of
  time, the step fails `drift_detected` with `the list was not read whole within the step's timeout`.
- `equals` is compared exactly and ordinally, case and spaces included: a padded cell needs the padding, so copy the
  value from a `readTable` output.
- No row fails the step `not_found` (`optional: true` skips it), and several rows fail it `incomplete` with their
  count: the step never acts on the first of them. Name the row by a column whose values are unique, or narrow the list
  with the app's own search first.
- A row target may not look in a column a table read leaves out (a password or credential-like column, as above). A
  column hidden by its header is refused before any row is read; a hidden cell anywhere in the column refuses the step
  with the same sentence, whether or not a row matched, and is never compared. A `read` of a hidden cell of the row is
  refused too. Each fails `policy_violation`.
- The value compared is in no message and no log: the runner logs how many rows it read, and a message names the
  condition as the steps hold it (`row where "Document" is "{{var.document}}"`).
- Prefer a unique id column, and the app's own search or filter to keep the list short. There is no scroll step, no
  loop and no screenshot step ([Steps](steps.md#desktop-steps), "Not there yet"): `readTable` and a row target scroll a
  list only to read it and to bring the row on screen.

## Dates

- Fill a WPF `DatePicker` with `yyyy-MM-dd` (`2026-03-15`): the test shows it read the same on the test image.
- A date in another form is read in the machine's culture: `3/12/2026` is 12 March on a machine set to US English and
  3 December on one set to British English, German or French. `fill` reads the field back and compares dates the way
  the machine's culture reads them, so the step succeeds when the field holds the date as that culture reads it: it
  cannot tell that the bot meant another one. The sample's `3/15/2026` probe records what the image's culture makes of
  it.
- `read` returns the date in the machine's culture, with a time (`3/15/2026 12:00:00 AM` on the test image).

## Keys

`Ctrl+End` and any other key besides Tab, arrows, Home, End, PageUp, PageDown and Escape need `write: true` only
while a window of the run holds a declared write control ([Windows guide](../install/windows.md#8-allow-your-own-app),
"Protect the writes"). An arrow or page key changes the value of a combo box, a spinner or a date picker that has the
focus, so a `key` step aimed at one changes the field.

## Measured with

A pre-release build of runner 0.3.0 (it still reported its version as 0.2.0) on the hosted `windows-latest` image
(Windows build 10.0.26100, 24H2, English (United States)), WebView2 Runtime 157.0.4341.60, on 2026-12-02; the
row-target times are from a run on 2026-12-03. The numbers and the findings of each run are in the `desktop-samples` artifact
(`environment.json`, `scenario.txt`, `findings-*.md`), and in the run's summary.

Not tested here: the recorder on WPF and WebView2 apps (verified on WinForms and Win32 only), other UI frameworks
(Qt, JavaFX, Electron), and a web page in Edge or Chrome driven as a desktop app (browser steps run in the browser RPA
ships). What cannot work is under [Not supported](#not-supported).
