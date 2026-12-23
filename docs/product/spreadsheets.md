# Spreadsheets and intake

How Relay stores my team's spreadsheets and turns a roster into runs.

My team tracks work in spreadsheets, so Relay keeps them in one library instead of scattered files.

![A file or a synced SharePoint link becomes a spreadsheet in the library. A workflow run captures the content it starts with, writes result cells back with a receipt and can produce a results workbook or a ZIP. The intake service maps a roster's columns, validates every row and puts one run per valid row on the run queue.](../images/spreadsheets.svg)

![The Spreadsheets page in Settings lists seven sample workbooks. Two are pinned at the top. Each row shows when the workbook was updated, its tags and its source: six are marked Imported and one, tagged Person Lookup, is marked Run output. Each row has a tag button, a pin and a menu.](../images/screen-spreadsheets.png)

## References

- An XLSX or CSV file, or a synced SharePoint workbook link, becomes one spreadsheet in the library.
- A run captures the sheet content it started with and checks its values against that capture, so
  editing a sheet during a run cannot change what the run compares.
- Writes back to a sheet are ordered, keyed patches to cells the run owns, each with a receipt.
- Each distinct workbook is stored once, as canonical JSON addressed by its hash.
- A run can also produce a results workbook or a ZIP.

## Records

Records in Settings → Spreadsheets opens workflow workbooks with a worksheet for each Pacific day.
Choose a workflow, day or date range and result. The workflow picker includes workbooks with no runs
in the selected month. The worksheet picker shows retained source runs for each day. Choose dates
through today in Pacific time.

The first line shows the total number of records and the number of distinct identified people.
The five counts below it break down the records by identified, unidentified, restricted, older
evidence and unverified identity. The worksheet explains why a person's name is unavailable. When
a job is available, Records shows the position number or employment record number with its leading zeros.

Rows are grouped by workflow and person within each page. Expand a row for evidence or open the run
in Logs. Back returns to the same Records filters, even if the Pacific date has changed. Opening
Records from References starts from today again. An
unreadable-run alert gives the short run ID and the workflow label when available. Open the run's Logs to investigate, then choose Retry or
Refresh selection after a failed export. If Records changes while you page or export, refresh the
selection before trying again.

Choose Excel or CSV, then export the day, inclusive date range or workbook. Day and range include
all matching pages and need records that match the selected workflow, dates and result. Workbook
includes all retained dates for that workflow and result, even when the selected dates are empty.
Downloads use the same workflow names, result labels and action words as Records. Records is read-only.
Employee names and job numbers appear in Records and its downloads.

## Intake

Intake turns a roster into runs:

1. Map the roster's columns to canonical fields.
2. Validate every row.
3. Build a manifest. A rejected row has to be corrected or excluded before anything is queued.
4. Enqueue one run per valid row.

The owners are [`src/backend/workbooks/`](../../src/backend/workbooks),
[`src/rules/spreadsheets/`](../../src/rules/spreadsheets) and
[`src/rules/intake/`](../../src/rules/intake). The
[data intake reference](../reference/data-intake-and-edit-data.md) has the contract.
