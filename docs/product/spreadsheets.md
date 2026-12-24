# Spreadsheets and intake

How Relay stores my team's spreadsheets and turns a roster into runs.

My team tracks work in spreadsheets, so Relay keeps them in one library instead of scattered files.

![A file or a synced SharePoint link becomes a spreadsheet in the library. A workflow run captures the content it starts with, writes result cells back with a receipt and can produce a results workbook or a ZIP. The intake service maps a roster's columns, validates every row and puts one run per valid row on the run queue.](../images/spreadsheets.svg)

![The Spreadsheets page in Settings lists seven sample workbooks. Two are pinned at the top. Each row shows when the workbook was updated, its tags and its source: six are marked Imported and one, tagged Person Lookup, is marked Run output. Each row has a tag button, a pin and a menu.](../images/screen-spreadsheets.png)

## Library

- An XLSX or CSV file, or a synced SharePoint workbook link, becomes one spreadsheet in the library.
- A run captures the sheet content it started with and checks its values against that capture, so
  editing a sheet during a run cannot change what the run compares.
- Writes back to a sheet are ordered, keyed patches to cells the run owns, each with a receipt.
- Each distinct workbook is stored once, as canonical JSON addressed by its hash.
- A run can also produce a results workbook or a ZIP.

## Records

Settings → Records shows what each workflow recorded on each Pacific day.
Choose dates, a workflow and a result. The dates dropdown offers today, yesterday, the last 7 days,
the last 30 days, this month, last month and Custom date. Custom date shows a Start and an End field:
type a date or pick one day from the field's calendar. Choose up to 31 days through today in Pacific
time. Records reads when a date is finished: on leaving the field, on Enter or on picking a day. A
day the month does not have empties the field and is not read. A date Relay cannot use leaves the last
result in place and says why.

One line shows the number of records and the number of distinct identified people. When some
records are not fully identified, select that count to see how many are unidentified, restricted,
from older evidence or not verified. Each row says why a person's name is unavailable.

Search finds records by any words of the person's name, in any order, without regard to accents or
capitals. A whole employee ID finds the records Relay has proven for that ID. Search covers every record of the
chosen dates, not only the page on screen; the counts, the pages and Export follow it. Select x or press Escape to
clear it. Relay keeps the text in memory only, so it is there again when you come back from Logs and
gone after a reload.

Every row names its person. Within each page, a person's rows for one workflow stand together. Time is
when the record started, with the date when several days are chosen. Select a row for its evidence, to open the
run in Logs or to copy the run ID. The evidence of a Separations record names the employment record
number and that of a Work-Study record the position number, with leading zeros; other workflows have no job. Back returns to the same Records filters, even if the Pacific date has changed. Opening
Records from Settings or Search starts from today again. An
unreadable-run alert gives the short run ID and the workflow label when available. Open the run's Logs to investigate, then choose Retry or
Refresh selection after a failed export. If Records changes while you page or export, refresh the
selection before trying again.

Export offers Excel or CSV for the chosen dates or for the workbook. If no workflow is chosen, the
menu asks for one first. The chosen dates include
all matching pages and need records that match the selected workflow, dates, result and search. Workbook
includes all retained dates for that workflow, result and search, even when the selected dates are empty. Export is off while Relay has no records at all.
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
