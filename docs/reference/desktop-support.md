# Desktop support

Which desktop technologies the RPA desktop runner is tested against, and what a bot can and cannot do with their
controls. The runner drives an app through Windows UI Automation, so what works depends on what the app's UI framework
exposes through it. The rows use the step verbs of [Steps](steps.md#desktop-steps): `fill`, `select`, `check`,
`waitFor`, `read`, `key`, `click`.

A row says **Works**, **Partly** (read the note) or **Does not work**. A step that reports success without making the
change is **Does not work**: the run goes on with a wrong value. Where a runner defect is the cause, its issue is named,
and the row changes when the issue is fixed.

**Contents:** [Technologies](#technologies) · [How it is tested](#how-it-is-tested) · [WPF](#wpf) ·
[WebView2](#webview2) · [Rows and grids](#rows-and-grids) · [Dates](#dates) · [Keys](#keys) · [Measured with](#measured-with)

## Technologies

| Technology | Status | Tested with |
| --- | --- | --- |
| WinForms | Verified | The ERP Demo app, in the `desktop` workflow ([how it is described](../../desktop/README.md)) |
| Win32 (standard dialogs, menus) | Verified | The ERP Demo app's menus and file dialogs |
| WPF | Verified, with the gaps below | The WPF Demo app (`desktop/samples/wpf-demo`) |
| WebView2 (a web page in a window) | Verified, with the gaps below | The WebView2 Demo app (`desktop/samples/webview2-demo`) |

The `desktop` workflow runs for pull requests that change the desktop code or the engine files its `paths` list, and on
pushes to `main`.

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

## WPF

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WPF | Controls found by `AutomationId` | Works | A control's `x:Name` is its `AutomationId`. Windows are found by title. |
| WPF | `TextBox`, `PasswordBox`: `fill` | Works | A password field's value is hidden in snapshots. |
| WPF | `Button`: `click` | Works | A **Save** button the policy lists as a write control needs `write: true`. |
| WPF | `ComboBox`: `select` an item by its text | Works | |
| WPF | `ComboBox`: `read` the selection | Does not work | `read` returns an empty text (#122). Read the result from another control of the app, or from what the app wrote. |
| WPF | `CheckBox`: `check`, uncheck | Works | The saved file shows the state. |
| WPF | `CheckBox`: `read` whether it is checked | Does not work | `read` returns the label (#122). |
| WPF | `DatePicker`: `fill` a date | Works | Fill `2026-03-15`; see [Dates](#dates). |
| WPF | `DataGrid`: `click` a row | Works | When the row's text is unique; see [Rows and grids](#rows-and-grids). |
| WPF | `DataGrid`: see all rows | Does not work | A virtualizing grid exists for UI Automation only where it shows: 12 of 100 matching rows in the test. |
| WPF | `DataGrid`: `read` a cell by its own text | Does not work | The row, its cell and the cell's text share one name, so the target is `not_unique`. |
| WPF | `DataGrid`: `read` the Company cell of a row | Works | Found as the row, then its `Text` with the cell's text, or as the row, then its third `Custom` cell with an `index`. |
| WPF | `DataGrid`: reach a row that is scrolled out | Does not work | The row is `not_found`. A step document cannot scroll or loop today: narrow the grid with the app's own search or filter until the row shows. |
| WPF | Read the whole grid | Does not work yet | There is no `readTable` step today. |

## WebView2

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WebView2 | The page's accessibility tree | Works | The tree is built when a client first asks for it, which takes several seconds: give the first step a timeout of 60 seconds. |
| WebView2 | Inputs found by `id` | Works | An element's HTML `id` is its `AutomationId`. |
| WebView2 | Text input and password input: `fill` | Works | A password input's value is hidden in snapshots. |
| WebView2 | Text on the page (`span`, `div`) | Partly | It has no `AutomationId`: it is found by `controlType: "Text"` and its text, so `waitFor` and `read` work for a text the bot knows. A value it does not know belongs in an `input`. |
| WebView2 | `<select>`: `select` an item | Partly | The `select` step sometimes fails (#138): the list does not open ("the list has no item with the requested name"), or the element refuses the action ("timeout: the element refused the action"), and a second attempt does not always help. The step fails and says so; it did not report success with the wrong item. Until #138 is fixed, choose the item with keys: two `key` steps with the `<select>` as target, `{ "intent": "First item", "key": { "key": "Home", "target": <the select> } }`, then `{ "intent": "Second item", "key": { "key": "Down", "target": <the select> } }`. Home picks the first item and Down the next. Check what the page shows. |
| WebView2 | `<select>`: `read` the selection | Works | |
| WebView2 | `<input type="checkbox">`: `check`, uncheck | Does not work | The step reports success and the page can stay as it was (#120). Show the state in a text of the page and `waitFor` it. A `click` toggles: use it only when the page's text says the box is in the other state, or it unchecks a checked box. |
| WebView2 | `<input type="checkbox">`: `read` whether it is checked | Does not work | `read` returns the label (#122). |
| WebView2 | `<input type="date">`: `fill` | Does not work | The step reports success, and the digits can end up in the wrong part of the field or nowhere (#121). The field reads back as its label when it is empty (#122). Give the form a text input for the date, or check what the page shows. |
| WebView2 | Table: `click` a row | Works | By a cell's text or by the row's `id`. |
| WebView2 | Table: `read` a cell of a row | Works | The row by its `id`, then the cell by its text or by its position (`index`). |
| WebView2 | Table: see all rows | Does not work | Only the rows in view are in the tree: 8 of 60 matching rows in the test. |
| WebView2 | Table: reach a row that is scrolled out | Does not work | The row is `not_found`. Narrow the table with the page's own search until the row shows. |
| WebView2 | Read the whole table | Does not work yet | There is no `readTable` step today. |

## Rows and grids

- A row is found by its text. "Click a row" works only when the row's item has a text of its own that is unique: a WPF row
  is named by the item's `ToString`, which many apps do not override (every row then has the same name).
- A locator's uniqueness is judged among the rows in view. A key that occurs twice, with one copy scrolled away, looks
  unique, and an `index` counts only the rows in view.
- Prefer a unique id column, and the app's own search or filter to bring the row into view. There is no scroll step, no
  loop and no screenshot step ([Steps](steps.md#desktop-steps), "Not there yet").

## Dates

- Fill a WPF `DatePicker` with `yyyy-MM-dd` (`2026-03-15`): the test shows it read the same on the test image.
- A date in another form is read in the machine's culture, and the step still succeeds: `3/12/2026` is 12 March on a
  machine set to US English and 3 December on one set to British English, German or French. The sample's `3/15/2026`
  probe records what the image's culture makes of it.
- `read` returns the date in the machine's culture, with a time (`3/15/2026 12:00:00 AM` on the test image).

## Keys

`Ctrl+End` and any other key besides Tab, arrows, Home, End, PageUp, PageDown and Escape need `write: true` only
while a window of the run holds a declared write control ([Windows guide](../install/windows.md#8-allow-your-own-app),
"Protect the writes"). An arrow or page key changes the value of a combo box, a spinner or a date picker that has the
focus, so a `key` step aimed at one changes the field.

## Measured with

Runner 0.2.0 on the hosted `windows-latest` image (Windows build 10.0.26100, 24H2, English (United States)), WebView2
Runtime 157.0.4341.60, on 2026-12-02. The numbers and the findings of each run are in the `desktop-samples` artifact
(`environment.json`, `scenario.txt`, `findings-*.md`), and in the run's summary.

Not tested here: the recorder on WPF and WebView2 apps (verified on WinForms and Win32 only), other UI frameworks
(Qt, Java, Electron), remote display (Citrix, RDP apps), and text recognition.
