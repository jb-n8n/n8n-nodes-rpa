# Desktop support

Which desktop technologies the RPA desktop runner is tested against, and what it can and cannot do with their
controls. The runner drives an app through Windows UI Automation, so what works depends on what the app's UI framework
exposes through it.

This page is a draft: it holds what the sample-app tests have found so far. A row says **works**, **partly** (it works
in a way, or not every time: read the note) or **does not work** (the runner cannot do it today).

**Contents:** [Technologies](#technologies) · [How it is tested](#how-it-is-tested) ·
[WPF](#wpf) · [WebView2](#webview2) · [What to do about the gaps](#what-to-do-about-the-gaps)

## Technologies

| Technology | Status | Tested with |
| --- | --- | --- |
| WinForms | Verified | The ERP Demo app (`desktop/erp-demo`), every pull request |
| Win32 (standard dialogs, menus) | Verified | The ERP Demo app's menus and file dialogs |
| WPF | Verified, with gaps (below) | The WPF Demo app (`desktop/samples/wpf-demo`), every pull request |
| WebView2 (a web page in a window) | Verified, with gaps (below) | The WebView2 Demo app (`desktop/samples/webview2-demo`), every pull request |

## How it is tested

The `desktop` workflow builds the sample apps with the rest of the solution, starts the published runner on a hosted
`windows-latest` machine (an interactive, unlocked desktop) with a policy that allows only the sample apps, and drives
each app through the runner's protocol with `Rpa.Runner.Scenario --sample wpf` and `--sample webview2`: sign in,
search, read the grid, pick a row, type, select, check, set a date, click **Save** with `write: true`, and read back
the JSON file the app wrote into the run's export folder. Those steps must pass. Everything else the scenario tries on
a control is a probe: its result is printed as a finding and kept in the run's artifacts (snapshots and screenshots),
and it never fails the run.

Both samples have a grid or table of several hundred rows (the WPF `DataGrid` has 500 and virtualizes its rows; the web
table has 300), a form with text boxes, a combo box, a check box and a date field, and a **Save** button.

The WebView2 sample needs the Evergreen WebView2 Runtime. Hosted Windows images have it (the runtime that comes with
Edge); the workflow checks for it first, and installs it from Microsoft's bootstrapper (after checking the signature)
when an image does not have it. The runner's policy must list `msedgewebview2.exe` under `helperProcesses`, as the
[install guide](../install/windows.md) says.

## WPF

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WPF | Windows and controls found by `AutomationId` | Works | A control's `x:Name` is its `AutomationId`. Windows are found by title. |
| WPF | `TextBox`: type, read | Works | |
| WPF | `PasswordBox`: type | Works | Typed like any field; its value is never read or put in a snapshot. |
| WPF | `Button`: click | Works | A `Save` button needs `write: true` when the policy lists it as a write control. |
| WPF | `ComboBox`: select an item by its text | Works | |
| WPF | `ComboBox`: read the selected item | Does not work | `read` returns an empty text. |
| WPF | `CheckBox`: check, uncheck | Works | |
| WPF | `CheckBox`: read whether it is checked | Does not work | `read` returns the label. |
| WPF | `DatePicker`: type a date | Works | Type the date as the machine's culture writes it (`3/15/2026`); `read` returns it with a time (`3/15/2026 12:00:00 AM`). |
| WPF | `DataGrid` (virtualizing): see the rows | Partly | Only the rows in view exist for UI Automation: 12 of 100 matching rows (500 in all) in the test. A row far down is not found (`not_found`) until the grid is scrolled to it. |
| WPF | `DataGrid`: click a row | Works | The row is a `DataItem` named by the item's text (its `ToString`), so a row is found by its name. |
| WPF | `DataGrid`: read a cell by its text | Does not work | The row, its cell (`DataGridCell`, a `Custom`) and the cell's `TextBlock` share the name, so the target is `not_unique`. |
| WPF | `DataGrid`: read one cell of one row | Works | Row first (`DataItem` with the row's name), then the `Text` with the cell's text. A cell is found by its content, not by its column. |
| WPF | `DataGrid`: scroll with `PageDown` | Partly | Works once a cell has the focus (`focus` on a cell; a click on a row selects it without that): row 500 was reachable after 10 presses. Keys such as `Ctrl+End` need `write: true`, because they could reach a write control. |
| WPF | Screenshot of the window | Works | |
| WPF | Read a whole grid into items (`readTable`) | Does not work yet | There is no such step today. |

## WebView2

| Technology | Control | Result | Note |
| --- | --- | --- | --- |
| WebView2 | The page's accessibility tree | Works | The tree is built when a client first asks for it: the first `resolve` took 7 to 9 seconds. Give the first step a generous timeout. |
| WebView2 | Inputs found by `id` | Works | An element's HTML `id` is its `AutomationId`. |
| WebView2 | Text input and password input: type, read | Works | |
| WebView2 | Text on the page (`span`, `div`) | Partly | It has no `AutomationId`. It is found by `controlType: "Text"` and its text, so a step can wait for a text it knows, but cannot read a text it does not know. Give such a value an `input`, or a `role` and a label. |
| WebView2 | `<select>`: select an item, read the selection | Works | |
| WebView2 | `<input type="checkbox">`: check | Partly | The step reported success in every run, but the page stayed unchecked in 3 of 4 runs. A `click` on the check box worked in both runs where it was tried. Check the state the page shows. |
| WebView2 | `<input type="checkbox">`: read whether it is checked | Does not work | `read` returns the label. |
| WebView2 | `<input type="date">`: type the whole date (`03152026`) | Partly | Right in 2 of 4 runs; once the digits landed in the wrong part of the field (`152026-03-03`) and once the field stayed empty. Typing each part into its own `Spinner` (`Month`, `Day`, `Year`, named after the field) gave `2026-03-15` in one of the two runs where it was tried. Treat a date input as unreliable, and check what the page shows. |
| WebView2 | Table: click a row by a cell's text | Works | The cells are `DataItem`s named by their text. |
| WebView2 | Table: read one cell of one row | Works | A row is a `DataItem` with no name and the row's HTML `id` as `AutomationId`: row first by `id`, then the cell by its text. |
| WebView2 | Table: rows outside the scroll area | Partly | Only the rows in view are in the tree (8 of 60 matching rows). A row far down is `not_found` until scrolled. |
| WebView2 | Table: scroll with `PageDown` | Works | The last of 60 rows was reachable after 7 presses. |
| WebView2 | Screenshot of the window | Works | It shows the page, not a blank window. |
| WebView2 | Read a whole table into items (`readTable`) | Does not work yet | There is no such step today. |

## What to do about the gaps

- **Reading a table.** A bot cannot read a long grid in one step today. `readTable` is planned; until then, read
  cells of one row as the notes above say.
- **Reading a check box or a WPF combo box.** The runner cannot read their state. Check the result in the app's own
  text, or in what the app wrote.
- **A check step that does nothing.** On WebView2, confirm the state the page shows after `check`.
- **Rows far down.** Scroll with `PageDown` (it needs no `write: true`) and look for the row, as the sample scenario
  does.
- **Not tested here:** the recorder on WPF and WebView2 apps (the recorder is verified on WinForms and Win32 only),
  other UI frameworks (Qt, Java, Electron), remote display (Citrix, RDP apps), and OCR.
